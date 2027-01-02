// Server side of https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md
import { inputResponse } from "@modelcontextprotocol/server";
import type { CallToolResult, ListToolsResult, ServerExtensionContext, Tool } from "@modelcontextprotocol/server";
import { declaresTasksExtension, TasksExtension } from "@modelcontextprotocol/server/ext/tasks";
import { context } from "../context.js";
import { classify, failure, problemError, type Outcome } from "../failures.js";
import { keyOf, NoJob, shows, type Job, type Jobs, type Offered } from "../jobs.js";

const taskOf = (taskId: string) => ({ taskId, createdAt: new Date(Number(taskId.split(":")[1])).toISOString(), lastUpdatedAt: new Date().toISOString(), ttlMs: null });

type Asked = { jobs: Jobs; start: Offered; job: Job; as: (label: string) => void; call: (fn?: Offered) => Promise<CallToolResult> | undefined };

export function tasksExtension(tools: ReadonlyMap<string, Offered>): TasksExtension {
  const run = async <T>(
    taskId: string,
    missing: T,
    body: (asked: Asked) => Promise<T>,
    onRefusal?: (outcome: Extract<Outcome, { kind: "refusal" }>, job: Job) => T | undefined,
  ): Promise<T> => {
    const [, name = "", id = ""] = /^([^:]+):(.+)$/s.exec(taskId) ?? [];
    const start = tools.get(name);
    if (!start?.jobs) return missing;
    const { jobs } = start;
    let label = `${name}'s task`;
    let job: Job | undefined;
    try {
      job = await jobs.find(id);
      const found = job;
      return await body({
        jobs,
        start,
        job: found,
        as: next => { label = next; },
        call: fn => fn && (label = fn.name, fn.call({ [jobs.id]: id }, found)),
      });
    } catch (error) {
      if (!job && error instanceof NoJob) return missing;
      const outcome = classify(label, error, context().signal);
      const handled = job && outcome.kind === "refusal" ? onRefusal?.(outcome, job) : undefined;
      if (handled !== undefined) return handled;
      throw problemError(outcome);
    }
  };

  return new class extends TasksExtension {
    override setup(ctx: ServerExtensionContext): void {
      super.setup(ctx);
      ctx.use("tools/list", async (request, raw, next) => {
        const listed = await next(request, raw) as ListToolsResult;
        const asks = shows("form", raw, ctx.mcp), starts = declaresTasksExtension(raw);
        return { ...listed, cacheScope: "private", tools: listed.tools.map((tool: Tool): Tool => {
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
    get: taskId => run(
      taskId,
      undefined,
      async ({ jobs, start, job, job: { state }, call }) => {
        const reply = async () => {
          switch (state.status) {
            case "working": return { status: "working" as const, ...(state.message && { statusMessage: state.message }) };
            case "input_required":
              if (!shows(state.url === undefined ? "form" : "url", context().mcp)) return { status: "working" as const, statusMessage: jobs.waits(state) };
              return { status: "input_required" as const, inputRequests: { [keyOf(state)]: jobs.asks(state) }, statusMessage: state.question };
            case "completed": return { status: "completed" as const, result: await (call(jobs.result) ?? start.render(job)) };
            case "failed": return { status: "completed" as const, result: failure(state.message) };
            case "cancelled": return { status: "cancelled" as const };
            default: throw new Error(`a job has the state ${JSON.stringify(state)}, which is no TaskState`);
          }
        };
        return { ...taskOf(taskId), ...await reply() };
      },
      (outcome, job) => job.state.status === "completed" ? { ...taskOf(taskId), status: "completed" as const, result: failure(outcome.message, outcome.data) } : undefined,
    ),
    cancel: taskId => run(taskId, false, async ({ jobs, job: { state }, call }) => {
      if (state.status === "working" || state.status === "input_required") await call(jobs.cancel);
      return true;
    }),
    update: (taskId, responses) => run(taskId, false, async ({ jobs, job, job: { state }, as, call }) => {
      if (state.status !== "input_required") return true;
      const given = inputResponse(responses, keyOf(state));
      if (given.kind !== "elicit") return true;
      if (state.url === undefined) {
        as(jobs.updateFor(state).name);
        await jobs.answer(job, state, given);
      } else if (given.action === "decline") {
        await call(jobs.cancel);
      }
      return true;
    }),
  });
}
