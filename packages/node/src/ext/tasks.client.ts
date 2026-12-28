import { isPassing, retryDelay, scopedSignal, sleep, type EndpointLink } from "../link.js";
import { textOf, ToolCallError, type CallOptions, type DetailedTask, type Protocol, type Task, type TaskState, type ToolResult, type Untyped } from "../protocol.js";

// Growing waits of one and a half to three minutes in all, which outlast a restart of the app.
const MOST_FAILURES = 10;

const failedCall = (app: string, tool: string, message: string, data?: unknown): ToolCallError =>
  new ToolCallError(app, tool, { resultType: "complete", isError: true, content: [{ type: "text", text: message }], ...(data !== undefined && { structuredContent: data }) });

/** The handle of a task of `tool`. `finished` turns a successful tool result into what a plain call resolves to. */
export function taskHandle(
  link: Pick<EndpointLink, "name" | "endpoint">,
  { get, cancel }: { get: Protocol<Untyped>["tasks"]["get"]; cancel: (taskId: string, options?: CallOptions) => Promise<void> },
  tool: string,
  id: string,
  finished: (result: ToolResult<unknown>) => unknown,
  patience: number = MOST_FAILURES,
): Task<unknown> {
  const read = (task: DetailedTask): { state: TaskState<unknown>; error?: ToolCallError } => {
    if (task.status === "completed") {
      const result = { ...task.result, resultType: "complete" } as ToolResult<unknown>;
      if (result.resultType === "complete" && result.isError) {
        return { state: { status: "failed", message: textOf(result.content) || `${link.name}.${tool}: tool failed` }, error: new ToolCallError(link.name, tool, result) };
      }
      return { state: { status: "completed", value: finished(result) } };
    }
    if (task.status === "failed") return { state: { status: "failed", message: task.error.message }, error: failedCall(link.name, tool, task.error.message, task.error.data) };
    if (task.status === "cancelled") return { state: { status: "cancelled" }, error: failedCall(link.name, tool, `${link.name}.${tool}: the task was cancelled`) };
    const message = task.statusMessage !== undefined && { message: task.statusMessage };
    if (task.status === "input_required") {
      const { inputRequests } = task;
      return { state: { status: "input_required", inputRequests, ...message }, error: new ToolCallError(link.name, tool, { resultType: "input_required", inputRequests }) };
    }
    return { state: { status: "working", ...message } };
  };
  return Object.freeze({
    id,
    status: async (options?: CallOptions) => read(await get(id, options)).state,
    result: async (options?: CallOptions) => {
      const stopSignal = scopedSignal(options?.signal, link.endpoint().callSignal);
      for (let failures = 0; ; stopSignal?.throwIfAborted()) {
        const asked = await get(id, { ...options, signal: stopSignal }).catch((error: unknown) => {
          if (failures === patience || !isPassing(error)) throw error;
        });
        failures = asked ? 0 : failures + 1;
        if (asked) {
          const { state, error } = read(asked);
          if (error) throw error;
          if (state.status === "completed") return state.value;
        }
        await sleep(asked ? asked.pollIntervalMs ?? 1000 : retryDelay(failures), stopSignal);
      }
    },
    cancel: (options?: CallOptions) => cancel(id, options),
  });
}
