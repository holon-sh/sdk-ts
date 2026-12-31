// Server side of https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md
import { inputResponse } from "@modelcontextprotocol/server";
import type { ListToolsResult, ServerExtensionContext, Tool } from "@modelcontextprotocol/server";
import { declaresTasksExtension, TasksExtension } from "@modelcontextprotocol/server/ext/tasks";
import { context } from "../context.js";
import { classify, failure, fnErrorProblem } from "../failures.js";
import { keyOf, NoJob, shows, type Job, type Jobs, type Offered } from "../jobs.js";

const taskOf = (taskId: string) => ({ taskId, createdAt: new Date(Number(taskId.split(":")[1])).toISOString(), lastUpdatedAt: new Date().toISOString(), ttlMs: null });

type Asked = { name: string; jobs: Jobs; start: Offered; job: Job; ref: Record<string, string> };

export function tasksExtension(tools: ReadonlyMap<string, Offered>): TasksExtension {
  const taskError = (label: string, error: unknown): Error => {
    const outcome = classify(label, error, context().signal);
    return outcome.kind === "refusal" ? fnErrorProblem(outcome) : outcome.error;
  };
  const find = async (taskId: string): Promise<Asked | undefined> => {
    const [, name = "", id = ""] = /^([^:]+):(.+)$/s.exec(taskId) ?? [];
    const start = tools.get(name);
    if (!start?.jobs) return undefined;
    const { jobs } = start;
    try {
      return { name, jobs, start, job: await jobs.find(id), ref: { [jobs.id]: id } };
    } catch (error) {
      if (error instanceof NoJob) return undefined;
      throw taskError(`${name}'s task`, error);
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
    get: async taskId => {
      const asked = await find(taskId);
      if (!asked) return undefined;
      const { name, jobs, start, job, job: { state }, ref } = asked;
      let label = `${name}'s task`;
      try {
        switch (state.status) {
          case "working": return { ...taskOf(taskId), status: "working", ...(state.message && { statusMessage: state.message }) };
          case "input_required":
            if (!shows(state.url === undefined ? "form" : "url", context().mcp)) return { ...taskOf(taskId), status: "working", statusMessage: jobs.waits(state) };
            return { ...taskOf(taskId), status: "input_required", inputRequests: { [keyOf(state)]: jobs.asks(state) }, statusMessage: state.question };
          case "completed":
            label = jobs.result?.name ?? label;
            return { ...taskOf(taskId), status: "completed", result: await (jobs.result?.call(ref, job) ?? start.render(job)) };
          case "failed": return { ...taskOf(taskId), status: "completed", result: failure(state.message) };
          case "cancelled": return { ...taskOf(taskId), status: "cancelled" };
          default: throw new Error(`a job has the state ${JSON.stringify(state)}, which is no TaskState`);
        }
      } catch (error) {
        const outcome = classify(label, error, context().signal);
        if (state.status === "completed" && outcome.kind === "refusal") return { ...taskOf(taskId), status: "completed", result: failure(outcome.message, outcome.data) };
        throw outcome.kind === "refusal" ? fnErrorProblem(outcome) : outcome.error;
      }
    },
    cancel: async taskId => {
      const asked = await find(taskId);
      if (!asked) return false;
      const { name, jobs, job, job: { state }, ref } = asked;
      try {
        if (state.status === "working" || state.status === "input_required") await jobs.cancel?.call(ref, job);
        return true;
      } catch (error) {
        throw taskError(jobs.cancel?.name ?? `${name}'s task`, error);
      }
    },
    update: async (taskId, responses) => {
      const asked = await find(taskId);
      if (!asked) return false;
      const { name, jobs, job, job: { state }, ref } = asked;
      let label = `${name}'s task`;
      try {
        if (state.status !== "input_required") return true;
        const given = inputResponse(responses, keyOf(state));
        if (given.kind !== "elicit") return true;
        if (state.url === undefined) {
          label = jobs.updateFor(state).name;
          await jobs.answer(job, state, given);
        } else if (given.action === "decline") {
          label = jobs.cancel?.name ?? label;
          await jobs.cancel?.call(ref, job);
        }
        return true;
      } catch (error) {
        throw taskError(label, error);
      }
    },
  });
}
