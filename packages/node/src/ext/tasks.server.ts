// Server side of the MCP tasks extension:
// https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md
import { fromJsonSchema, MissingRequiredClientCapabilityError, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { CallToolResult, ServerContext, ServerExtension } from "@modelcontextprotocol/server";
import { declaresTasksExtension, TASKS_EXTENSION_ID, type TaskToolResult } from "@modelcontextprotocol/server/ext/tasks";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";

/** The tasks that one function starts, by the ids that it returns. */
export interface TaskSource {
  get(id: string, raw: ServerContext): Promise<{ status: "working"; statusMessage?: string } | { status: "completed"; result: CallToolResult } | { status: "cancelled" } | null>;
  cancel(id: string, raw: ServerContext): Promise<void>;
}

const params = fromJsonSchema<{ taskId: string }>({ type: "object", properties: { taskId: { type: "string" } }, required: ["taskId"] }, new CfWorkerJsonSchemaValidator());

const fields = (taskId: string, began: number) => ({ taskId, createdAt: new Date(began).toISOString(), lastUpdatedAt: new Date().toISOString(), ttlMs: null });

/** The answer to a call that started a task. Its id carries what the methods below need to know: the function, by whose access rules Holon lets a caller ask about it, and when it began. */
export function created(name: string, id: unknown): TaskToolResult {
  if (typeof id !== "string" || !id) throw new Error(`${name} has task, so it returns the id of the task that it started`);
  const began = Date.now();
  return { resultType: "task", content: [], status: "working", ...fields(`${name}:${began}:${id}`, began) };
}

export const tasksExtension = (sources: ReadonlyMap<string, TaskSource>): ServerExtension => ({
  id: TASKS_EXTENSION_ID,
  setup(ctx) {
    const check = (raw: ServerContext, message?: string) => {
      if (!declaresTasksExtension(raw)) throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } }, message);
    };
    const find = (taskId: string, raw: ServerContext) => {
      check(raw);
      const [, name = "", began, id = ""] = /^([^:]+):(\d{1,15}):(.+)$/s.exec(taskId) ?? [];
      const source = sources.get(name);
      if (!source) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Task not found");
      return { source, began: Number(began), id };
    };
    ctx.use("tools/call", (call, raw, next) => {
      const name = String(call.params?.name);
      if (sources.has(name)) check(raw, `${name} answers with a task, so it needs a client that supports MCP tasks`);
      return next(call, raw);
    });
    ctx.setRequestHandler("tasks/get", { params }, async ({ taskId }, raw) => {
      const { source, began, id } = find(taskId, raw);
      const state = await source.get(id, raw);
      if (!state) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Task not found");
      return { ...fields(taskId, began), ...state };
    });
    ctx.setRequestHandler("tasks/cancel", { params }, async ({ taskId }, raw) => {
      const { source, id } = find(taskId, raw);
      await source.cancel(id, raw);
      return {};
    });
  },
});
