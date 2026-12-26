import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/client";
import { isPassing, retryDelay, scopedSignal, sleep, type EndpointLink } from "../link.js";
import { NOT_A_TASK, NotATask, TaskEnded, TaskLimitError } from "../protocol.js";
import type { CallOptions, DetailedTask, Protocol, Task, TaskStatus, ToolResult, Untyped } from "../protocol.js";

// SEP-3415's resource_exhausted, which Holon answers with when a limit on tasks is reached.
const RESOURCE_EXHAUSTED = -32025;

// Growing waits of one and a half to three minutes in all, which outlast a restart of Holon.
const MOST_FAILURES = 10;

const told = (data: unknown): { reason?: unknown; limit?: unknown } => (typeof data === "object" && data ? data : {});

/** What `start` throws for a refusal, by what the server says of it. */
export function refusedStart(label: string, error: unknown): unknown {
  if (!ProtocolError.isInstance(error)) return error;
  const { reason, limit } = told(error.data);
  if (reason === NOT_A_TASK) return new NotATask(`${label}: ${error.message}`, { cause: error });
  if (error.code === RESOURCE_EXHAUSTED && limit === "tasks") return new TaskLimitError(`${label}: ${error.message}`, { cause: error });
  return error;
}

/** The error of a failed task: a `TaskEnded` where Holon gives the reason, and otherwise the app's own error, as a plain call throws it. */
function failure(label: string, { code, message, data }: Extract<DetailedTask, { status: "failed" }>["error"]): Error {
  const cause = new ProtocolError(code, message, data);
  return code === ProtocolErrorCode.InternalError && typeof told(data).reason === "string" ? new TaskEnded(`${label}: ${message}`, { cause }) : cause;
}

/** The handle of a task of `tool`. `finished` turns the tool's result into what a plain call of it resolves to, or throws. */
export function taskHandle(link: EndpointLink, { get, cancel }: Pick<Protocol<Untyped>["tasks"], "get" | "cancel">, tool: string, id: string, finished: (result: ToolResult<unknown>) => unknown): Task<unknown> {
  const label = `${link.name}.${tool}`;
  const asking = async <T>(ask: () => Promise<T>): Promise<T> => {
    // A request names its task in a header too, which must not be empty.
    if (!id) throw new TaskEnded(`${label}: no task has an empty id`);
    try {
      return await ask();
    } catch (error) {
      if (ProtocolError.isInstance(error) && error.code === ProtocolErrorCode.InvalidParams) throw new TaskEnded(`${label}: ${error.message}`, { cause: error });
      throw error;
    }
  };
  const now = (options?: CallOptions) => asking(() => get(id, options));
  const read = (task: DetailedTask): TaskStatus<unknown> => {
    switch (task.status) {
      case "completed": return { done: true, value: finished({ ...task.result, resultType: "complete" } as ToolResult<unknown>) };
      case "failed": throw failure(label, task.error);
      case "cancelled": throw new TaskEnded(`${label}: the task was cancelled`, { cancelled: true });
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
        await sleep(asked ? asked.pollIntervalMs ?? 1000 : retryDelay(failures), stopSignal);
      }
    },
    status: async (options?: CallOptions) => read(await now(options)),
    cancel: (options?: CallOptions) => asking(() => cancel(id, options)),
  });
}
