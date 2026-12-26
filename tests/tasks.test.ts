import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { setTimeout as pause } from "node:timers/promises";
import { ProtocolError } from "@modelcontextprotocol/client";
import { downloads } from "holon-sh/ext/files";
import { CLIENT_CAPABILITIES_META_KEY, createMcpHandler, McpServer, type CallToolResult, type ClientCapabilities } from "@modelcontextprotocol/server";
import { z } from "zod";
import { App, ToolError, type Context } from "holon-sh/app";
import { bindApps, createApps, NotATask, TaskEnded, TaskLimitError, type AppClient, type Untyped } from "holon-sh/runtime";
import { connectClient, environment, holon, listen, scripted, start } from "./helpers.ts";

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
const steps: string[] = [];
let release = Promise.withResolvers<void>();

/** Write a report on a store. */
const report = reports.fn.write(async ({ store }: { store: string }, { signal }: Context): Promise<{ rows: number }> => {
  if (store === "closed") throw new ToolError("The store is closed.", { data: { code: "closed" } });
  steps.push(`began ${store}`);
  if (store === "late") {
    await release.promise;
    throw new ToolError("The store closed.");
  }
  if (store !== "stubborn") await Promise.race([release.promise, once(signal, "abort").then(() => { throw signal.reason; })]);
  else await once(signal, "abort");
  steps.push(`ended ${store}`);
  return { rows: 3 };
}, { task: true });

const { archive } = createApps({ name: "reports", version: "1" }, { archive: null });
/** Archive the reports with another app. */
const store = reports.fn.write(async (): Promise<void> => {
  steps.push("began store");
  await archive.tools.call({ name: "put", arguments: {} });
}, { task: true });

/** Clear every report. */
const clear = reports.fn.write((): string => "cleared", { task: true, confirm: () => "Clear every report?" });

/** Count the reports. */
const count = reports.fn.read((): { count: number } => ({ count: 1 }));

const contract = {
  tools: [
    { name: "report", inputSchema: { type: "object" }, outputSchema: { type: "object", properties: { rows: { type: "integer" } }, required: ["rows"] } },
    { name: "clear", inputSchema: { type: "object" } },
    { name: "store", inputSchema: { type: "object" } },
    { name: "count", inputSchema: { type: "object" }, outputSchema: { type: "object" } },
  ],
  returns: { clear: "text", store: "void" },
  tasks: { report: true, clear: true, store: true, count: true },
} as const;

async function running(t: TestContext) {
  release = Promise.withResolvers<void>();
  steps.length = 0;
  t.after(() => release.resolve());
  const direct = `${await start(t, { default: reports })}/mcp`;
  const platform = await holon(t, { reports: direct });
  const { reports: client } = bindApps({ name: "shop", version: "1" }, { reports: contract }, { reports: { endpoint: `${platform.url}/reports/mcp` } });
  return { client, direct, ...platform };
}

test("a function started as a task goes on by itself, and its handle collects what a plain call returns", { timeout: 20_000 }, async t => {
  const { client, kept } = await running(t);
  const started = await client.report.start({ store: "sf" });
  assert.deepEqual(await started.status(), { done: false });
  kept.get(started.id)!.statusMessage = "Reading orders";
  assert.deepEqual(await started.status(), { done: false, message: "Reading orders" });

  const waiting = new AbortController();
  const wait = started.result({ signal: waiting.signal });
  waiting.abort(new Error("enough"));
  await assert.rejects(wait, /enough/);
  release.resolve();
  const saved = client.report.task(started.id);
  assert.deepEqual(await saved.result(), { rows: 3 });
  assert.deepEqual(await saved.status(), { done: true, value: { rows: 3 } });
  assert.deepEqual(steps, ["began sf", "ended sf"]);

  kept.get(started.id)!.result = { content: [], structuredContent: { rows: "many" } };
  await assert.rejects(saved.result(), /Invalid structured output from reports\.report/);
});

test("a start is refused, or asks its question, before there is a task", { timeout: 20_000 }, async t => {
  const { client, kept, direct } = await running(t);
  await assert.rejects(client.report.start({ store: "closed" }), { name: "ToolCallError", text: "The store is closed.", data: { code: "closed" } });
  await assert.rejects(client.clear.start(), { name: "ToolCallError", message: /additional input required: Clear every report\?/ });
  assert.equal(kept.size, 0);
  const cleared = await client.clear.start({}, { elicit: () => ({ action: "accept" }) });
  assert.equal(await cleared.result(), "cleared");

  const { reports: alone } = bindApps({ name: "shop", version: "1" }, { reports: contract }, { reports: { endpoint: direct } });
  const refused = await alone.report.start({ store: "sf" }).catch((error: unknown) => error);
  assert.ok(refused instanceof NotATask);
  assert.match(refused.message, /^reports\.report: report cannot be started as a task here/);
  await assert.rejects(alone.count.start(), { name: "NotATask" });
  assert.deepEqual(steps, []);
});

test("a cancelled task ends when its function has returned, and as completed when the function finished anyway", { timeout: 20_000 }, async t => {
  t.mock.method(console, "error", () => {});
  const { client, direct } = await running(t);
  const cut = await client.report.start({ store: "sf" });
  await cut.cancel();
  await assert.rejects(cut.result(), { name: "TaskEnded", cancelled: true, message: "reports.report: the task was cancelled" });
  assert.deepEqual(steps, ["began sf"]);

  const stubborn = await client.report.start({ store: "stubborn" });
  await stubborn.cancel();
  assert.deepEqual(await stubborn.result(), { rows: 3 });

  environment(t, { ARCHIVE_MCP_URL: await scripted(t, () => undefined) });
  const storing = await client.store.start();
  assert.equal(steps.at(-1), "began store");
  await storing.cancel();
  await assert.rejects(storing.result(), { name: "TaskEnded", cancelled: true });

  const { reports: alone } = bindApps({ name: "shop", version: "1" }, { reports: contract }, { reports: { endpoint: direct } });
  await assert.rejects(alone.tasks.cancel(cut.id), { code: -32602 });
});

test("a task without an answer throws a TaskEnded, and one that failed throws what a plain call does", { timeout: 20_000 }, async t => {
  const { client, kept } = await running(t);
  const late = await client.report.start({ store: "late" });
  release.resolve();
  await assert.rejects(late.result(), { name: "ToolCallError", text: "The store closed." });
  const failed = async (code: number, data?: object) => {
    kept.set("task-x", { status: "failed", error: { code, message: "It ended.", ...(data && { data }) } });
    return client.report.task("task-x").result().then(() => assert.fail(), (error: unknown) => error);
  };
  for (const reason of ["interrupted", "timed_out", "too_large", "one of a later Holon"]) {
    const ended = await failed(-32603, { reason });
    assert.ok(ended instanceof TaskEnded && !ended.cancelled);
    assert.equal(ended.message, "reports.report: It ended.");
  }
  for (const [code, data] of [[-32001, { status: 403 }], [-32603, undefined]] as const) {
    const own = await failed(code, data);
    assert.ok(ProtocolError.isInstance(own) && own.code === code);
    assert.deepEqual(own.data, data);
  }
  for (const [id, message] of [["task-0", /Task not found/], ["", /no task has an empty id/]] as const) {
    const unknown = client.report.task(id);
    for (const ask of [unknown.status, unknown.result, unknown.cancel]) {
      await assert.rejects(ask(), (error: unknown) => error instanceof TaskEnded && !error.cancelled && message.test(error.message));
    }
  }
});

const shop = new App({ name: "com.example/shop", version: "1.0.0", description: "Shop" });
const required = createApps({ name: "shop", version: "1" }, { reports: contract });
/** The rows of a report, or null while it still runs. */
const getReport = shop.fn.read(async ({ id }: { id: string }): Promise<{ rows: number | null }> => {
  const state = await required.reports.report.task(id).status();
  return { rows: state.done ? (state.value as { rows: number }).rows : null };
});

test("why a task has no answer reaches the caller of a function that collects it for them", { timeout: 20_000 }, async t => {
  t.mock.method(console, "error", () => {});
  const { client, direct, kept, url } = await running(t);
  environment(t, { REPORTS_MCP_URL: direct, HOLON_APPS_URL: url });
  const { shop: person } = bindApps({ name: "person", version: "1" }, { shop: null }, { shop: { endpoint: `${await start(t, { default: shop })}/mcp` } });
  const collect = (id: string) => person.tools.call({ name: "getReport", arguments: { id } }).then(({ content }) => content);
  const said = (text: string) => [{ type: "text", text }];
  const run = await client.report.start({ store: "sf" });
  assert.deepEqual(await collect(run.id), said('{"rows":null}'));
  await run.cancel();
  await run.result().catch(() => {});
  assert.deepEqual(await collect(run.id), said("reports.report: the task was cancelled"));
  assert.deepEqual(await collect("task-0"), said("reports.report: Task not found"));
  // What the other app says of itself is still for the log.
  kept.set("task-x", { status: "failed", error: { code: -32001, message: "The password of the store is wrong." } });
  assert.match(JSON.stringify(await collect("task-x")), /getReport failed/);
});

/** Calls another app until that fails. */
const callUntilRefused = shop.fn.read(async (): Promise<{ never: string }> => {
  for (;;) {
    await pause(200);
    await required.reports.count();
  }
}, { task: true });

test("a task goes on as its caller while Holon renews their identity, and a plain call does not", { timeout: 20_000 }, async t => {
  const signedIn = (seconds: number) => `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds, principal: { iss: "https://issuer.example", sub: "ana" } })).toString("base64url")}.signature`;
  const renewed = signedIn(60);
  const asked: string[] = [];
  let seen: string | undefined;
  const platform = await listen(t, createServer(async (req, res) => {
    const body = await text(req);
    const answer = (status: number, json: object) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(json));
    if (req.url !== "/auth/token") {
      seen = String(req.headers["x-holon-context"]);
      return void answer(200, { jsonrpc: "2.0", id: JSON.parse(body).id, result: { resultType: "complete", content: [], structuredContent: { count: 1 } } });
    }
    const { subject_token, ...form } = Object.fromEntries(new URLSearchParams(body));
    asked.push(subject_token!);
    if (JSON.stringify(form) !== JSON.stringify({ grant_type: "urn:ietf:params:oauth:grant-type:token-exchange", subject_token_type: "urn:ietf:params:oauth:token-type:jwt" })) return void answer(400, { error: "invalid_request" });
    // The second time, the task has been cancelled.
    if (subject_token === renewed) return void answer(400, { error: "invalid_request" });
    answer(200, { access_token: renewed, issued_token_type: "urn:ietf:params:oauth:token-type:jwt", token_type: "N_A", expires_in: 2 });
  }));
  environment(t, { REPORTS_MCP_URL: platform, HOLON_APPS_URL: new URL(platform).origin });
  const endpoint = `${await start(t, { default: shop }, { HOLON_PLATFORM: "1" })}/mcp`;
  for (const [_meta, last] of [[undefined, undefined], [{ "sh.holon/run": "run-1" }, renewed]] as const) {
    const first = signedIn(3);
    const client = await connectClient(t, endpoint, { headers: { "x-holon-context": first } });
    const { content } = await client.callTool({ name: "callUntilRefused", arguments: {}, _meta });
    assert.match(JSON.stringify(content), /The caller's identity has expired/);
    assert.equal(seen, last ?? first);
    assert.deepEqual(asked.slice(0, 2), last ? [first, renewed] : []);
  }
});

test("a wait for a task outlasts a server that is away for a while, and a start tells its limit", { timeout: 20_000 }, async t => {
  const answers = [
    () => new Response(null, { status: 503 }),
    () => { throw new TypeError("fetch failed"); },
    () => ({ error: { code: -32603, message: "Internal error" } }),
    () => ({ result: { resultType: "complete", ...task, status: "completed", result: packed } }),
    () => new Response(null, { status: 403 }),
    () => ({ error: { code: -32025, message: "Too many tasks", data: { limit: "tasks" } } }),
    () => ({ result: { resultType: "complete", ...packed } }),
  ];
  const fetch: typeof globalThis.fetch = async (_, init) => {
    const { id } = JSON.parse(String(init?.body)) as { id: number };
    const answered = answers.shift()!();
    return answered instanceof Response ? answered : Response.json({ jsonrpc: "2.0", id, ...answered });
  };
  t.mock.method(Math, "random", () => 0);
  const { packer: { pack } } = bindApps({ name: "shop", version: "1" }, { packer: { tools: [{ name: "pack", inputSchema: {}, outputSchema: {} }], tasks: { pack: true } } }, { packer: { endpoint: "http://packer.localhost/mcp", fetch } });
  assert.deepEqual(await pack.task("786512e2").result(), { size: "small" });
  await assert.rejects(pack.task("786512e2").result(), { status: 403 });
  await assert.rejects(pack.start({}), (error: unknown) => error instanceof TaskLimitError && error.message === "packer.pack: Too many tasks");
  await assert.rejects(pack.start({}), (error: unknown) => !(error instanceof NotATask) && /^Error: packer\.pack ran, but not as a task/.test(String(error)));
});

test("on Holon an app starts another app's task through Holon, as the caller it acts for, and calls it directly", { timeout: 20_000 }, async t => {
  const { url, direct, requests } = await running(t);
  environment(t, { REPORTS_MCP_URL: direct, REPORTS_MCP_TOKEN: "direct-only", HOLON_APPS_URL: `${url}/` });
  const apps = createApps({ name: "shop", version: "1" }, { reports: contract });
  assert.deepEqual(await apps.reports.count(), { count: 1 });
  assert.equal(requests.length, 0);
  const started = await apps.actAs("ada").reports.report.start({ store: "sf" });
  await apps.asApp().reports.report.task(started.id).status();
  await apps.reports.events.list().catch(() => {});
  assert.deepEqual(requests.slice(0, 3).map(({ path, method, headers }) => [path, method, headers["x-holon-subject"]]), [
    ["/reports/mcp", "tools/call", "ada"],
    ["/reports/mcp", "tasks/get", undefined],
    ["/reports/mcp", "events/list", undefined],
  ]);
  assert.ok(requests.every(({ headers }) => headers.authorization === undefined));
});
