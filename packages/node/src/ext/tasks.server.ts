// Server side of https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md
import { inputResponse, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { ListToolsResult, ServerExtensionContext, Tool } from "@modelcontextprotocol/server";
import { declaresTasksExtension, TasksExtension } from "@modelcontextprotocol/server/ext/tasks";
import { context } from "../context.js";
import { crashed, failure } from "../failures.js";
import { keyOf, NoJob, shows, type Job, type Jobs, type Offered } from "../jobs.js";
import { ToolCallError, ToolError } from "../protocol.js";

const taskOf = (taskId: string) => ({ taskId, createdAt: new Date(Number(taskId.split(":")[1])).toISOString(), lastUpdatedAt: new Date().toISOString(), ttlMs: null });

type Asked = { jobs: Jobs; start: Offered; job: Job; ref: Record<string, string> };

export function tasksExtension(tools: ReadonlyMap<string, Offered>): TasksExtension {
  const find = async <T>(taskId: string, run: (asked: Asked) => Promise<T>) => {
    const [, name = "", id = ""] = /^([^:]+):(.+)$/s.exec(taskId) ?? [];
    const start = tools.get(name);
    if (!start?.jobs) return undefined;
    const { jobs } = start;
    try {
      const told = await run({ jobs, start, job: await jobs.find(id), ref: { [jobs.id]: id } });
      return { ...taskOf(taskId), ...told };
    } catch (error) {
      if (error instanceof NoJob) return undefined;
      if (error instanceof ToolError || error instanceof ToolCallError) throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message);
      throw crashed(`${name}'s task`, error);
    }
  };

  return new class extends TasksExtension {
    override setup(ctx: ServerExtensionContext): void {
      super.setup(ctx);
      ctx.use("tools/list", async (request, raw, next) => {
        const listed = await next(request, raw) as ListToolsResult;
        const asks = shows("form", raw, ctx.mcp), starts = declaresTasksExtension(raw);
        return { ...listed, tools: listed.tools.map((tool: Tool): Tool => {
          const { jobs, signature } = tools.get(tool.name) ?? {};
          if (starts && jobs?.result) return { ...tool, outputSchema: listed.tools.find(({ name }) => name === jobs.result!.name)?.outputSchema };
          const answer = signature?.answer?.name;
          if (!asks || !answer) return tool;
          const { [answer]: _, question_id, question, ...properties } = tool.inputSchema.properties ?? {};
          return { ...tool, inputSchema: { ...tool.inputSchema, properties, required: Object.keys(properties) } };
        }) };
      });
    }
  }({
    create: async ({ context: made }) => ({ status: "working", ...taskOf(String(made?.taskId)) }),
    get: taskId => find(taskId, async ({ jobs, start, job, job: { state }, ref }) => {
      switch (state.status) {
        case "working": return { status: "working", ...(state.message && { statusMessage: state.message }) };
        case "input_required":
          if (!shows(state.url === undefined ? "form" : "url", context().mcp)) return { status: "working", statusMessage: jobs.waits(state) };
          return { status: "input_required", inputRequests: { [keyOf(state)]: jobs.asks(state) }, statusMessage: state.question };
        case "completed": return {
          status: "completed",
          result: await (jobs.result?.call(ref, job) ?? start.render(job)).catch((error: unknown) => {
            if (error instanceof ToolError) return failure(error.message, error.data);
            if (error instanceof ToolCallError) return failure(error.message);
            throw error;
          }),
        };
        case "failed": return { status: "completed", result: failure(state.message) };
        case "cancelled": return { status: "cancelled" };
        default: throw new Error(`a job has the state ${JSON.stringify(state)}, which is no TaskState`);
      }
    }),
    cancel: async taskId => Boolean(await find(taskId, async ({ jobs, job, job: { state }, ref }) => {
      if (state.status === "working" || state.status === "input_required") await jobs.cancel?.call(ref, job);
    })),
    update: async (taskId, responses) => Boolean(await find(taskId, async ({ jobs, job, job: { state }, ref }) => {
      if (state.status !== "input_required") return;
      const given = inputResponse(responses, keyOf(state));
      if (given.kind !== "elicit") return;
      if (state.url === undefined) await jobs.answer(job, state, given);
      else if (given.action === "decline") await jobs.cancel?.call(ref, job);
    })),
  });
}
