// Server side of https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md
import { fromJsonSchema, MissingRequiredClientCapabilityError, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { CallToolResult, InputRequests, InputResponses, ServerContext, ServerExtension } from "@modelcontextprotocol/server";
import { declaresTasksExtension, TASKS_EXTENSION_ID, type TaskToolResult } from "@modelcontextprotocol/server/ext/tasks";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";

/** The tasks that one function starts, by the ids that it returns. */
export interface TaskSource {
  get(id: string, raw: ServerContext): Promise<
    | { status: "working"; statusMessage?: string }
    | { status: "input_required"; inputRequests: InputRequests; statusMessage?: string }
    | { status: "completed"; result: CallToolResult }
    | { status: "cancelled" }
    | null
  >;
  cancel(id: string, raw: ServerContext): Promise<unknown>;
  update(id: string, inputResponses: InputResponses, raw: ServerContext): Promise<unknown>;
}

const params = fromJsonSchema<{ taskId: string }>({ type: "object", properties: { taskId: { type: "string" } }, required: ["taskId"] }, new CfWorkerJsonSchemaValidator());

const fields = (taskId: string, began: number) => ({ taskId, createdAt: new Date(began).toISOString(), lastUpdatedAt: new Date().toISOString(), ttlMs: null });

/** The answer to a call that started a task. Its id carries the tool name (for access rules) and creation timestamp. */
export function created(name: string, id: string): TaskToolResult {
  const began = Date.now();
  return { resultType: "task", content: [], status: "working", ...fields(`${name}:${began}:${id}`, began) };
}

export const tasksExtension = (sources: ReadonlyMap<string, TaskSource>): ServerExtension => ({
  id: TASKS_EXTENSION_ID,
  setup(ctx) {
    const find = async (taskId: string, raw: ServerContext) => {
      if (!declaresTasksExtension(raw)) throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } });
      const [, name = "", beganRaw, id = ""] = /^([^:]+):(\d{1,15}):(.+)$/s.exec(taskId) ?? [];
      const began = Number(beganRaw);
      const source = Number.isSafeInteger(began) && began > 0 && began <= Date.now() + 60_000 ? sources.get(name) : undefined;
      const state = await source?.get(id, raw);
      if (!source || !state) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Task not found");
      return { source, state, began, id };
    };
    ctx.setRequestHandler("tasks/get", { params }, async ({ taskId }, raw) => {
      const { state, began } = await find(taskId, raw);
      return { ...fields(taskId, began), ...state };
    });
    ctx.setRequestHandler("tasks/cancel", { params }, async ({ taskId }, raw) => {
      const { source, state, id } = await find(taskId, raw);
      if (state.status === "working" || state.status === "input_required") await source.cancel(id, raw);
      return {};
    });
    ctx.setRequestHandler("tasks/update", { params }, async ({ taskId }, raw) => {
      const { inputResponses, droppedInputResponseKeys: dropped = [] } = raw.mcpReq;
      if (dropped.length) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `inputResponses entries must be bare results; refused: ${dropped.join(", ")}`);
      if (!inputResponses) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "tasks/update requires inputResponses");
      const { source, state, id } = await find(taskId, raw);
      if (state.status !== "input_required") return {};
      const outstanding = Object.entries(inputResponses).filter(([key]) => Object.hasOwn(state.inputRequests, key));
      if (outstanding.length) await source.update(id, Object.fromEntries(outstanding) as InputResponses, raw);
      return {};
    });
  },
});
