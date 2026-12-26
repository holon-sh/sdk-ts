import { ProtocolError } from "@modelcontextprotocol/client";
import { isPassing, retryDelay, scopedSignal, sleep, type EndpointLink } from "../link.js";
import { TaskCancelled, ToolCallError, type CallOptions, type DetailedTask, type Protocol, type Task, type TaskStatus, type ToolResult, type Untyped } from "../protocol.js";

// Growing waits of one and a half to three minutes in all, which outlast a restart of the app.
const MOST_FAILURES = 10;

/** The handle of a task of `tool`. `finished` turns the tool's result into what a plain call of it resolves to, or throws. `patience` is how many failures in a row a wait outlasts. */
export function taskHandle(link: Pick<EndpointLink, "name" | "endpoint">, { get, cancel }: Pick<Protocol<Untyped>["tasks"], "get" | "cancel">, tool: string, id: string, finished: (result: ToolResult<unknown>) => unknown, patience: number = MOST_FAILURES): Task<unknown> {
  const read = (task: DetailedTask): TaskStatus<unknown> => {
    switch (task.status) {
      case "completed": return { done: true, value: finished({ ...task.result, resultType: "complete" } as ToolResult<unknown>) };
      case "failed": throw new ProtocolError(task.error.code, task.error.message, task.error.data);
      case "cancelled": throw new TaskCancelled(`${link.name}.${tool}: the task was cancelled`);
      case "input_required": throw new ToolCallError(link.name, tool, { resultType: "input_required", inputRequests: task.inputRequests });
      default: return { done: false, ...(task.statusMessage !== undefined && { message: task.statusMessage }) };
    }
  };
  return Object.freeze({
    id,
    result: async (options?: CallOptions) => {
      const stopSignal = scopedSignal(options?.signal, link.endpoint().callSignal);
      for (let failures = 0; ; stopSignal?.throwIfAborted()) {
        const asked = await get(id, { ...options, signal: stopSignal }).catch((error: unknown) => {
          if (failures === patience || !isPassing(error)) throw error;
        });
        failures = asked ? 0 : failures + 1;
        const state = asked && read(asked);
        if (state?.done) return state.value;
        await sleep(asked ? asked.pollIntervalMs ?? 1000 : retryDelay(failures), stopSignal);
      }
    },
    status: async (options?: CallOptions) => read(await get(id, options)),
    cancel: (options?: CallOptions) => cancel(id, options),
  });
}
