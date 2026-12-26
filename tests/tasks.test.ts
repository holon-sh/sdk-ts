import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { downloads } from "holon-sh/ext/files";
import { CLIENT_CAPABILITIES_META_KEY, createMcpHandler, McpServer, type CallToolResult, type ClientCapabilities } from "@modelcontextprotocol/server";
import { z } from "zod";
import { App, ToolError, type Context } from "holon-sh/app";
import { bindApps, createApps, type AppClient, type Untyped } from "holon-sh/runtime";
import { task as asTask, TaskCancelled, type TaskState } from "holon-sh/tasks";
import { testApp } from "holon-sh/testing";
import { connectClient, environment, serve, start } from "./helpers.ts";

// https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md#extension-identifier
const TASKS = "io.modelcontextprotocol/tasks";
const packed = { content: [], structuredContent: { size: "small" } };
const task = { taskId: "786512e2", createdAt: "2026-11-26T15:04:05Z", lastUpdatedAt: "2026-11-26T15:04:05Z", ttlMs: 7200000, pollIntervalMs: 2000 };
const created = { resultType: "task", status: "working", ...task };
const served = { _meta: { "io.modelcontextprotocol/serverInfo": { name: "packer", version: "1" } } };
const answer = { size: { action: "accept", content: { size: "small" } } } as const;
const label = "label\n";
const file = { type: "resource", resource: { uri: "file:///label.txt", mimeType: "text/plain", blob: btoa(label) } };
const bare = { ...task, status: "completed", result: {} };
const labelled = { ...task, taskId: "9b2f4c1d", status: "completed", result: { content: [file] } };

interface Row {
  name: string;
  act: (app: AppClient<Untyped>) => Promise<unknown>;
  request: string;
  returns: unknown;
}

const rows: Row[] = [
  {
    name: "tasks.start returns the task as the server sent it",
    act: app => app.tasks.start({ name: "pack", arguments: { answer: "task" } }),
    request: "tools/call pack declared",
    returns: { ...created, content: [], ...served },
  },
  {
    name: "tasks.start returns the tool result when the server answers directly",
    act: app => app.tasks.start({ name: "pack", arguments: { answer: "direct" } }),
    request: "tools/call pack declared",
    returns: { resultType: "complete", ...packed, ...served },
  },
  {
    name: "tasks.get gives a completed task's files as downloads",
    act: async app => {
      const got = await app.tasks.get(labelled.taskId);
      return got.status === "completed" && new Response(downloads(got.result)[0]?.stream()).text();
    },
    request: `tasks/get ${labelled.taskId} declared`,
    returns: label,
  },
  {
    name: "tasks.get returns a completed task whose result has no content as the server sent it",
    act: app => app.tasks.get(task.taskId),
    request: `tasks/get ${task.taskId} declared`,
    returns: { ...bare, ...served },
  },
  {
    name: "tools.call rejects a task it did not ask for",
    act: app => app.tools.call({ name: "pack", arguments: { answer: "task" } }).then(() => "resolved", () => "rejected"),
    request: "tools/call pack undeclared",
    returns: "rejected",
  },
  {
    name: "tasks.update sends the answers",
    act: app => app.tasks.update(task.taskId, answer),
    request: `tasks/update ${task.taskId} declared ${JSON.stringify(answer)}`,
    returns: undefined,
  },
  {
    name: "tasks.cancel asks the server to cancel",
    act: app => app.tasks.cancel(task.taskId),
    request: `tasks/cancel ${task.taskId} declared`,
    returns: undefined,
  },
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
    server.server.setRequestHandler("tasks/get", { params }, async ({ taskId }) => taskId === labelled.taskId ? labelled : bare);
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

for (const row of rows) {
  test(`tasks: ${row.name}`, async t => {
    const { app, received } = packer(t);
    assert.deepEqual(await row.act(app), row.returns);
    assert.deepEqual(received, [row.request]);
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

/** Drop a report. */
export const drop = reports.fn.write(({ id }: { id: string }): void => void jobs.set(id, { status: "cancelled" }));

/** Write a report on a store. */
const report = asTask(reports.fn.write(async ({ store }: { store: string }): Promise<string> => {
  if (store === "closed") throw new ToolError("The store is closed.", { data: { code: "closed" } });
  jobs.set(store, store === "quick" ? { status: "completed", value: { rows: 1 } } : { status: "working" });
  return store;
}, { destructive: false }), {
  get: async (id, { principal }): Promise<TaskState<{ rows: number }> | null> => {
    if (id === "locked") throw new ToolError(`${principal?.subject ?? "Nobody"} may not see it.`);
    if (id === "broken") throw new Error("secret");
    return jobs.get(id) ?? null;
  },
  cancel: id => drop({ id }),
  content: ({ rows }) => `${rows} rows`,
});

/** Clear every report. */
const clear = asTask(reports.fn.write((): string => (jobs.clear(), "cleared"), { confirm: () => "Clear every report?" }), {
  get: (): TaskState<void> => ({ status: "completed", value: undefined }),
});

/** Forget to say which task it is. */
export const forget = asTask(reports.fn.read((): string => ""), { get: (): TaskState<string> => ({ status: "completed", value: "" }) });

const contract = {
  tools: [
    { name: "report", inputSchema: { type: "object" }, outputSchema: { type: "object", properties: { rows: { type: "integer" } }, required: ["rows"] } },
    { name: "clear", inputSchema: { type: "object" } },
    { name: "forget", inputSchema: { type: "object" } },
  ],
  returns: { clear: "void" },
  tasks: { report: true, clear: true, forget: true },
} as const;
const shop = { name: "shop", version: "1" };

async function serving(t: TestContext) {
  t.after(() => jobs.clear());
  const endpoint = `${await start(t, { default: reports })}/mcp`;
  return { endpoint, client: bindApps(shop, { reports: contract }, { reports: { endpoint } }).reports };
}

test("a function with task starts work that its caller follows by its id, and a plain call waits for the result", { timeout: 20_000 }, async t => {
  const { client, endpoint } = await serving(t);
  const started = await client.report.start({ store: "São:1" });
  assert.match(started.id, /^report:\d+:São:1$/);
  assert.deepEqual(await started.status(), { done: false });
  jobs.set("São:1", { status: "working", message: "Reading orders" });
  assert.deepEqual(await started.status(), { done: false, message: "Reading orders" });

  const wait = started.result({ signal: AbortSignal.timeout(50) });
  await assert.rejects(wait, { name: "TimeoutError" });
  assert.deepEqual(await started.status(), { done: false, message: "Reading orders" });
  jobs.set("São:1", { status: "completed", value: Object.assign({ rows: 3 }, { cost: 7 }) });
  const saved = client.report.task(started.id);
  assert.deepEqual([await saved.result(), await saved.status()], [{ rows: 3 }, { done: true, value: { rows: 3 } }]);
  assert.deepEqual(await client.report({ store: "quick" }), { rows: 1 });

  const { createdAt, lastUpdatedAt, ...told } = await client.tasks.get(started.id);
  assert.partialDeepStrictEqual(told, { taskId: started.id, status: "completed", ttlMs: null, result: { content: [{ type: "text", text: "3 rows" }], structuredContent: { rows: 3 } } });
  assert.equal(Date.parse(createdAt), Number(started.id.split(":")[1]));
  assert.ok(Date.parse(lastUpdatedAt) >= Date.parse(createdAt));
  const plain = await connectClient(t, endpoint);
  assert.deepEqual(plain.getServerCapabilities()?.extensions?.[TASKS], {});
  assert.deepEqual((await plain.listTools()).tools.map(({ name, outputSchema, _meta }) => [name, outputSchema?.required, _meta]), [
    ["drop", undefined, { "sh.holon/fn": { effect: "destructive", output: "void", confirm: false } }],
    ["report", ["rows"], { "sh.holon/fn": { effect: "write", output: "object", confirm: false, task: true } }],
    ["clear", undefined, { "sh.holon/fn": { effect: "destructive", output: "void", confirm: true, task: true } }],
    ["forget", ["result"], { "sh.holon/fn": { effect: "read", output: "value", confirm: false, task: true } }],
  ]);
});

test("a start is refused, or asks its question, before there is a task", { timeout: 20_000 }, async t => {
  t.mock.method(console, "error", () => {});
  const { client } = await serving(t);
  await assert.rejects(client.report.start({ store: "closed" }), { name: "ToolCallError", text: "The store is closed.", data: { code: "closed" } });
  jobs.set("kept", { status: "working" });
  await assert.rejects(client.clear(), { name: "ToolCallError", message: /additional input required: Clear every report\?/ });
  const unable = { code: -32021, data: { requiredCapabilities: { extensions: { [TASKS]: {} } } } };
  await assert.rejects(client.tools.call({ name: "report", arguments: { store: "sf" } }), { ...unable, message: /report answers with a task, so it needs a client that supports MCP tasks/ });
  await assert.rejects(client.tools.call({ name: "clear", arguments: {} }, { elicit: () => assert.fail() }), unable);
  assert.deepEqual([...jobs.keys()], ["kept"]);
  assert.equal(await client.clear({}, { elicit: () => ({ action: "accept" }) }), undefined);
  assert.equal(jobs.size, 0);
  await assert.rejects(client.forget.start(), { code: -32603, message: /forget failed/ });
});

test("a task ends as its app says, and one that the app does not know is refused", { timeout: 20_000 }, async t => {
  const logged = t.mock.method(console, "error", () => {});
  const { client } = await serving(t);
  const { id, result, cancel } = await client.report.start({ store: "sf" });
  jobs.set("sf", { status: "failed", message: "The store closed." });
  await assert.rejects(result(), { name: "ToolCallError", text: "The store closed." });
  const changed = t.mock.method(reports, "changed");
  const notices = () => changed.mock.calls.filter(call => call.this !== reports).length; // the app itself repeats one after a rest
  await cancel();
  assert.equal(notices(), 2); // after drop, and after the cancel
  await assert.rejects(result(), (error: unknown) => error instanceof TaskCancelled && error.message === "reports.report: the task was cancelled");
  await client.clear.task("clear:1:all").cancel(); // its app has no cancel
  assert.equal(notices(), 2);

  const ask = (id: string) => client.report.task(id).status();
  for (const unknown of ["sf", "report:1:la", `count${id.slice("report".length)}`, `report:${"9".repeat(20)}:sf`]) await assert.rejects(ask(unknown), { code: -32602, message: /Task not found/ });
  const before = notices();
  for (const unknown of ["sf", "report:1:la"]) await assert.rejects(client.report.task(unknown).cancel(), { code: -32602, message: /Task not found/ });
  assert.equal(notices(), before);
  await assert.rejects(ask("report:1:locked"), { code: -32602, message: /Nobody may not see it\./ });
  assert.equal(logged.mock.callCount(), 0);
  jobs.set("sf", { status: "completed", value: { rows: 1.5 } });
  await assert.rejects(ask(id), /^Error: Invalid structured output from reports\.report/);
  jobs.set("sf", { status: "completed", value: {} as { rows: number } });
  for (const crashed of [id, "report:1:broken"]) await assert.rejects(ask(crashed), { code: -32603, message: /^(?!.*secret).*report's get failed/ });
  assert.equal(logged.mock.callCount(), 2);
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
    const { id } = JSON.parse(String(init?.body)) as { id: number };
    const answered = answers.shift()!();
    return answered instanceof Response ? answered : Response.json({ jsonrpc: "2.0", id, ...answered });
  };
  t.mock.method(Math, "random", () => 0);
  const { packer: { pack } } = bindApps(shop, { packer: { tools: [{ name: "pack", inputSchema: {}, outputSchema: {} }], tasks: { pack: true } } }, { packer: { endpoint: "http://packer.localhost/mcp", fetch } });
  assert.deepEqual(await pack.task("786512e2").result(), { size: "small" });
  await assert.rejects(pack.task("786512e2").result(), { status: 403 });
  await assert.rejects(pack.task("786512e2").result(), { code: -32001, message: /It ended\./, data: { by: "a restart" } });
  await assert.rejects(pack.start({}), /^Error: packer\.pack ran, but not as a task/);
});

test("an app starts another app's task at that app, as the caller it acts for, and asks Holon for events", { timeout: 20_000 }, async t => {
  t.after(() => jobs.clear());
  const asked: unknown[] = [];
  const { endpoint } = await serve(t, reports.createServer, ({ url, headers }) => asked.push([url, headers["mcp-method"], headers["x-holon-subject"], headers.authorization]));
  environment(t, { REPORTS_MCP_URL: endpoint, REPORTS_MCP_TOKEN: "direct-only", HOLON_APPS_URL: `${new URL(endpoint).origin}/` });
  const apps = createApps(shop, { reports: contract }).actAs("ada");
  assert.deepEqual(await apps.reports.report({ store: "quick" }), { rows: 1 });
  await assert.rejects(apps.reports.events.list(), /Method not found/);
  assert.deepEqual(asked, [
    ["/mcp", "tools/call", "ada", "Bearer direct-only"],
    ["/mcp", "tasks/get", "ada", "Bearer direct-only"],
    ["/reports/mcp", "events/list", "ada", undefined],
  ]);
});

test("a test calls a function that starts a task, and gets the result", { timeout: 20_000 }, async t => {
  const client = await testApp(reports, { principal: { subject: "ada" } });
  t.after(async () => { jobs.clear(); await client.close(); });
  assert.deepEqual(await client.call(report, { store: "quick" }), { rows: 1 });
  assert.equal(await client.call(clear, {}, { confirm: "Clear every report?" }), undefined);
  await assert.rejects(client.tasks.get("report:1:locked"), { message: /ada may not see it\./ });
});
