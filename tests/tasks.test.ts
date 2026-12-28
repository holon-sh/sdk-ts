import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as pause } from "node:timers/promises";
import { CLIENT_CAPABILITIES_META_KEY, createMcpHandler, inputRequired, McpServer, type CallToolResult, type ClientCapabilities, type InputResponses } from "@modelcontextprotocol/server";
import { z } from "zod";
import { App, context, ToolError, type TaskState } from "holon-sh";
import { bindApps, createApps, ToolCallError, type AppClient, type Untyped } from "holon-sh/runtime";
import { connectClient, environment, openApp, serve, start } from "./helpers.ts";

// https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md#extension-identifier
const TASKS = "io.modelcontextprotocol/tasks";
const packed = { content: [], structuredContent: { size: "small" } };
const task = { taskId: "786512e2", createdAt: "2026-11-26T15:04:05Z", lastUpdatedAt: "2026-11-26T15:04:05Z", ttlMs: 7200000, pollIntervalMs: 2000 };
const created = { resultType: "task", status: "working", ...task };
const served = { _meta: { "io.modelcontextprotocol/serverInfo": { name: "packer", version: "1" } } };
const answer = { size: { action: "accept", content: { size: "small" } } } as const;
const bare = { ...task, status: "completed", result: {} };

const rows: Array<[string, (app: AppClient<Untyped>) => Promise<unknown>, string, unknown]> = [
  ["tasks.start returns the task as the server sent it", app => app.tasks.start({ name: "pack", arguments: { answer: "task" } }), "tools/call pack declared", { ...created, content: [], ...served }],
  ["tasks.start returns the tool result when the server answers directly", app => app.tasks.start({ name: "pack", arguments: { answer: "direct" } }), "tools/call pack declared", { resultType: "complete", ...packed, ...served }],
  ["tasks.get returns a completed task whose result has no content as the server sent it", app => app.tasks.get(task.taskId), `tasks/get ${task.taskId} declared`, { ...bare, ...served }],
  ["tools.call rejects a task it did not ask for", app => app.tools.call({ name: "pack", arguments: { answer: "task" } }).then(() => "resolved", () => "rejected"), "tools/call pack undeclared", "rejected"],
  ["tasks.update sends the answers", app => app.tasks.update(task.taskId, answer), `tasks/update ${task.taskId} declared ${JSON.stringify(answer)}`, undefined],
  ["tasks.cancel asks the server to cancel", app => app.tasks.cancel(task.taskId), `tasks/cancel ${task.taskId} declared`, undefined],
];

function packer(t: TestContext, contract: Parameters<typeof bindApps>[1]["packer"] = null) {
  const received: string[] = [];
  const tenantHeaders: Array<string | null> = [];
  const params = z.object({ taskId: z.string() });
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "packer", version: "1" });
    server.registerTool("pack", { inputSchema: z.object({ answer: z.enum(["task", "direct"]) }) }, async ({ answer }) => (answer === "task" ? created : packed) as CallToolResult);
    server.registerTool("route", { inputSchema: z.object({ tenant: z.string().meta({ "x-mcp-header": "Tenant" }) }) }, async () => created as unknown as CallToolResult);
    server.registerTool("ping", { inputSchema: z.object({ tenant: z.string().meta({ "x-mcp-header": "Tenant" }) }) }, async () => packed);
    server.server.setRequestHandler("tasks/get", { params }, async () => bare);
    server.server.setRequestHandler("tasks/update", { params }, async () => ({}));
    server.server.setRequestHandler("tasks/cancel", { params }, async () => ({}));
    return server;
  });
  const fetch = async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.headers.get("mcp-method") === "tools/call") tenantHeaders.push(request.headers.get("mcp-param-tenant"));
    if (request.headers.get("mcp-method") === "tools/list" && !request.headers.has("x-workspace")) return new Response(null, { status: 403 });
    const body = request.method === "POST" ? await request.clone().json() as { method?: string; params?: { inputResponses?: unknown; _meta?: Record<string, ClientCapabilities> } } : undefined;
    if (body?.method) {
      const declared = body.params?._meta?.[CLIENT_CAPABILITIES_META_KEY]?.extensions?.[TASKS] ? "declared" : "undeclared";
      const responses = body.params?.inputResponses ? ` ${JSON.stringify(body.params.inputResponses)}` : "";
      received.push(`${body.method} ${request.headers.get("mcp-name")} ${declared}${responses}`);
    }
    return handler.fetch(request);
  };
  const { packer: app } = bindApps({ name: "shop", version: "1" }, { packer: contract }, { packer: { endpoint: "http://packer.localhost/mcp", fetch } });
  t.after(() => handler.close());
  return { app, received, tenantHeaders };
}

for (const [name, act, request, returns] of rows) {
  test(`tasks: ${name}`, async t => {
    const { app, received } = packer(t);
    assert.deepEqual(await act(app), returns);
    assert.deepEqual(received, [request]);
  });
}

test("a task and a call send the x-mcp-header arguments their contract declares, or the server's own when the contract is stale or missing", async t => {
  const { app, tenantHeaders } = packer(t, {
    tools: [
      { name: "route", inputSchema: { type: "object", properties: { tenant: { type: "string", "x-mcp-header": "Tenant" } }, required: ["tenant"] } },
      { name: "ping", inputSchema: { type: "object", properties: { tenant: { type: "string" } }, required: ["tenant"] } },
    ],
  });
  const options = { headers: { "x-workspace": "a" } };
  await app.tasks.start({ name: "route", arguments: { tenant: "acme" } }, options);
  await app.tools.call({ name: "ping", arguments: { tenant: "gamma" } }, options);
  assert.deepEqual(tenantHeaders, ["acme", null, "gamma"]);

  const untyped = packer(t);
  await untyped.app.tasks.start({ name: "route", arguments: { tenant: "beta" } }, options);
  assert.equal(untyped.tenantHeaders.at(-1), "beta");
});

const reports = new App({ name: "com.example/reports", version: "1.0.0", description: "Reports" });
const jobs = new Map<string, TaskState<{ rows: number }>>();

/** Drop a report (non-destructive status update). */
export const drop = reports.fn.write(({ id }: { id: string }): void => void jobs.set(id, { status: "cancelled" }), { destructive: false });

/** Destroy everything. */
const destroyAll = reports.fn.write((): void => jobs.clear());
const runDestroy = () => destroyAll();

/** Write a report on a store. */
const report = reports.task.write({
  destructive: false,
  start: async ({ store }: { store: string }): Promise<string> => {
    if (store === "closed") throw new ToolError("The store is closed.", { data: { code: "closed" } });
    jobs.set(store, store === "quick" ? { status: "completed", value: { rows: 1 } } : store === "asks" ? { status: "input_required", inputRequests: approval, message: "Which year?" } : { status: "working", message: "Queued" });
    return store;
  },
  status: async (id): Promise<TaskState<{ rows: number }> | null> => {
    if (id === "locked") throw new ToolError(`${context().principal?.subject ?? "Nobody"} may not see it.`);
    if (id === "shut") throw new ToolCallError("stores", "open", { resultType: "complete", isError: true, content: [{ type: "text", text: "The store is shut." }] });
    if (id === "broken") throw new Error("secret");
    if (id === "badStatus") return { status: "bogus" } as unknown as TaskState<{ rows: number }>;
    if (id === "leakedMsg") return { status: "cancelled", message: "Should not leak" } as unknown as TaskState<{ rows: number }>;
    return jobs.get(id) ?? null;
  },
  cancel: async (id) => {
    if (id === "escalate") runDestroy();
    else drop({ id });
  },
  content: ({ rows }) => `${rows} rows`,
});

/** Clear every report. */
const clear = reports.task({
  confirm: () => "Clear every report?",
  start: (): string => (jobs.clear(), "cleared"),
  status: (): TaskState<void> => ({ status: "completed", value: undefined }),
});

/** Forget to say which task it is. */
export const forget = reports.task.read({
  start: (): string => "",
  status: (): TaskState<string> => ({ status: "completed", value: "" }),
});

const sigtermApp = new App({ name: "com.example/sigterm-task", version: "1.0.0", description: "SIGTERM task" });
let sigtermPolling: (() => void) | undefined;
let sigtermCancelled = 0;
/** Long task whose status hangs. */
const longJob = sigtermApp.task.write({
  start: (): string => "j1",
  status: (): Promise<TaskState<{ ok: boolean }>> => { sigtermPolling?.(); return new Promise(() => {}); },
  cancel: (): void => { sigtermCancelled++; },
});
void longJob;

const slowApp = new App({ name: "com.example/slow-task", version: "1.0.0", description: "Slow task" });
let slowTicks = 0;
let slowCancelled = 0;
let hangStatus = false;
/** Endless task. */
const endless = slowApp.task.write({
  start: (): string => "e1",
  status: (): Promise<TaskState<{ ok: boolean }>> => {
    slowTicks++;
    return hangStatus ? new Promise(() => {}) : Promise.resolve({ status: "working" });
  },
  cancel: (): void => { slowCancelled++; },
});
/** Directly awaits endless task in-process. */
const waitDirect = slowApp.fn.write(async (): Promise<{ ok: boolean }> => await endless());

const runner = new App({ name: "com.example/runner", version: "1.0.0", description: "Runs" });
interface WorkflowRun { runId: string; status: "running" | "waiting" | "completed" | "cancelled"; approved?: boolean }
const runs = new Map<string, WorkflowRun>();
const approval = { approve: inputRequired.elicit({ message: "Ship it?", requestedSchema: { type: "object", properties: { approved: { type: "boolean" } }, required: ["approved"] } }) };
const approve: InputResponses = { approve: { action: "accept", content: { approved: true } } };

/** Run a workflow. */
const runWorkflow = runner.task.write({
  destructive: false,
  start: ({ workflow }: { workflow: string }): string => {
    runs.set(workflow, { runId: workflow, status: workflow === "gated" ? "waiting" : "running" });
    return workflow;
  },
  status: (id): TaskState<WorkflowRun> | null => {
    const run = runs.get(id);
    if (!run) return null;
    if (run.status === "running") return { status: "working", message: "Step 1 of 2", value: run };
    if (run.status === "waiting") return { status: "input_required", inputRequests: approval, message: "Waiting for approval", value: run };
    return run.status === "completed" ? { status: "completed", value: run } : { status: "cancelled" };
  },
  update: (id, inputResponses) => {
    const answer = inputResponses.approve as { content?: { approved?: boolean } };
    runs.set(id, { runId: id, status: "completed", approved: answer.content?.approved === true });
  },
  cancel: id => void runs.set(id, { runId: id, status: "cancelled" }),
});
void runWorkflow;

/** Read a run. */
export const getRun = runner.fn.read(({ runId }: { runId: string }): WorkflowRun => runs.get(runId)!);

const contract = {
  tools: [
    { name: "report", inputSchema: { type: "object" }, outputSchema: { type: "object", properties: { rows: { type: "integer" } }, required: ["rows"] } },
    { name: "clear", inputSchema: { type: "object" } },
    { name: "forget", inputSchema: { type: "object" } },
  ],
  returns: { clear: "void" },
  tasks: { report: true, clear: true, forget: true },
  events: [{ name: "done" }],
} as const;
const shop = { name: "shop", version: "1" };

async function serving(t: TestContext) {
  t.after(() => jobs.clear());
  const endpoint = `${await start(t, { default: reports })}/mcp`;
  return { endpoint, client: bindApps(shop, { reports: contract }, { reports: { endpoint } }).reports };
}

test("app.task starts work followed by id, runs in-process on direct calls, and returns TaskState from status()", { timeout: 20_000 }, async t => {
  const { client, endpoint } = await serving(t);

  // Direct in-process calls: await report(...) runs start + polls status, and .start / .status / .cancel work cleanly.
  assert.deepEqual(await report({ store: "quick" }), { rows: 1 });
  const directId = await report.start({ store: "direct" });
  assert.deepEqual(await report.status(directId), { status: "working", message: "Queued" });
  await report.cancel!(directId);
  assert.deepEqual(await report.status(directId), { status: "cancelled" });

  // Over MCP with tasks capability:
  const started = await client.report.start({ store: "São:1" });
  assert.match(started.id, /^report:\d+:São:1$/);
  assert.deepEqual(await started.status(), { status: "working", message: "Queued" });
  jobs.set("São:1", { status: "working", message: "Reading orders" });
  await assert.rejects(started.result({ signal: AbortSignal.timeout(50) }), { name: "TimeoutError" });
  assert.deepEqual(await started.status(), { status: "working", message: "Reading orders" });
  jobs.set("São:1", { status: "completed", value: Object.assign({ rows: 3 }, { cost: 7 }) });
  const saved = client.report.task(started.id);
  assert.deepEqual([await saved.result(), await saved.status()], [{ rows: 3 }, { status: "completed", value: { rows: 3 } }]);
  assert.deepEqual(await client.report({ store: "quick" }), { rows: 1 });

  const { createdAt, ...told } = await client.tasks.get(started.id);
  assert.partialDeepStrictEqual(told, { taskId: started.id, status: "completed", ttlMs: null, result: { content: [{ type: "text", text: "3 rows" }], structuredContent: { rows: 3 } } });
  assert.equal(Date.parse(createdAt), Number(started.id.split(":")[1]));

  const plain = await connectClient(t, endpoint);
  assert.deepEqual(plain.getServerCapabilities()?.extensions?.[TASKS], {});
  assert.deepEqual((await plain.listTools()).tools.map(({ name, outputSchema, _meta }) => [name, outputSchema?.required, _meta]), [
    ["drop", undefined, { "sh.holon/fn": { effect: "write", output: "void", confirm: false } }],
    ["destroyAll", undefined, { "sh.holon/fn": { effect: "destructive", output: "void", confirm: false } }],
    ["report", ["rows"], { "sh.holon/fn": { effect: "write", output: "object", confirm: false, task: true } }],
    ["clear", undefined, { "sh.holon/fn": { effect: "destructive", output: "void", confirm: true, task: true } }],
    ["forget", ["result"], { "sh.holon/fn": { effect: "read", output: "value", confirm: false, task: true } }],
  ]);
});

test("a task's status() returns failed and cancelled states, result() throws ToolCallError, beganMs and cancel effect are enforced, and statusMessage is only on working", { timeout: 20_000 }, async t => {
  const logged = t.mock.method(console, "error", () => {});
  const { client } = await serving(t);
  const { id, status, result, cancel } = await client.report.start({ store: "sf" });
  const changed = t.mock.method(reports, "changed");
  const notices = () => changed.mock.calls.filter(call => call.this !== reports).length;
  await cancel();
  assert.equal(notices(), 2); // after drop, and after cancel
  assert.deepEqual(await status(), { status: "cancelled" });
  await assert.rejects(result(), (error: unknown) => error instanceof ToolCallError && error.message === "reports.report: the task was cancelled");

  // statusMessage must NOT be attached when status === "cancelled"
  const leaked = await client.tasks.get(`report:${Date.now()}:leakedMsg`);
  assert.equal(leaked.status, "cancelled");
  assert.equal(leaked.statusMessage, undefined);

  jobs.set("sf", { status: "failed", message: "The store closed." });
  assert.deepEqual(await status(), { status: "failed", message: "The store closed." });
  await assert.rejects(cancel().then(() => result()), { name: "ToolCallError", text: "The store closed." });
  await client.clear.task(`clear:${Date.now()}:all`).cancel(); // no cancel callback

  // Server cancel runs under the task's own declared effect ("write"), so calling destructive destroyAll fails!
  jobs.set("escalate", { status: "working" });
  await assert.rejects(client.report.task(`report:${Date.now()}:escalate`).cancel(), { code: -32603, message: /report's cancel failed/ });

  // Invalid task IDs including beganMs === 0 and far-future beganMs > Date.now() + 60_000
  const future = Date.now() + 120_000;
  for (const unknown of ["sf", "report:1:la", "report:0:sf", `report:${future}:sf`, `count${id.slice("report".length)}`, `report:${"9".repeat(20)}:sf`]) {
    await assert.rejects(client.report.task(unknown).status(), { code: -32602, message: /Task not found/ }, unknown);
  }
  for (const unknown of ["sf", "report:1:la", "report:0:sf", `report:${future}:sf`]) {
    await assert.rejects(client.report.task(unknown).cancel(), { code: -32602, message: /Task not found/ }, unknown);
  }
  await assert.rejects(client.report.task(`report:${Date.now()}:locked`).status(), { code: -32602, message: /Nobody may not see it\./ });
  await assert.rejects(client.report.task(`report:${Date.now()}:shut`).status(), { code: -32602, message: /The store is shut\./ });
  jobs.set("sf", { status: "completed", value: { rows: 1.5 } });
  await assert.rejects(client.report.task(id).status(), /^Error: Invalid structured output from reports\.report/);
  jobs.set("sf", { status: "completed", value: {} as { rows: number } });
  for (const crashed of [id, `report:${Date.now()}:broken`, `report:${Date.now()}:badStatus`]) {
    await assert.rejects(client.report.task(crashed).status(), { code: -32603, message: /^(?!.*secret).*report's status failed/ });
  }
  assert.ok(logged.mock.callCount() >= 4);
});

test("non-task tools/call holds with progress for as long as the caller keeps it open, and returns completed/failed/cancelled", { timeout: 20_000 }, async t => {
  t.mock.method(console, "error", () => {});
  const { client, endpoint } = await serving(t);

  // Refusal and confirmation before starting still work cleanly.
  await assert.rejects(client.report.start({ store: "closed" }), { name: "ToolCallError", text: "The store is closed.", data: { code: "closed" } });
  await assert.rejects(client.clear(), { name: "ToolCallError", message: /additional input required: Clear every report\?/ });
  await assert.rejects(client.forget.start(), { code: -32603, message: /forget failed/ });

  // Non-task client calling tools/call directly on a task:
  const plain = await connectClient(t, endpoint);
  // 1) Completes immediately -> normal CallToolResult
  assert.partialDeepStrictEqual(await plain.callTool({ name: "report", arguments: { store: "quick" } }), { structuredContent: { rows: 1 }, content: [{ type: "text", text: "1 rows" }] });
  // 2) Finishes during hold + emits MCP notifications/progress when progressToken is provided
  const progress: Array<{ progress: number; message?: string }> = [];
  const holding = plain.callTool({ name: "report", arguments: { store: "slow" } }, { onprogress: p => void progress.push({ progress: p.progress, message: p.message }) });
  await pause(350);
  jobs.set("slow", { status: "completed", value: { rows: 5 } });
  assert.partialDeepStrictEqual(await holding, { structuredContent: { rows: 5 }, content: [{ type: "text", text: "5 rows" }] });
  assert.ok(progress.length >= 1 && progress[0]!.message === "Queued", JSON.stringify(progress));
  // 3) Fails during hold -> isError: true with failure message
  const failing = plain.callTool({ name: "report", arguments: { store: "willFail" } });
  await pause(100);
  jobs.set("willFail", { status: "failed", message: "Out of disk." });
  assert.partialDeepStrictEqual(await failing, { isError: true, content: [{ type: "text", text: "Out of disk." }] });
  // 4) Cancelled during hold -> isError: true
  const cancelling = plain.callTool({ name: "report", arguments: { store: "willCancel" } });
  await pause(100);
  jobs.set("willCancel", { status: "cancelled" });
  assert.partialDeepStrictEqual(await cancelling, { isError: true, content: [{ type: "text", text: "report was cancelled." }] });

  // 5) A task that waits for a person and gives no value so far ends the hold, and takes no answers without an update function.
  assert.partialDeepStrictEqual(await plain.callTool({ name: "report", arguments: { store: "asks" } }), { isError: true, content: [{ type: "text", text: "Waiting for an answer that this client cannot give: Which year?\nIt goes on; do not start it again." }] });
  await assert.rejects(client.tasks.update(`report:${Date.now()}:asks`, approve), { code: -32602, message: /report takes no answers\./ });

  // 6) No clock ends the hold, through polling and through a hung status lookup. A caller that hangs up ends it, and that does not cancel the task.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  syncBuiltinESMExports();
  t.after(() => { hangStatus = false; t.mock.timers.reset(); syncBuiltinESMExports(); });
  const inProc = bindApps(shop, { slow: null }, { slow: { endpoint: "http://slow.localhost/mcp", fetch: ((input, init) => slowApp.fetch(new Request(input, init))) as typeof fetch } }).slow;
  const tenMinutes = async () => {
    for (let second = 0; second < 600; second++) {
      await new Promise(resolve => setImmediate(resolve));
      t.mock.timers.tick(1000);
    }
  };
  for (const hung of [false, true]) {
    hangStatus = hung;
    slowTicks = 0;
    slowCancelled = 0;
    const caller = new AbortController();
    let answered = false;
    const held = inProc.tools.call({ name: "endless", arguments: {} }, { signal: caller.signal }).finally(() => { answered = true; });
    await tenMinutes();
    assert.equal(answered, false);
    assert.ok(hung ? slowTicks === 1 : slowTicks > 60, `asked ${slowTicks} times`);
    caller.abort();
    await assert.rejects(held, /aborted/);
    const asked = slowTicks;
    await tenMinutes();
    assert.equal(slowTicks, asked);
    assert.equal(slowCancelled, 0);
  }
});

test("SIGTERM releases an active non-task hold immediately even while status is pending, without cancelling the task", { timeout: 10_000 }, async t => {
  const exit = new Promise<void>(resolve => t.mock.method(process, "exit", (() => resolve()) as typeof process.exit));
  const polling = Promise.withResolvers<void>();
  sigtermPolling = polling.resolve;
  sigtermCancelled = 0;
  const sigtermOrigin = await start(t, { default: sigtermApp });
  const sigtermClient = await connectClient(t, `${sigtermOrigin}/mcp`);
  const began = performance.now();
  const pending = sigtermClient.callTool({ name: "longJob", arguments: {} });
  await polling.promise;
  process.emit("SIGTERM");
  assert.partialDeepStrictEqual(await pending, { isError: true, content: [{ type: "text", text: "Still running. It goes on; do not start it again." }] });
  assert.equal(sigtermCancelled, 0);
  assert.ok(performance.now() - began < 5000, "SIGTERM released hold immediately");
  await exit;
});

test("direct in-process task waits stop polling when the active request disconnects, without cancelling the task", { timeout: 10_000 }, async t => {
  const logged = t.mock.method(console, "error", () => {});
  hangStatus = false;
  slowTicks = 0;
  slowCancelled = 0;
  const client = await openApp(t, slowApp);
  const controller = new AbortController();
  const call = client.call(waitDirect, {}, { signal: controller.signal });
  while (slowTicks < 1) await pause(10);
  controller.abort();
  await assert.rejects(call);
  const ticksAtAbort = slowTicks;
  await pause(250);
  assert.equal(slowTicks, ticksAtAbort);
  assert.equal(slowCancelled, 0);
  assert.equal(logged.mock.callCount(), 0);
});

test("a wait for a task outlasts a server that is away for a while, and a start needs a task", { timeout: 20_000 }, async t => {
  const answers = [
    () => new Response(null, { status: 503 }),
    () => { throw new TypeError("fetch failed"); },
    () => ({ error: { code: -32603, message: "Internal error" } }),
    () => ({ result: { resultType: "complete", ...task, status: "completed", result: packed } }),
    () => new Response(null, { status: 403 }),
    () => ({ result: { resultType: "complete", ...task, status: "failed", error: { code: -32001, message: "It ended.", data: { by: "a restart" } } } }),
    () => ({ result: { resultType: "complete", ...packed } }),
  ];
  const fetch: typeof globalThis.fetch = async (_, init) => {
    const answered = answers.shift()!();
    return answered instanceof Response ? answered : Response.json({ jsonrpc: "2.0", id: JSON.parse(String(init?.body)).id, ...answered });
  };
  t.mock.method(Math, "random", () => 0);
  const { packer: { pack } } = bindApps(shop, { packer: { tools: [{ name: "pack", inputSchema: {}, outputSchema: {} }], tasks: { pack: true } } }, { packer: { endpoint: "http://packer.localhost/mcp", fetch } });
  assert.deepEqual(await pack.task("786512e2").result(), { size: "small" });
  await assert.rejects(pack.task("786512e2").result(), { status: 403 });
  await assert.rejects(pack.task("786512e2").result(), { name: "ToolCallError", text: "It ended.", data: { by: "a restart" } });
  await assert.rejects(pack.start({}), /^Error: packer\.pack ran, but not as a task/);
});

test("an app starts another app's task at that app, as the caller it acts for, and asks Holon for events", { timeout: 20_000 }, async t => {
  t.after(() => jobs.clear());
  const asked: unknown[] = [];
  const { endpoint } = await serve(t, reports.createServer, ({ url, headers }) => asked.push([url, headers["mcp-method"], headers["x-holon-subject"], headers.authorization]));
  environment(t, { REPORTS_MCP_URL: endpoint, REPORTS_MCP_TOKEN: "direct-only", HOLON_APPS_URL: `${new URL(endpoint).origin}/` });
  const apps = createApps(shop, { reports: contract }).actAs("ada");
  assert.deepEqual(await apps.reports.report({ store: "quick" }), { rows: 1 });
  await assert.rejects(apps.reports.done.now({}), /Method not found/);
  assert.deepEqual(asked, [
    ["/mcp", "tools/call", "ada", "Bearer direct-only"],
    ["/mcp", "tasks/get", "ada", "Bearer direct-only"],
    ["/reports/mcp", "events/list", "ada", undefined],
  ]);
});

test("a test calls a task via testApp, and gets the result", { timeout: 20_000 }, async t => {
  const client = await openApp(t, reports, { principal: { subject: "ada" } });
  t.after(() => jobs.clear());
  assert.deepEqual(await client.call(report, { store: "quick" }), { rows: 1 });
  assert.equal(await client.call(clear, {}, { confirm: "Clear every report?" }), undefined);
  await assert.rejects(client.call(report, { store: "broken" }), { code: -32603, message: /report's status failed/ });
  await assert.rejects(client.tasks.get(`report:${Date.now()}:locked`), { message: /ada may not see it\./ });
});

test("a client without tasks gets at once the value of a task that is not at its end, and asks again through a plain function", { timeout: 20_000 }, async t => {
  t.after(() => runs.clear());
  const plain = await connectClient(t, `${await start(t, { default: runner })}/mcp`);
  assert.partialDeepStrictEqual(await plain.callTool({ name: "runWorkflow", arguments: { workflow: "nightly" } }), { structuredContent: { runId: "nightly", status: "running" } });
  assert.partialDeepStrictEqual(await plain.callTool({ name: "runWorkflow", arguments: { workflow: "gated" } }), { structuredContent: { runId: "gated", status: "waiting" } });
  runs.set("nightly", { runId: "nightly", status: "completed" });
  assert.partialDeepStrictEqual(await plain.callTool({ name: "getRun", arguments: { runId: "nightly" } }), { structuredContent: { runId: "nightly", status: "completed" } });
});

test("a task that waits for a person says what it asks, takes the answers, and can be cancelled while it waits", { timeout: 20_000 }, async t => {
  t.after(() => runs.clear());
  const endpoint = `${await start(t, { default: runner })}/mcp`;
  const tools = [{ name: "runWorkflow", inputSchema: { type: "object" }, outputSchema: { type: "object" } }] as const;
  const { runner: client } = bindApps(shop, { runner: { tools, tasks: { runWorkflow: true } } }, { runner: { endpoint } });

  const run = await client.runWorkflow.start({ workflow: "release" });
  assert.deepEqual(await run.status(), { status: "working", message: "Step 1 of 2" });
  await client.tasks.update(run.id, approve);
  assert.equal(runs.get("release")!.status, "running");

  runs.set("release", { runId: "release", status: "waiting" });
  assert.deepEqual(await run.status(), { status: "input_required", inputRequests: approval, message: "Waiting for approval" });
  assert.partialDeepStrictEqual(await client.tasks.get(run.id), { status: "input_required", statusMessage: "Waiting for approval", inputRequests: approval });
  await client.tasks.update(run.id, { earlier: approve.approve! });
  assert.equal(runs.get("release")!.status, "waiting");
  await assert.rejects(run.result(), (error: unknown) => error instanceof ToolCallError && error.result.resultType === "input_required" && isDeepStrictEqual(error.result.inputRequests, approval));

  await client.tasks.update(run.id, approve);
  assert.deepEqual(await run.result(), { runId: "release", status: "completed", approved: true });

  const waiting = await client.runWorkflow.start({ workflow: "gated" });
  await waiting.cancel();
  assert.deepEqual(await waiting.status(), { status: "cancelled" });
});
