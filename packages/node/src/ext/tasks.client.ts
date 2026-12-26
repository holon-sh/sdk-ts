import { extractWWWAuthenticateParams, InsufficientScopeError, ProtocolError, ProtocolErrorCode, SdkErrorCode, SdkHttpError } from "@modelcontextprotocol/client";
import { isPassing, retryDelay, scopedSignal, sleep, type EndpointLink } from "../link.js";
import { NOT_A_TASK, NotATask, TaskCancelled, TaskGone, TaskInterrupted, TaskLimitError, TaskTimedOut, ToolCallError } from "../protocol.js";
import type { CallOptions, DetailedTask, Protocol, Task, TaskStatus, ToolResult, Untyped } from "../protocol.js";

// SEP-3415's resource_exhausted, which Holon answers with when a limit on tasks is reached.
const RESOURCE_EXHAUSTED = -32025;

// Growing waits of one and a half to three minutes in all, which outlast a restart of Holon.
const MOST_FAILURES = 10;

interface Told { reason?: string; limit?: "tasks" | "result"; status?: number; challenge?: string }

const told = (data: unknown): Told => (typeof data === "object" && data ? data : {});

/** The error that a plain call throws when the app's server refuses it over HTTP. */
function refusedOverHttp(message: string, { status, challenge }: Told): Error {
  const code = typeof status === "number" && Number.isFinite(status) ? status : 403;
  if (code === 403 && typeof challenge === "string") try {
    const { error, scope, resourceMetadataUrl, errorDescription } = extractWWWAuthenticateParams(new Response(null, { status: code, headers: { "www-authenticate": challenge } }));
    if (error === "insufficient_scope") return new InsufficientScopeError({ requiredScope: scope, resourceMetadataUrl, errorDescription });
  } catch {}
  return new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, message, { status: code, text: message });
}

/** What `start` throws for a refusal, by what the server says of it. */
export function refusedStart(label: string, error: unknown): unknown {
  if (!ProtocolError.isInstance(error)) return error;
  const { reason, limit } = told(error.data);
  if (reason === NOT_A_TASK) return new NotATask(`${label}: ${error.message}`, { cause: error });
  if (error.code === RESOURCE_EXHAUSTED && limit) return new TaskLimitError(`${label}: ${error.message}`, limit, { cause: error });
  return error;
}

function failure(label: string, { code, message, data }: Extract<DetailedTask, { status: "failed" }>["error"]): Error {
  const cause = new ProtocolError(code, message, data);
  const { reason, limit } = told(data);
  if (reason === "refused") return refusedOverHttp(`${label}: ${message}`, told(data));
  if (reason === "timed_out") return new TaskTimedOut(`${label}: ${message}`, { cause });
  if (reason === "interrupted") return new TaskInterrupted(`${label}: ${message}`, { cause });
  if (code === RESOURCE_EXHAUSTED && limit) return new TaskLimitError(`${label}: ${message}`, limit, { cause });
  return cause;
}

/** The handle of a task of `tool`. `finished` turns the tool's result into what a plain call of it resolves to, or throws. */
export function taskHandle(link: EndpointLink, { get, cancel }: Pick<Protocol<Untyped>["tasks"], "get" | "cancel">, tool: string, id: string, finished: (result: ToolResult<unknown>) => unknown): Task<unknown> {
  const label = `${link.name}.${tool}`;
  const asking = async <T>(ask: Promise<T>): Promise<T> => {
    try {
      return await ask;
    } catch (error) {
      if (ProtocolError.isInstance(error) && error.code === ProtocolErrorCode.InvalidParams) throw new TaskGone(`${label}: ${error.message}`, { cause: error });
      throw error;
    }
  };
  const now = (options?: CallOptions) => asking(get(id, options));
  const read = (task: DetailedTask): TaskStatus<unknown> => {
    switch (task.status) {
      case "completed": return { done: true, value: finished({ ...task.result, resultType: "complete" } as ToolResult<unknown>) };
      case "failed": throw failure(label, task.error);
      case "cancelled": throw new TaskCancelled(`${label}: the task was cancelled`);
      case "input_required": throw new ToolCallError(link.name, tool, { resultType: "input_required", inputRequests: task.inputRequests });
      default: return { done: false, ...(task.statusMessage !== undefined && { message: task.statusMessage }) };
    }
  };
  return Object.freeze({
    id,
    result: async ({ signal }: { signal?: AbortSignal } = {}) => {
      const stopSignal = scopedSignal(signal, link.endpoint(true).callSignal);
      for (let failures = 0; ; stopSignal?.throwIfAborted()) {
        const asked = await now({ signal: stopSignal }).catch((error: unknown) => {
          if (failures === MOST_FAILURES || !isPassing(error)) throw error;
        });
        failures = asked ? 0 : failures + 1;
        const state = asked && read(asked);
        if (state?.done) return state.value;
        const ms = asked?.pollIntervalMs;
        await sleep(asked ? (typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? Math.max(20, ms) : 1000) : retryDelay(failures), stopSignal);
      }
    },
    status: async (options?: CallOptions) => read(await now(options)),
    cancel: (options?: CallOptions) => asking(cancel(id, options)),
  });
}
