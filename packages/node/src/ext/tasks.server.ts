// Server side of https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md
import { fromJsonSchema, inputResponse, MissingRequiredClientCapabilityError, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { ListToolsResult, Result, ServerContext, ServerExtension, Tool } from "@modelcontextprotocol/server";
import { declaresTasksExtension, TASKS_EXTENSION_ID, type TaskToolResult } from "@modelcontextprotocol/server/ext/tasks";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";
import { withContext } from "../context.js";
import { crashed, failure } from "../failures.js";
import { answered, keyOf, NoJob, shows, type Job, type Jobs, type Offered } from "../jobs.js";
import { ToolCallError, ToolError } from "../protocol.js";

const params = fromJsonSchema<{ taskId: string }>({ type: "object", properties: { taskId: { type: "string" } }, required: ["taskId"] }, new CfWorkerJsonSchemaValidator());

const taskOf = (name: string, id: string) => ({ taskId: `${name}:${id}`, createdAt: new Date(parseInt(id)).toISOString(), lastUpdatedAt: new Date().toISOString(), ttlMs: null });

export const created = (name: string, id: string): TaskToolResult => ({ resultType: "task", content: [], status: "working", ...taskOf(name, id) });

type Asked = { jobs: Jobs; start: Offered; job: Job; ref: Record<string, string>; raw: ServerContext };

export const tasksExtension = (tools: ReadonlyMap<string, Offered>): ServerExtension => ({
  id: TASKS_EXTENSION_ID,
  setup(ctx) {
    const handle = (method: string, run: (asked: Asked) => Promise<Result>) => ctx.setRequestHandler(method, { params }, async ({ taskId }, raw) => {
      if (!declaresTasksExtension(raw)) throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } });
      const [, name = "", id = ""] = /^([^:]+):(.+)$/s.exec(taskId) ?? [];
      const start = tools.get(name);
      const unknown = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Task not found");
      if (!start?.jobs) throw unknown();
      const { jobs } = start;
      try {
        const told = await withContext(raw, async () => run({ jobs, start, job: await jobs.find(id), ref: { [jobs.id]: id }, raw }));
        return method === "tasks/get" ? { ...taskOf(name, id), ...told } : {};
      } catch (error) {
        if (error instanceof NoJob) throw unknown();
        if (error instanceof ToolError || error instanceof ToolCallError) throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message);
        throw crashed(`${name}'s task`, error);
      }
    });

    handle("tasks/get", async ({ jobs, start, job, job: { state }, ref, raw }) => {
      switch (state.status) {
        case "working": return { status: "working", ...(state.message && { statusMessage: state.message }) };
        case "input_required":
          if (!shows(state.url === undefined ? "form" : "url", raw, ctx.mcp)) return { status: "working", statusMessage: jobs.waits(state) };
          return { status: "input_required", inputRequests: { [keyOf(state)]: jobs.asks(state) }, statusMessage: state.question };
        case "completed": return {
          status: "completed",
          result: await (jobs.result?.call(ref, raw, job) ?? start.render(job)).catch((error: unknown) => {
            if (error instanceof ToolError) return failure(error.message, error.data);
            if (error instanceof ToolCallError) return failure(error.message);
            throw error;
          }),
        };
        case "failed": return { status: "completed", result: failure(state.message) };
        case "cancelled": return { status: "cancelled" };
        default: throw new Error(`a job has the state ${JSON.stringify(state)}, which is no TaskState`);
      }
    });

    handle("tasks/cancel", async ({ jobs, job, job: { state }, ref, raw }) => {
      if (state.status === "working" || state.status === "input_required") await jobs.cancel?.call(ref, raw, job);
      return {};
    });

    handle("tasks/update", async ({ jobs, job, job: { state }, ref, raw }) => {
      const { inputResponses, droppedInputResponseKeys: dropped = [] } = raw.mcpReq;
      if (dropped.length) throw new ToolError(`inputResponses entries must be bare results; refused: ${dropped.join(", ")}`);
      if (!inputResponses) throw new ToolError("tasks/update requires inputResponses");
      if (state.status !== "input_required") return {};
      const given = inputResponse(inputResponses, keyOf(state));
      if (given.kind !== "elicit") return {};
      if (state.url !== undefined) {
        if (given.action === "decline") await jobs.cancel?.call(ref, raw, job);
        return {};
      }
      const update = jobs.updateFor(state);
      const answer = answered(update.signature.answer!, given);
      if (answer) await update.call({ ...ref, question_id: state.id, question: state.question, ...answer }, raw, job);
      return {};
    });

    ctx.use("tools/list", async (request, raw, next) => {
      const listed = await next(request, raw) as ListToolsResult;
      const asks = shows("form", raw, ctx.mcp), starts = declaresTasksExtension(raw);
      const fitted = (tool: Tool): Tool => {
        const { jobs, signature } = tools.get(tool.name) ?? {};
        if (starts && jobs?.result) return { ...tool, outputSchema: listed.tools.find(({ name }) => name === jobs.result!.name)?.outputSchema };
        const answer = signature?.answer?.name;
        if (!asks || !answer) return tool;
        const { [answer]: _, ...properties } = tool.inputSchema.properties ?? {};
        return { ...tool, inputSchema: { ...tool.inputSchema, properties, required: Object.keys(properties) } };
      };
      return { ...listed, tools: listed.tools.map(fitted) };
    });
  },
});
