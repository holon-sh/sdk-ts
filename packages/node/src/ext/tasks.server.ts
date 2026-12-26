// Server side of https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md
import { fromJsonSchema, MissingRequiredClientCapabilityError, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { CallToolResult, ContentBlock, ServerContext, ServerExtension } from "@modelcontextprotocol/server";
import { declaresTasksExtension, TASKS_EXTENSION_ID, type TaskToolResult } from "@modelcontextprotocol/server/ext/tasks";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";
import type { Sent } from "../app.js";
import type { Context } from "../context.js";
import type { File } from "../files.js";

/** Where a task is, as the function that started it reports from its own store. */
export type TaskState<T> =
  | { status: "working"; message?: string }
  | { status: "completed"; value: T }
  | { status: "failed"; message: string }
  | { status: "cancelled" };

export type Content<T> = (output: Sent<NoInfer<T>>) => [T] extends [string | void | undefined | File] ? never : string | ContentBlock[] | Promise<string | ContentBlock[]>;

/** What the author of a function that starts tasks says of them. */
export interface Tasks<T> {
  get: (id: string, ctx: Context) => TaskState<T> | null | Promise<TaskState<T> | null>;
  cancel?: (id: string, ctx: Context) => void | Promise<void>;
  content?: Content<T>;
}

/** The tasks that one function starts, by the ids that it returns. */
export interface TaskSource {
  get(id: string, raw: ServerContext): Promise<{ status: "working"; statusMessage?: string } | { status: "completed"; result: CallToolResult } | { status: "cancelled" } | null>;
  cancel(id: string, raw: ServerContext): Promise<unknown>;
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
    const find = async (taskId: string, raw: ServerContext) => {
      check(raw);
      const [, name = "", began, id = ""] = /^([^:]+):(\d{1,15}):(.+)$/s.exec(taskId) ?? [];
      const source = sources.get(name), state = await source?.get(id, raw);
      if (!source || !state) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Task not found");
      return { source, state, began: Number(began), id };
    };
    ctx.use("tools/call", (call, raw, next) => {
      const name = String(call.params?.name);
      if (sources.has(name)) check(raw, `${name} answers with a task, so it needs a client that supports MCP tasks`);
      return next(call, raw);
    });
    ctx.setRequestHandler("tasks/get", { params }, async ({ taskId }, raw) => {
      const { state, began } = await find(taskId, raw);
      return { ...fields(taskId, began), ...state };
    });
    ctx.setRequestHandler("tasks/cancel", { params }, async ({ taskId }, raw) => {
      const { source, state, id } = await find(taskId, raw);
      if (state.status === "working") await source.cancel(id, raw);
      return {};
    });
  },
});
