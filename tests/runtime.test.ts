import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { McpServer, CLIENT_INFO_META_KEY } from "@modelcontextprotocol/server";
import { DEFAULT_REQUEST_TIMEOUT_MSEC } from "@modelcontextprotocol/client";
import { z } from "zod";
import { createApps, bindApps, type CompleteResult, type OwnApp, type SessionClient, type ToolSession } from "holon-sh/runtime";
import { atEnd, environment, serve } from "./helpers.ts";

const answering = (answer: (params: { name: string; cursor?: string }) => object): typeof fetch => async (_input, init) => {
  const { id, method, params } = JSON.parse(String(init?.body));
  const result = method === "server/discover" ? { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } : answer(params);
  return Response.json({ jsonrpc: "2.0", id, result: { resultType: "complete", ...result } });
};

test("tools.call sends its app's identity, returns error results, and rejects output its contract does not allow", {timeout: 10000}, async t => {
  const input = z.strictObject({ id: z.string(), limit: z.number().default(5) });
  const output = z.number();
  const identities: string[] = [];
  const { endpoint } = await serve(t, () => {
    const server = new McpServer({ name: "orders", version: "1" });
    server.registerTool("get_order", { inputSchema: input }, async (args, ctx) => {
      // The SDK leaves the request envelope untyped.
      identities.push((ctx.mcpReq.envelope as Record<string, { name: string }>)[CLIENT_INFO_META_KEY].name);
      if (args.id === "error") return { isError: true, content: [{ type: "text", text: "Unavailable" }], structuredContent: "failure" };
      if (args.id === "conflict") return { isError: true, content: [{ type: "text", text: '{"status":409}' }] };
      if (args.id === "unstructured") return { content: [{ type: "text", text: "Order" }] };
      return { content: [{ type: "text", text: "Order" }], structuredContent: args.id === "bad" ? "invalid" : args.limit };
    });
    return server;
  });
  const contract = { tools: [{ name: "get_order", inputSchema: z.toJSONSchema(input, { io: "input" }), outputSchema: z.toJSONSchema(output) }] } as const;
  const make = (name: string) => bindApps({ name, version: "1" }, { orders: contract }, { orders: { endpoint, scoped: true } });
  const first = make("first");
  const second = make("second");
  await Promise.all([first.orders.get_order({ id: "valid" }), second.orders.tools.call({ name: "get_order", arguments: { id: "valid", limit: 2 } })]);
  assert.deepEqual(identities.sort(), ["first", "second"]);
  const error = await first.orders.tools.call({ name: "get_order", arguments: { id: "error" } });
  assert.equal(error.structuredContent, "failure");
  await assert.rejects(first.orders.get_order({ id: "conflict" }), { name: "ToolCallError", text: '{"status":409}', data: { status: 409 } });
  for (const [id, pattern] of [["bad", /Invalid/], ["unstructured", /missing structuredContent/]] as const) {
    await assert.rejects(first.orders.tools.call({ name: "get_order", arguments: { id } }), pattern);
  }
});

test("a typed call returns what its function returned, and the complete result of a tool that is no function", async () => {
  type Shop = SessionClient<{ inputs: Record<"summary" | "blank" | "note" | "refresh" | "list" | "price" | "search", {}>; outputs: { list: { result: string[] }; price: { cents: number } }; returns: { summary: "text"; blank: "text"; note: "text"; refresh: "void"; list: "value" }; resources: {}; subscriptions: {}; occurrences: {} }>;
  const text = (text: string) => ({ type: "text" as const, text });
  const sent = {
    summary: { content: [text("2 items"), text("1 order")] },
    blank: { content: [text("")] },
    note: { content: [] },
    refresh: { content: [] },
    list: { content: [text('["lamp"]')], structuredContent: { result: ["lamp"] } },
    price: { content: [text('{"cents":5}')], structuredContent: { cents: 5 } },
    search: { content: [text("lamp")] },
  };
  const tools = Object.entries(sent).map(([name, result]) => ({ name, inputSchema: { type: "object" }, ...("structuredContent" in result && { outputSchema: { type: "object" } }) }));
  const session = { callTool: async ({ name }: { name: string }) => sent[name as keyof typeof sent] } as ToolSession;
  const shop = bindApps({ name: "test", version: "1" }, { shop: { tools, returns: { summary: "text", blank: "text", note: "text", refresh: "void", list: "value" } } }, { shop: { session } }).shop as Shop;
  const summary: string = await shop.summary();
  const texts: string[] = [await shop.blank(), await shop.note()];
  const refreshed: void = await shop.refresh();
  const list: string[] = await shop.list();
  const price: { cents: number } = await shop.price();
  const searched: CompleteResult<unknown> = await shop.search();
  assert.deepEqual([summary, ...texts, refreshed, list, price, searched], ["2 items\n1 order", "", undefined, undefined, ["lamp"], { cents: 5 }, { ...sent.search, resultType: "complete" }]);
  assert.deepEqual(await shop.tools.call({ name: "list", arguments: {} }), { ...sent.list, resultType: "complete" });
});

test("a tool named as a namespace or as a method JavaScript calls has no function and is called and prepared by name, and a client without a contract has no functions", async () => {
  const namespaces = ["tools", "tasks", "resources", "events"];
  const language = ["then", "toJSON", "toString", "valueOf", "toLocaleString"];
  const contract = { tools: [...namespaces, ...language, "constructor", "ship"].map(name => ({ name, inputSchema: { type: "object" } })) };
  const named = (name: string) => ({ content: [{ type: "text" as const, text: name }] });
  const session = { callTool: async ({ name }: { name: string }) => named(name) } as ToolSession;
  const endpoint = { endpoint: "http://orders.localhost/mcp", fetch: answering(({ name }) => named(name)), scoped: true };
  const { orders, hosted, bare } = bindApps({ name: "test", version: "1" }, { orders: contract, hosted: contract, bare: null }, { orders: endpoint, hosted: { session }, bare: endpoint });
  assert.deepEqual(Object.keys(orders).sort(), ["constructor", "events", "resources", "ship", "tasks", "tools"]);
  assert.deepEqual(Object.keys(hosted).sort(), ["constructor", "resources", "ship", "tools"]);
  assert.deepEqual([Object.keys(bare).sort(), Reflect.get(bare, "ship")], [["events", "resources", "tasks", "tools"], undefined]);
  assert.deepEqual([Object.keys(orders.tools).sort(), Object.keys(hosted.tools).sort()], [["call", "list", "prepare"], ["call", "prepare"]]);
  for (const [app, client] of Object.entries({ orders, hosted })) {
    assert.deepEqual(namespaces.map(name => typeof Reflect.get(client, name) === "function"), [false, false, false, false]);
    assert.deepEqual(language.map(name => Reflect.get(client, name)), [undefined, undefined, undefined, undefined, undefined]);
    assert.equal(await client, client);
    for (const name of [...namespaces, ...language]) {
      assert.partialDeepStrictEqual(await client.tools.call({ name, arguments: {} }), named(name));
      assert.deepEqual(client.tools.prepare({ name, arguments: { id: "o1" } }), { app, name, arguments: { id: "o1" } });
    }
  }
});

test("tools.list gives the tools of every page of the server's listing", async () => {
  const page = (name: string, nextCursor?: string) => ({ tools: [{ name, inputSchema: { type: "object" } }], nextCursor, ttlMs: 0, cacheScope: "private" });
  const fetch = answering(({ cursor }) => cursor ? page("ship") : page("hold", "second"));
  const { orders } = bindApps({ name: "test", version: "1" }, { orders: null }, { orders: { endpoint: "http://orders.localhost/mcp", fetch, scoped: true } });
  assert.deepEqual((await orders.tools.list()).map(({ name }) => name), ["hold", "ship"]);
});

test("a call whose response stream ends before its result rejects, its outcome unknown", { timeout: 10000 }, async () => {
  const dropping: typeof fetch = async (_input, init) => {
    const { id, method } = JSON.parse(String(init?.body));
    return method === "server/discover"
      ? Response.json({ jsonrpc: "2.0", id, result: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } })
      : new Response(": keepalive\n\n", { headers: { "content-type": "text/event-stream" } });
  };
  const { svc } = bindApps({ name: "test", version: "1" }, { svc: null }, { svc: { endpoint: "http://svc.localhost/mcp", fetch: dropping, scoped: true } });
  await assert.rejects(svc.tools.call({ name: "drop", arguments: {} }), /outcome is unknown/);
});

test("an endpoint binding sends its installation, and an environment-bound client watches resources through subscriptions", { timeout: 20000 }, async t => {
  const summary = z.object({ total: z.number() });
  const uri = "orders://summary";
  let total = 1;
  const installations: unknown[] = [];
  const resourceServer = (subscribe: boolean) => serve(t, () => {
    const server = new McpServer({ name: "orders", version: "1" }, subscribe ? { capabilities: { resources: { subscribe: true } } } : {});
    server.registerResource("summary", uri, { mimeType: "application/json" }, () => ({ ttlMs: 0, cacheScope: "private", contents: [{ uri, mimeType: "application/json", text: JSON.stringify({ total }) }] }));
    return server;
  }, req => installations.push(req.headers["x-holon-installation-uid"]));
  const [live, plain] = await Promise.all([resourceServer(true), resourceServer(false)]);
  const { endpoint } = live;
  const contract = { tools: [], resources: [{ name: uri, outputSchema: z.toJSONSchema(summary) }] } as const;
  const identity = { name: "script", version: "1" };
  const bound = bindApps(identity, { orders: contract }, { orders: { endpoint, installationUID: "installation-one" } }, { signal: atEnd(t) });
  assert.deepEqual(await bound.orders.resources[uri].read(), { total: 1 });
  assert.ok(installations.length > 0 && installations.every(value => value === "installation-one"), JSON.stringify(installations));

  const seen: unknown[] = [];
  const arrivals: Array<() => void> = [];
  const next = () => new Promise<void>(resolve => arrivals.push(resolve));
  const controller = new AbortController();
  environment(t, { ORDERS_MCP_URL: endpoint });
  const peer = createApps(identity, { orders: contract });
  const first = next();
  const watching = peer.orders.resources[uri].watch(value => { seen.push(value); arrivals.shift()?.(); }, { signal: controller.signal });
  await first;
  const second = next();
  total = 2;
  live.handler.notify.resourceUpdated(uri);
  await second;
  assert.deepEqual(seen, [{ total: 1 }, { total: 2 }]);
  controller.abort();
  await watching;

  await assert.rejects(bindApps(identity, { orders: contract }, { orders: { endpoint: plain.endpoint } }).orders.resources[uri].watch(() => {}));

  const broken = await serve(t, () => {
    const server = new McpServer({ name: "broken", version: "1" }, { capabilities: { resources: { subscribe: true } } });
    server.registerResource("summary", uri, { mimeType: "application/json" }, () => { throw new Error("boom"); });
    return server;
  });
  await assert.rejects(bindApps(identity, { orders: contract }, { orders: { endpoint: broken.endpoint } }).orders.resources[uri].watch(() => {}), /boom/);
});

test("a session binding passes a call and its signal to the session, and a custom validator's errors fail a read", async () => {
  const contract = { tools: [{ name: "get_order", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false } }], resources: [{ name: "orders://summary", outputSchema: { type: "object", properties: { total: { type: "number" } }, required: ["total"] } }] } as const;
  const identity = { name: "checkout", version: "1" };
  const calls: unknown[] = [];
  const controller = new AbortController();
  const session: ToolSession = {
    callTool: async (request, options) => { controller.abort(); calls.push([request, options?.signal?.aborted]); return { content: [] }; },
    readResource: async request => ({ contents: [{ uri: request.uri, text: '{"total":7}' }] }),
  };
  await bindApps(identity, { orders: contract }, { orders: { session } }).orders.get_order({ id: "s" }, { signal: controller.signal });
  assert.deepEqual(calls, [[{ name: "get_order", arguments: { id: "s" } }, true]]);
  const validator = { getValidator: () => () => ({ valid: false as const, data: undefined, errorMessage: "rejected" }) };
  await assert.rejects(bindApps(identity, { orders: contract }, { orders: { session } }, { validator }).orders.resources["orders://summary"].read(), /rejected/);
});

test("a prepared call reaches the tool it is handed to as the tool-call object, and an app's own functions can only be prepared, by name too", async () => {
  const sent: unknown[] = [];
  const session: ToolSession = {
    callTool: async request => { sent.push(request.arguments); return { content: [] }; },
    readResource: async () => ({ contents: [] }),
  };
  const identity = { name: "com.example/checkout", version: "1" };
  const { orders } = bindApps(identity, { orders: { tools: [{ name: "hold", inputSchema: { type: "object" } }, { name: "get_order", inputSchema: { type: "object" } }] } }, { orders: { session } });
  type Checkout = OwnApp<{ inputs: { reorder: { orderId: string }; events: { since: string } }; outputs: {}; returns: {}; resources: {}; subscriptions: {}; occurrences: {} }>;
  const { checkout } = createApps(identity, {}, "checkout") as unknown as { checkout: Checkout };
  await orders.hold({ calls: [orders.get_order.prepare({ id: "o1" }), checkout.reorder.prepare({ orderId: "o2" }), checkout.tools.prepare({ name: "events", arguments: { since: "o1" } })] });
  assert.deepEqual(sent, [{ calls: [{ app: "orders", name: "get_order", arguments: { id: "o1" } }, { app: "checkout", name: "reorder", arguments: { orderId: "o2" } }, { app: "checkout", name: "events", arguments: { since: "o1" } }] }]);
  assert.deepEqual([typeof checkout.reorder, Object.keys(checkout.tools), ...["events", "then"].map(name => Reflect.get(checkout, name))], ["object", ["prepare"], undefined, undefined]);
});

test("a call without a timeout waits past the MCP client's default, and progress restarts a timeout", { timeout: 10000 }, async t => {
  const checkpoints: Array<() => void> = [];
  let arrived: (() => void) | undefined;
  const checkpoint = () => new Promise<void>(resume => { checkpoints.push(resume); arrived?.(); });
  const reached = async () => { while (!checkpoints.length) await new Promise<void>(resolve => (arrived = resolve)); return checkpoints.shift()!; };
  const { endpoint } = await serve(t, () => {
    const server = new McpServer({ name: "builds", version: "1" });
    server.registerTool("build", { inputSchema: z.object({ progress: z.boolean() }) }, async ({ progress }, ctx) => {
      const progressToken = ctx.mcpReq._meta?.progressToken;
      await checkpoint();
      if (progress) {
        await ctx.mcpReq.notify({ method: "notifications/progress", params: { progressToken, progress: 1 } });
        await checkpoint();
      }
      return { content: [{ type: "text", text: "built" }] };
    });
    return server;
  });
  const { builds } = bindApps({ name: "script", version: "1" }, { builds: { tools: [{ name: "build", inputSchema: { type: "object" } }] } }, { builds: { endpoint } }, { signal: atEnd(t) });
  // The session connects before timers are faked.
  await builds.tools.list();
  t.mock.timers.enable({ apis: ["setTimeout"] });

  const unbounded = builds.build({ progress: false });
  let resume = await reached();
  t.mock.timers.tick(DEFAULT_REQUEST_TIMEOUT_MSEC + 1);
  resume();
  await unbounded;

  let progressed: () => void;
  const kept = builds.build({ progress: true }, { timeout: 1000, onprogress: () => progressed() });
  resume = await reached();
  t.mock.timers.tick(800);
  await new Promise<void>(resolve => { progressed = resolve; resume(); });
  resume = await reached();
  t.mock.timers.tick(800);
  resume();
  await kept;
});

test("a typed call validates its output where code generation is disallowed, as in a view", { timeout: 10000 }, async t => {
  let calls = 0;
  const { endpoint } = await serve(t, () => {
    const server = new McpServer({ name: "orders", version: "1" });
    server.registerTool("total", {}, async () => ({ content: [], structuredContent: { total: calls++ ? "one" : 1 } }));
    return server;
  });
  // A view's bundle resolves the browser condition, and an MCP Apps host's CSP gives it no unsafe-eval: https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx#host-behavior
  const view = `
    import assert from "node:assert/strict";
    import { bindApps } from "holon-sh/runtime";
    const contract = { tools: [{ name: "total", inputSchema: { type: "object" }, outputSchema: { type: "object", properties: { total: { type: "number" } }, required: ["total"] } }] };
    const { orders } = bindApps({ name: "view", version: "1" }, { orders: contract }, { orders: { endpoint: process.argv[1], scoped: true } });
    assert.deepEqual(await orders.total(), { total: 1 });
    await assert.rejects(orders.total({}));
  `;
  await promisify(execFile)(process.execPath, ["--conditions=browser", "--disallow-code-generation-from-strings", "--input-type=module", "-e", view, endpoint], { cwd: import.meta.dirname });
});
