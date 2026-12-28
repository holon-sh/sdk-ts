// Server side of https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md
import { fromJsonSchema, inputResponse, MissingRequiredClientCapabilityError, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { ListToolsResult, Result, ServerContext, ServerExtension, Tool } from "@modelcontextprotocol/server";
import { declaresTasksExtension, TASKS_EXTENSION_ID, type TaskToolResult } from "@modelcontextprotocol/server/ext/tasks";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";
import { withContext } from "../context.js";
import { crashed, failure } from "../failures.js";
import { answered, declining, keyOf, MovedOn, NoJob, shows, type Jobs, type Offered } from "../jobs.js";
import { ToolCallError, ToolError } from "../protocol.js";

const params = fromJsonSchema<{ taskId: string }>({ type: "object", properties: { taskId: { type: "string" } }, required: ["taskId"] }, new CfWorkerJsonSchemaValidator());

const fields = (taskId: string, began: number) => ({ taskId, createdAt: new Date(began).toISOString(), lastUpdatedAt: new Date().toISOString(), ttlMs: null });

/** The answer to a call that started a task. Its id carries the tool name (for access rules) and creation timestamp. */
export function created(name: string, id: string): TaskToolResult {
  const began = Date.now();
  return { resultType: "task", content: [], status: "working", ...fields(`${name}:${began}:${id}`, began) };
}

type Found = Awaited<ReturnType<Jobs["find"]>> & { jobs: Jobs; start: Offered; id: string; raw: ServerContext };

export const tasksExtension = (tools: ReadonlyMap<string, Offered>): ServerExtension => ({
  id: TASKS_EXTENSION_ID,
  setup(ctx) {
    const handle = (method: string, run: (found: Found) => Promise<Result>) => ctx.setRequestHandler(method, { params }, async ({ taskId }, raw) => {
      if (!declaresTasksExtension(raw)) throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } });
      const [, name = "", beganRaw, id = ""] = /^([^:]+):(\d{1,15}):(.+)$/s.exec(taskId) ?? [];
      const began = Number(beganRaw);
      const start = began > 0 && began <= Date.now() + 60_000 ? tools.get(name) : undefined;
      const unknown = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Task not found");
      if (!start?.jobs) throw unknown();
      const { jobs } = start;
      try {
        const told = await withContext(raw, async () => run({ ...await jobs.find(id), jobs, start, id, raw }));
        return method === "tasks/get" ? { ...fields(taskId, began), ...told } : {};
      } catch (error) {
        if (error instanceof MovedOn) return {};
        if (error instanceof NoJob) throw unknown();
        if (error instanceof ToolError || error instanceof ToolCallError) throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message);
        throw crashed(`${name}'s task`, error);
      }
    });

    handle("tasks/get", async ({ jobs, job, state, start, id, raw }) => {
      switch (state.status) {
        case "working": return { status: "working", ...(state.message && { statusMessage: state.message }) };
        case "input_required":
          if (!shows(state.url === undefined ? "form" : "url", raw, ctx.mcp)) return { status: "working", statusMessage: jobs.waits(state) };
          return { status: "input_required", inputRequests: { [keyOf(state)]: jobs.asks(state) }, statusMessage: state.question };
        case "completed": return {
          status: "completed",
          result: await (jobs.result?.call({ [jobs.id]: id }, raw) ?? start.render(job)).catch((error: unknown) => {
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

    handle("tasks/cancel", async ({ jobs, id, raw }) => {
      await jobs.cancel?.call({ [jobs.id]: id }, raw);
      return {};
    });

    handle("tasks/update", async ({ jobs, state, id, raw }) => {
      const { inputResponses, droppedInputResponseKeys: dropped = [] } = raw.mcpReq;
      if (dropped.length) throw new ToolError(`inputResponses entries must be bare results; refused: ${dropped.join(", ")}`);
      if (!inputResponses) throw new ToolError("tasks/update requires inputResponses");
      if (state.status !== "input_required") return {};
      const given = inputResponse(inputResponses, keyOf(state));
      if (given.kind !== "elicit") return {};
      if (state.url !== undefined) {
        if (given.action === "decline") await declining.run(state, async () => jobs.cancel?.call({ [jobs.id]: id }, raw));
        return {};
      }
      const update = jobs.updateFor(state);
      const answer = answered(update.signature.answer!, given);
      if (answer) await update.call({ [jobs.id]: id, question_id: state.id, question: state.question, ...answer }, raw);
      return {};
    });

    ctx.use("tools/list", async (request, raw, next) => {
      const listed = await next(request, raw) as ListToolsResult;
      const outputs = new Map(listed.tools.map(({ name, outputSchema }) => [name, outputSchema]));
      const asks = shows("form", raw, ctx.mcp), starts = declaresTasksExtension(raw);
      const fitted = (tool: Tool): Tool => {
        const { jobs, signature } = tools.get(tool.name) ?? {};
        if (starts && jobs?.result) return { ...tool, outputSchema: outputs.get(jobs.result.name) };
        const answer = signature?.answer?.name;
        if (!asks || !answer) return tool;
        const { [answer]: _, ...properties } = tool.inputSchema.properties ?? {};
        return { ...tool, inputSchema: { ...tool.inputSchema, properties, required: Object.keys(properties) } };
      };
      return { ...listed, tools: listed.tools.map(fitted) };
    });
  },
});
