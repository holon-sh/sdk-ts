import type { InputRequests, InputResponses } from "@modelcontextprotocol/client";
import { isPassing, retryDelay, scopedSignal, sleep, untilAborted, type EndpointLink } from "../link.js";
import { textOf, ToolCallError, type CallOptions, type DetailedTask, type Protocol, type ElicitHandler, type Task, type TaskProgress, type ToolCallOptions, type ToolResult, type Untyped } from "../protocol.js";

// Growing waits of one and a half to three minutes in all, which outlast a restart of the app.
const MOST_FAILURES = 10;

const failedCall = (app: string, tool: string, message: string, data?: unknown): ToolCallError =>
  new ToolCallError(app, tool, { resultType: "complete", isError: true, content: [{ type: "text", text: message }], ...(data !== undefined && { structuredContent: data }) });

/** What `elicit` answers to the questions, or undefined when it can't answer all of them. */
export async function answersTo(questions: InputRequests, elicit: ElicitHandler, signal?: AbortSignal): Promise<InputResponses | undefined> {
  const answers: InputResponses = {};
  for (const [key, question] of Object.entries(questions)) {
    signal?.throwIfAborted();
    const answer = question.method === "elicitation/create" ? await elicit(question.params) : undefined;
    if (!answer) return undefined;
    answers[key] = answer;
  }
  return answers;
}

/** The handle of a task of `tool`. `finished` turns a successful tool result into what a plain call resolves to. */
export function taskHandle(
  link: Pick<EndpointLink, "name" | "endpoint">,
  { get, update, cancel }: Pick<Protocol<Untyped>["tasks"], "get" | "update" | "cancel">,
  tool: string,
  id: string,
  finished: (result: ToolResult<unknown>) => unknown,
  patience: number = MOST_FAILURES,
): Task<unknown> {
  const read = async (task: DetailedTask): Promise<{ state: TaskProgress<unknown>; error?: ToolCallError }> => {
    if (task.status === "completed") {
      const result = { ...task.result, resultType: "complete" } as ToolResult<unknown>;
      if (result.resultType === "complete" && result.isError) {
        return { state: { status: "failed", message: textOf(result.content) || `${link.name}.${tool}: tool failed` }, error: new ToolCallError(link.name, tool, result) };
      }
      return { state: { status: "completed", value: await finished(result) } };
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
    status: async (options?: CallOptions) => (await read(await get(id, options))).state,
    result: async ({ elicit, ...given }: ToolCallOptions = {}) => {
      const stopSignal = scopedSignal(given.signal, link.endpoint().callSignal), options = { ...given, signal: stopSignal };
      const answered = new Set<string>();
      for (let failures = 0; ; stopSignal?.throwIfAborted()) {
        const asked = await get(id, options).catch((error: unknown) => {
          if (failures === patience || !isPassing(error)) throw error;
        });
        failures = asked ? 0 : failures + 1;
        if (asked) {
          const { state, error } = await read(asked);
          if (state.status === "input_required" && elicit) {
            const open = Object.fromEntries(Object.entries(state.inputRequests).filter(([key]) => !answered.has(key)));
            const answers = await untilAborted(answersTo(open, elicit, stopSignal), stopSignal);
            if (!answers || Object.values(answers).some(answer => "action" in answer && answer.action === "cancel")) throw error;
            for (const key of Object.keys(answers)) answered.add(key);
            if (Object.keys(answers).length) {
              await update(id, answers, options);
              continue;
            }
          } else if (error) throw error;
          if (state.status === "completed") return state.value;
        }
        await sleep(asked ? asked.pollIntervalMs ?? 1000 : retryDelay(failures), stopSignal);
      }
    },
    cancel: (options?: CallOptions) => cancel(id, options),
  });
}
