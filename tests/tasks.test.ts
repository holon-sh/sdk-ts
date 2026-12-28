import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Client, InMemoryTransport, type CallToolResult as ToolAnswer } from "@modelcontextprotocol/client";
import { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import { CLIENT_CAPABILITIES_META_KEY, createMcpHandler, McpServer, type CallToolResult, type ClientCapabilities } from "@modelcontextprotocol/server";
import { z } from "zod";
import { App, inputRequired, newTaskId, ToolError, type MaxLength, type TaskId, type TaskState } from "holon-sh";
import { bindApps, createApps, ToolCallError, type AppClient, type ElicitHandler, type Untyped } from "holon-sh/runtime";
import { connectClient, environment, openApp, serve } from "./helpers.ts";

// https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md#extension-identifier
const TASKS = "io.modelcontextprotocol/tasks";
const packed = { content: [], structuredContent: { size: "small" } };
const task = { taskId: "786512e2", createdAt: "2026-11-26T15:04:05Z", lastUpdatedAt: "2026-11-26T15:04:05Z", ttlMs: 7200000, pollIntervalMs: 2000 };
const created = { resultType: "task", status: "working", ...task };
const served = { _meta: { "io.modelcontextprotocol/serverInfo": { name: "packer", version: "1" } } };
const bare = { ...task, status: "completed", result: {} };

const rows: Array<[string, (app: AppClient<Untyped>) => Promise<unknown>, string, unknown]> = [
  ["tasks.start returns the task as the server sent it", app => app.tasks.start({ name: "pack", arguments: { answer: "task" } }), "tools/call pack declared", { ...created, content: [], ...served }],
  ["tasks.start returns the tool result when the server answers directly", app => app.tasks.start({ name: "pack", arguments: { answer: "direct" } }), "tools/call pack declared", { resultType: "complete", ...packed, ...served }],
  ["tasks.get returns a completed task whose result has no content as the server sent it", app => app.tasks.get(task.taskId), `tasks/get ${task.taskId} declared`, { ...bare, ...served }],
  ["tools.call rejects a task it did not ask for", app => app.tools.call({ name: "pack", arguments: { answer: "task" } }).then(() => "resolved", () => "rejected"), "tools/call pack undeclared", "rejected"],
];

function packer(t: TestContext, contract: Parameters<typeof bindApps>[1]["packer"] = null) {
  const received: string[] = [];
  const tenantHeaders: Array<string | null> = [];
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "packer", version: "1" });
    server.registerTool("pack", { inputSchema: z.object({ answer: z.enum(["task", "direct"]) }) }, async ({ answer }) => (answer === "task" ? created : packed) as CallToolResult);
    server.registerTool("route", { inputSchema: z.object({ tenant: z.string().meta({ "x-mcp-header": "Tenant" }) }) }, async () => created as unknown as CallToolResult);
    server.registerTool("ping", { inputSchema: z.object({ tenant: z.string().meta({ "x-mcp-header": "Tenant" }) }) }, async () => packed);
    server.server.setRequestHandler("tasks/get", { params: z.object({ taskId: z.string() }) }, async () => bare);
    return server;
  });
  const fetch = async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.headers.get("mcp-method") === "tools/call") tenantHeaders.push(request.headers.get("mcp-param-tenant"));
    if (request.headers.get("mcp-method") === "tools/list" && !request.headers.has("x-workspace")) return new Response(null, { status: 403 });
    const body = request.method === "POST" ? await request.clone().json() as { method?: string; params?: { _meta?: Record<string, ClientCapabilities> } } : undefined;
    if (body?.method) {
      const declared = body.params?._meta?.[CLIENT_CAPABILITIES_META_KEY]?.extensions?.[TASKS] ? "declared" : "undeclared";
      received.push(`${body.method} ${request.headers.get("mcp-name")} ${declared}`);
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
interface Export { export_id: TaskId; store: string; state: TaskState; drive?: string | null }
interface Audit { audit_id: TaskId; state: TaskState }
const exported = new Map<string, Export>(), audits = new Map<string, Audit>();
const save = (job: Export): void => void exported.set(job.export_id, job);

/** Destroy everything. */
const wipe = reports.fn.write((): void => audits.clear());

/** Look at an export. */
const get_export = reports.fn.read(({ export_id }: { export_id: TaskId }): Export | null => {
  const job = exported.get(export_id);
  return job?.store === "forgetful" ? { ...job, state: inputRequired("Which drive?") } : job ?? null;
});

/** Export a store's orders. */
const export_orders = reports.task(
  reports.fn.write(async ({ store }: { store: string }): Promise<Export> => {
    if (store === "none") throw new ToolError("No such store.", { data: { code: "none" } });
    const job: Export = { export_id: newTaskId(), store, state: store === "quick" ? { status: "completed" } : { status: "working" } };
    if (store !== "unsaved") save(job);
    return job;
  }, { destructive: false, confirm: ({ store }) => (store === "all" ? "All?" : null) }),
  { get: get_export },
);

/** Pick the drive of an export. */
const pick_drive = export_orders.update((job, { drive }: { drive: (string & MaxLength<5>) | null }) => save({ ...job, drive, state: { status: "completed" } }));

/** Stop an export. */
const stop_export = export_orders.cancel(job => save({ ...job, state: { status: "cancelled" } }));

/** Get the address of an export that is ready. */
const find_export = export_orders.result(({ store, drive }): { url: string } => {
  if (drive === "gone") throw new ToolError("The drive is gone.", { data: { code: "gone" } });
  return { url: drive ?? store };
});

/** Look at an audit. */
const get_audit = reports.fn.read(({ audit_id }: { audit_id: TaskId }): Audit => {
  const audit = audits.get(audit_id);
  if (!audit) throw new ToolError("No such audit.");
  return audit;
});

/** Audit the stores. */
const audit = reports.task(reports.fn.read((): Audit => {
  const made: Audit = { audit_id: newTaskId(), state: { status: "working" } };
  audits.set(made.audit_id, made);
  return made;
}), { get: get_audit });

const wiping = () => wipe();
/** Stop an audit. */
const stop_audit = audit.cancel(job => {
  if (job.state.status === "input_required") wiping();
  else audits.set(job.audit_id, { ...job, state: { status: "cancelled" } });
});

const url = { type: "object", properties: { url: { type: "string" } }, required: ["url"] };
const contract = {
  tools: [
    { name: "export_orders", inputSchema: { type: "object" }, outputSchema: url },
    { name: "audit", inputSchema: { type: "object" } },
    { name: "find_export", inputSchema: { type: "object" }, outputSchema: url },
  ],
  annotations: { export_orders: { destructiveHint: false }, audit: { readOnlyHint: true }, find_export: { readOnlyHint: true } },
  tasks: { export_orders: true, audit: true },
  events: [{ name: "done" }],
} as const;
const shop = { name: "shop", version: "1" };
const ada = { subject: "ada" }, bob = { subject: "bob" };

/** The app's client in a test and in another app, both of which call as Ada. */
async function serving(t: TestContext) {
  t.after(() => [exported, audits].forEach(jobs => jobs.clear()));
  const person = await openApp(t, reports, { principal: ada });
  return { person, client: bindApps(shop, { reports: contract }, { reports: { endpoint: person.url } }).reports };
}

function become(state: TaskState, more: Partial<Export> = {}): Export {
  const [job, ...others] = exported.values();
  assert.equal(others.length, 0);
  const changed = { ...job!, ...more, state };
  save(changed);
  return changed;
}
const only = () => [...exported.values()].at(-1)!;
const accept = (drive: string): ElicitHandler => () => ({ action: "accept", content: { drive } });

test("a task starts, tells how it is, and stops with the effect of its own function", { timeout: 20_000 }, async t => {
  const changed = t.mock.method(reports, "changed", () => {});
  const { client, person } = await serving(t);
  const run = await client.export_orders.start({ store: "São:1" });
  assert.match(run.id, new RegExp(`^export_orders:\\d{13}:${only().export_id}$`));
  assert.deepEqual(await run.status(), { status: "working" });
  become({ status: "working", message: "Reading orders" });
  const later = client.export_orders.task(run.id);
  assert.deepEqual(await later.status(), { status: "working", message: "Reading orders" });
  await assert.rejects(later.result({ signal: AbortSignal.timeout(50) }), { name: "TimeoutError" });
  become({ status: "completed" });
  assert.deepEqual(await later.result(), { url: "São:1" });
  await later.cancel();
  assert.deepEqual(await later.status(), { status: "completed", value: { url: "São:1" } });
  const { createdAt, ...told } = await client.tasks.get(run.id);
  assert.partialDeepStrictEqual(told, { taskId: run.id, status: "completed", ttlMs: null, result: { structuredContent: { url: "São:1" } } });
  assert.equal(Date.parse(createdAt), Number(run.id.split(":")[1]));
  assert.deepEqual(await client.export_orders({ store: "quick" }), { url: "quick" });
  assert.partialDeepStrictEqual(await client.tools.call({ name: "export_orders", arguments: { store: "ny" } }), { structuredContent: { store: "ny" } });

  changed.mock.resetCalls();
  for (const [task, called] of [[await client.export_orders.start({ store: "la" }), "export_orders"], [await client.audit.start(), "audit"]] as const) {
    await task.cancel();
    assert.deepEqual(await task.status(), { status: "cancelled" });
    await assert.rejects(task.result(), { name: "ToolCallError", message: `reports.${called}: the task was cancelled` });
  }
  assert.equal(changed.mock.callCount(), 2);
  assert.deepEqual(await person.call(export_orders, { store: "quick" }), { url: "quick" });
  assert.deepEqual((await person.call(get_export, { export_id: only().export_id }))?.store, "quick");
  assert.deepEqual(await person.call(export_orders, { store: "all" }, { confirm: "Which drive?" }).catch(({ message }) => message), 'export_orders was expected to ask "Which drive?", and asked "All?"');
});

test("what a task does not come to is thrown", { timeout: 20_000 }, async t => {
  const logged = t.mock.method(console, "error", () => {});
  const { client } = await serving(t);
  await assert.rejects(client.export_orders.start({ store: "none" }), { name: "ToolCallError", text: "No such store.", data: { code: "none" } });
  await assert.rejects(client.export_orders.start({ store: "all" }), { name: "ToolCallError", message: /additional input required: All\?/ });
  for (const [store, why] of [["unsaved", /You have no such export_id/], ["forgetful", /get_export asks a new question each time it is called/]] as const) {
    await assert.rejects(client.export_orders.start({ store }), { code: -32603, message: /export_orders failed/ });
    assert.match(String(logged.mock.calls.at(-1)!.arguments[0]), why);
  }
  exported.clear();
  const run = await client.export_orders.start({ store: "sf" });
  become({ status: "failed", message: "The store closed." });
  assert.deepEqual(await run.status(), { status: "failed", message: "The store closed." });
  await assert.rejects(run.result(), { name: "ToolCallError", text: "The store closed." });
  become({ status: "completed" }, { drive: "gone" });
  assert.deepEqual(await run.status(), { status: "failed", message: "The drive is gone." });
  await assert.rejects(run.result(), { name: "ToolCallError", text: "The drive is gone.", data: { code: "gone" } });
  become({ status: "done" } as unknown as TaskState);
  await assert.rejects(run.status(), { code: -32603, message: /logs have the cause/ });
  become({ status: "working" });

  const checking = await client.audit.start();
  const [checked] = audits.values();
  audits.set(checked!.audit_id, { ...checked!, state: inputRequired("Go on?", { url: "https://example.com/audit" }) });
  await assert.rejects(checking.cancel(), { code: -32603, message: /audit's task failed/ });
  assert.equal(audits.size, 1);
  audits.clear();
  await assert.rejects(checking.status(), { code: -32602, message: /No such audit\./ });

  const [name, began, id] = run.id.split(":");
  for (const unknown of [`${name}:${began}:${newTaskId("user:https://issuer.test:ada")}`, `${name}:${began}:sf`, `${name}:${began}:`, `get_export:${began}:${id}`, id!, `${name}:0:${id}`, `${name}:${Date.now() + 120_000}:${id}`]) {
    for (const ask of ["status", "cancel"] as const) await assert.rejects(client.export_orders.task(unknown)[ask](), { code: -32602, message: /Task not found/ }, unknown);
  }
});

test("a task belongs to whoever started it", { timeout: 20_000 }, async t => {
  const { client, person } = await serving(t);
  const nobody = await openApp(t, reports), other = await openApp(t, reports, { principal: bob });
  await assert.rejects(nobody.call(export_orders, { store: "sf" }), { text: "Sign in first." });
  const { id } = await client.export_orders.start({ store: "sf" });
  const { export_id } = only();
  for (const stranger of [other, nobody]) {
    for (const ask of ["get", "cancel"] as const) await assert.rejects(stranger.tasks[ask](id), { code: -32602, message: /Task not found|Sign in first/ });
    for (const fn of [get_export, stop_export, find_export]) await assert.rejects(stranger.call(fn, { export_id }), { text: /You have none with this id\.|Sign in first\./ });
  }
  assert.deepEqual(only().state, { status: "working" });

  const made = newTaskId("user:https://issuer.test:bob");
  save({ export_id: made, store: "la", state: { status: "working" } });
  assert.equal((await other.call(get_export, { export_id: made }))?.store, "la");
  await assert.rejects(person.call(get_export, { export_id: made }), { text: "You have none with this id." });
});

test("a client without tasks gets the job, and goes on with plain functions", { timeout: 20_000 }, async t => {
  const { person } = await serving(t);
  const plain = await connectClient(t, person.url);
  assert.deepEqual(plain.getServerCapabilities()?.extensions?.[TASKS], {});
  const listed = Object.fromEntries((await plain.listTools()).tools.map(tool => [tool.name, tool]));
  assert.deepEqual(Object.keys(listed.export_orders!.outputSchema!.properties!), ["export_id", "store", "state", "drive"]);
  assert.deepEqual(Object.keys(listed.pick_drive!.inputSchema.properties!), ["export_id", "question_id", "question", "drive"]);
  assert.deepEqual([export_orders, pick_drive, stop_export, find_export, audit, stop_audit].map(({ name }) => {
    const { readOnlyHint, destructiveHint } = listed[name]!.annotations!;
    return [name, readOnlyHint ? "read" : destructiveHint ? "destructive" : "write"];
  }), [["export_orders", "write"], ["pick_drive", "write"], ["stop_export", "write"], ["find_export", "read"], ["audit", "read"], ["stop_audit", "read"]]);
  assert.doesNotMatch(JSON.stringify(listed), /x-holon/);

  const call = (name: string, args: Record<string, unknown>) => plain.callTool({ name, arguments: args }) as Promise<ToolAnswer>;
  const said = async (name: string, args: Record<string, unknown>) => (await call(name, args)).content.map(part => part.type === "text" && part.text).join("\n");
  assert.partialDeepStrictEqual(await call("export_orders", { store: "sf" }), { structuredContent: { store: "sf", state: { status: "working" } } });
  const job = { export_id: only().export_id };
  become({ status: "working", message: "Half way" });
  assert.equal(await said("find_export", job), "It is still running: Half way");

  const asks = inputRequired("Which drive?");
  become(asks);
  const waits = "It waits for a person's answer: Which drive? Ask them, then call pick_drive.";
  assert.ok((await said("get_export", job)).endsWith(waits));
  assert.equal(await said("find_export", job), waits);
  const asked = { ...job, question_id: asks.id, question: asks.question };
  for (const wrong of [{ question_id: "other" }, { question: "Which car?" }]) assert.equal(await said("pick_drive", { ...asked, ...wrong, drive: "C" }), "It asks another question now. Look at it with get_export.");
  assert.match(await said("pick_drive", { ...asked, drive: "too long" }), /drive: .*too long/);
  assert.equal(await said("pick_drive", { ...asked, drive: "C" }), "Taken. Look at how it goes on with get_export.");
  assert.equal(await said("pick_drive", { ...asked, drive: "D" }), "It waits for no answer.");
  assert.partialDeepStrictEqual(await call("find_export", job), { structuredContent: { url: "C" } });
  assert.equal(await said("stop_export", job), "It has already ended.");

  become({ status: "working" });
  await call("stop_export", job);
  assert.equal(await said("find_export", job), "It was cancelled.");
  exported.clear();
  assert.equal(await said("get_export", job), "You have no such export_id.");
});

test("a person answers what a task asks", { timeout: 20_000 }, async t => {
  const { client } = await serving(t);
  const { update } = client.tasks;
  const run = await client.export_orders.start({ store: "sf" });
  const asking = async () => {
    const state = await run.status();
    assert.equal(state.status, "input_required");
    return Object.keys(state.inputRequests)[0]!;
  };
  const first = inputRequired("Which car?");
  become(first);
  const old = await asking();
  become({ ...first, question: "Which drive?" });
  const key = await asking();
  const waiting = await run.status();
  assert.deepEqual(waiting, {
    status: "input_required",
    message: "Which drive?",
    inputRequests: { [key]: { method: "elicitation/create", params: { mode: "form", message: "Which drive?", requestedSchema: { type: "object", properties: { drive: { type: "string", maxLength: 5 } }, required: ["drive"] } } } },
  });
  await assert.rejects(run.result(), { name: "ToolCallError", message: /Which drive\?/ });

  await update(run.id, { [old]: { action: "accept", content: { drive: "A" } } });
  await update(run.id, { [key]: { action: "cancel" } });
  for (const [content, why] of [[{}, /drive/], [{ drive: "too long" }, /too long/]] as const) await assert.rejects(update(run.id, { [key]: { action: "accept", content } }), { code: -32602, message: why });
  assert.deepEqual(await run.status(), waiting);
  await update(run.id, { [key]: { action: "accept", content: { drive: "C" } } });
  assert.deepEqual(await run.result(), { url: "C" });
  await update(run.id, { [key]: { action: "accept", content: { drive: "D" } } });
  assert.equal(only().drive, "C");

  become(inputRequired("Which drive?"));
  const again = await asking();
  assert.notEqual(again, key);
  await update(run.id, { [again]: { action: "decline" } });
  assert.partialDeepStrictEqual(only(), { drive: null, state: { status: "completed" } });
});

test("the clients of a person who can be asked put a task's question to them", { timeout: 20_000 }, async t => {
  const { client, person } = await serving(t);
  const run = await client.export_orders.start({ store: "sf" });
  const asked: string[] = [];
  const answer: ElicitHandler = question => (asked.push(question.message), { action: "accept", content: { drive: "C" } });
  become(inputRequired("Which drive?"));
  await assert.rejects(run.result({ elicit: () => ({ action: "cancel" }) }), { name: "ToolCallError", message: /Which drive\?/ });
  await assert.rejects(run.result({ signal: AbortSignal.timeout(50), elicit: () => new Promise(() => {}) }), { name: "TimeoutError" });
  assert.deepEqual(await run.result({ elicit: answer }), { url: "C" });
  assert.deepEqual(asked, ["Which drive?"]);

  const asks = inputRequired("Which drive?");
  become(asks);
  const listed = (await person.tools.list()).find(({ name }) => name === "pick_drive")!;
  assert.deepEqual(listed.inputSchema.required, ["export_id", "question_id", "question"]);
  const sent = { name: "pick_drive", arguments: { export_id: only().export_id, question_id: asks.id, question: asks.question, drive: "agent" } };
  const waiting = await person.tools.call(sent);
  assert.deepEqual(waiting.resultType === "input_required" && Object.keys(waiting.inputRequests!), [asks.id]);
  assert.partialDeepStrictEqual(await person.tools.call({ ...sent, inputResponses: { [asks.id]: { action: "cancel" } } }), { isError: true, content: [{ type: "text", text: "Nobody answered, so it still waits." }] });
  assert.deepEqual(only().state, asks);
  await person.tools.call(sent, { elicit: accept("C") });
  assert.partialDeepStrictEqual(only(), { drive: "C", state: { status: "completed" } });
});

test("only a client that can show a question gets it", { timeout: 20_000 }, async t => {
  const { client, person } = await serving(t);
  const { id } = await client.export_orders.start({ store: "sf" });
  const told = async (elicitation?: ClientCapabilities["elicitation"]) => {
    const tasks = new TasksClientExtension();
    await connectClient(t, person.url, { extensions: [tasks], capabilities: elicitation ? { elicitation } : {} });
    return tasks.get(id);
  };
  const page = inputRequired("Sign in.", { url: "https://example.com/drives" });
  for (const [question, words] of [[inputRequired("Which drive?"), "Ask them, then call pick_drive."], [page, `They do that at ${page.url}`]] as const) {
    become(question);
    const { status, statusMessage } = await told();
    assert.ok(status === "working" && statusMessage?.endsWith(words), statusMessage);
  }
  assert.equal((await told({ form: {} })).status, "working");

  const waiting = await client.export_orders.task(id).status();
  assert.equal(waiting.status, "input_required");
  const [key, asked] = Object.entries(waiting.inputRequests)[0]!;
  assert.deepEqual(asked.params, { mode: "url", message: "Sign in.", url: page.url });
  await client.tasks.update(id, { [key]: { action: "accept" } });
  assert.deepEqual(only().state, page);
  await client.tasks.update(id, { [key]: { action: "decline" } });
  assert.deepEqual(only().state, { status: "cancelled" });
});

test("a person answers through a client of an earlier version", { timeout: 20_000 }, async t => {
  t.after(() => exported.clear());
  const asks = inputRequired("Which drive?");
  const export_id = newTaskId("user:https://issuer.test:ada");
  save({ export_id, store: "sf", state: asks });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await reports.createServer().connect(far);
  const send = near.send.bind(near), authInfo = { token: "", clientId: "test", scopes: [], extra: { iss: "https://issuer.test", sub: "ada" } };
  near.send = message => send(message, { authInfo });
  const client = new Client({ name: "old", version: "1.0.0" }, { capabilities: { elicitation: {} }, versionNegotiation: { mode: "legacy" } });
  client.setRequestHandler("elicitation/create", ({ params }) => ({ action: "accept", content: { drive: params.message.slice(-6, -1) } }));
  await client.connect(near);
  const answered = await client.callTool({ name: "pick_drive", arguments: { export_id, question_id: asks.id, question: asks.question } });
  assert.notEqual(answered.isError, true);
  assert.partialDeepStrictEqual(only(), { drive: "drive", state: { status: "completed" } });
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
  const atOnce = await pack.start({});
  assert.deepEqual([await atOnce.status(), await atOnce.result()], [{ status: "completed", value: { size: "small" } }, { size: "small" }]);
});

test("an app starts another app's task at that app, as the caller it acts for, and asks Holon for events", { timeout: 20_000 }, async t => {
  t.after(() => exported.clear());
  const asked: unknown[] = [];
  const { endpoint } = await serve(t, reports.createServer, req => {
    const { url, headers } = req, sub = headers["x-holon-subject"];
    asked.push([url, headers["mcp-method"], sub, headers.authorization]);
    Object.assign(req, { auth: { clientId: "test", scopes: [], extra: { iss: "https://issuer.test", sub } } });
  });
  environment(t, { REPORTS_MCP_URL: endpoint, REPORTS_MCP_TOKEN: "direct-only", HOLON_APPS_URL: `${new URL(endpoint).origin}/` });
  const apps = createApps(shop, { reports: contract }).actAs("ada");
  assert.deepEqual(await apps.reports.export_orders({ store: "quick" }), { url: "quick" });
  await assert.rejects(apps.reports.done.now({}), /Method not found/);
  assert.deepEqual(asked, [
    ["/mcp", "tools/call", "ada", "Bearer direct-only"],
    ["/mcp", "tasks/get", "ada", "Bearer direct-only"],
    ["/reports/mcp", "events/list", "ada", undefined],
  ]);
});
