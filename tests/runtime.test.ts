import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { McpServer, CLIENT_INFO_META_KEY } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createApps, bindApps, downloads, type CompleteResult, type OwnApp, type SessionClient, type ToolSession } from "holon-sh/runtime";
import { environment, serve } from "./helpers.ts";

const answering = (answer: (params: { name: string; cursor?: string }) => object): typeof fetch => async (_input, init) => {
  const { id, params } = JSON.parse(String(init?.body));
  return Response.json({ jsonrpc: "2.0", id, result: { resultType: "complete", ...answer(params) } });
};

test("tools.call sends its app's identity, returns error results, and rejects output its contract does not allow", { timeout: 10000 }, async t => {
  const input = z.strictObject({ id: z.string(), limit: z.number().default(5) });
  const identities: string[] = [];
  const { endpoint } = await serve(t, () => {
    const server = new McpServer({ name: "orders", version: "1" });
    server.registerTool("get_order", { inputSchema: input }, async (args, ctx) => {
      identities.push((ctx.mcpReq.envelope as Record<string, { name: string }>)[CLIENT_INFO_META_KEY].name);
      if (args.id === "error") return { isError: true, content: [{ type: "text", text: "Unavailable" }], structuredContent: "failure" };
      if (args.id === "conflict") return { isError: true, content: [{ type: "text", text: '{"status":409}' }] };
      if (args.id === "number") return { isError: true, content: [{ type: "text", text: "404" }] };
      if (args.id === "bool") return { isError: true, content: [{ type: "text", text: "true" }] };
      if (args.id === "nil") return { isError: true, content: [{ type: "text", text: "null" }] };
      if (args.id === "structured") return { isError: true, content: [{ type: "text", text: "Conflict" }], structuredContent: { status: 409 } };
      if (args.id === "unstructured") return { content: [{ type: "text", text: "Order" }] };
      return { content: [{ type: "text", text: "Order" }], structuredContent: args.id === "bad" ? "invalid" : args.limit };
    });
    return server;
  });
  const contract = { tools: [{ name: "get_order", inputSchema: z.toJSONSchema(input, { io: "input" }), outputSchema: z.toJSONSchema(z.number()) }] } as const;
  const make = (name: string) => bindApps({ name, version: "1" }, { orders: contract }, { orders: { endpoint } }).orders;
  const [first, second] = [make("first"), make("second")];
  await Promise.all([first.get_order({ id: "valid" }), second.tools.call({ name: "get_order", arguments: { id: "valid", limit: 2 } })]);
  assert.deepEqual(identities.sort(), ["first", "second"]);
  assert.equal((await first.tools.call({ name: "get_order", arguments: { id: "error" } })).structuredContent, "failure");
  await assert.rejects(first.get_order({ id: "conflict" }), { name: "CallError", app: "orders", tool: "get_order", cancelled: false, message: '{"status":409}', text: '{"status":409}', data: undefined });
  for (const [id, text] of [["number", "404"], ["bool", "true"], ["nil", "null"]] as const) {
    await assert.rejects(first.get_order({ id }), { name: "CallError", app: "orders", tool: "get_order", text, data: undefined });
  }
  await assert.rejects(first.get_order({ id: "structured" }), { name: "CallError", app: "orders", tool: "get_order", text: "Conflict", data: { status: 409 } });
  for (const [id, pattern] of [["bad", /Invalid/], ["unstructured", /missing structuredContent/]] as const) {
    await assert.rejects(first.tools.call({ name: "get_order", arguments: { id } }), pattern);
  }
});

test("a typed call unwraps void and value outputs, and returns complete results for raw tools", async () => {
  type Shop = SessionClient<{ inputs: Record<"refresh" | "list" | "price" | "receipt" | "search", {}>; outputs: { list: { result: string[] }; price: { cents: number } }; returns: { refresh: "void"; list: "value" }; resources: {}; subscriptions: {}; occurrences: {} }>;
  const text = (text: string) => ({ type: "text" as const, text });
  const sent = {
    refresh: { content: [] },
    list: { content: [text('["lamp"]')], structuredContent: { result: ["lamp"] } },
    price: { content: [text('{"cents":5}')], structuredContent: { cents: 5 } },
    receipt: { content: [text("q3 orders.csv (text/csv, 7 bytes)"), { type: "resource" as const, resource: { uri: "file:///a%2FC:q3%20orders.csv?sig=1", mimeType: "text/csv", blob: btoa("a,b\n1,2") } }] },
    search: { content: [text("lamp")] },
  };
  const tools = Object.entries(sent).map(([name, result]) => ({ name, inputSchema: { type: "object" }, ...("structuredContent" in result && { outputSchema: { type: "object" } }) }));
  const session = { callTool: async ({ name }: { name: string }) => sent[name as keyof typeof sent] } as ToolSession;
  const shop = bindApps({ name: "test", version: "1" }, { shop: { tools, returns: { refresh: "void", list: "value" } } }, { shop: { session } }).shop as Shop;
  const refreshed: void = await shop.refresh();
  const list: string[] = await shop.list();
  const price: { cents: number } = await shop.price();
  const [receipt] = downloads(await shop.receipt());
  const searched: CompleteResult<unknown> = await shop.search();
  assert.ok(receipt instanceof File);
  assert.deepEqual([receipt.name, receipt.type, receipt.size, await receipt.text()], ["q3 orders.csv", "text/csv", 7, "a,b\n1,2"]);
  assert.deepEqual([refreshed, list, price, searched], [undefined, ["lamp"], { cents: 5 }, { ...sent.search, resultType: "complete" }]);
  assert.deepEqual(await shop.tools.call({ name: "list", arguments: {} }), { ...sent.list, resultType: "complete" });
});

test("a tool named as a namespace or as a method JavaScript calls has no function and is called and prepared by name, and a client without a contract has no functions", async () => {
  const namespaces = ["tools", "tasks", "resources"];
  const language = ["then", "toJSON", "toString", "valueOf", "toLocaleString"];
  const contract = { tools: [...namespaces, ...language, "constructor", "ship"].map(name => ({ name, inputSchema: { type: "object" } })) };
  const named = (name: string) => ({ content: [{ type: "text", text: name }] });
  const session = { callTool: async ({ name }: { name: string }) => named(name) } as ToolSession;
  const endpoint = { endpoint: "http://orders.localhost/mcp", fetch: answering(({ name }) => named(name)) };
  const { orders, hosted, bare } = bindApps({ name: "test", version: "1" }, { orders: contract, hosted: contract, bare: null }, { orders: endpoint, hosted: { session }, bare: endpoint });
  assert.deepEqual(Object.keys(orders).sort(), ["constructor", "resources", "ship", "tasks", "tools"]);
  assert.deepEqual(Object.keys(hosted).sort(), ["constructor", "resources", "ship", "tools"]);
  assert.deepEqual([Object.keys(bare).sort(), Reflect.get(bare, "ship")], [["resources", "tasks", "tools"], undefined]);
  assert.deepEqual([Object.keys(orders.tools).sort(), Object.keys(hosted.tools).sort()], [["call", "list", "prepare"], ["call", "prepare"]]);
  for (const [app, client] of Object.entries({ orders, hosted })) {
    assert.deepEqual(Object.entries(client).filter(([, value]) => typeof value === "function").map(([name]) => name), ["constructor", "ship"]);
    assert.deepEqual(language.map(name => Reflect.get(client, name)), [undefined, undefined, undefined, undefined, undefined]);
    assert.equal(await client, client);
    for (const name of [...namespaces, ...language]) {
      assert.partialDeepStrictEqual(await client.tools.call({ name, arguments: {} }), named(name));
      assert.deepEqual(client.tools.prepare({ name, arguments: { id: "o1" } }), { app, name, arguments: { id: "o1" } });
    }
  }
});

test("tools.list walks every page, and an unfinished SSE response stream rejects", { timeout: 10000 }, async () => {
  const page = (name: string, nextCursor?: string) => ({ tools: [{ name, inputSchema: { type: "object" } }], nextCursor, ttlMs: 0, cacheScope: "private" });
  const { orders, svc } = bindApps({ name: "test", version: "1" }, { orders: null, svc: null }, {
    orders: { endpoint: "http://orders.localhost/mcp", fetch: answering(({ cursor }) => cursor ? page("ship") : page("hold", "second")) },
    svc: { endpoint: "http://svc.localhost/mcp", fetch: async () => new Response(": keepalive\n\n", { headers: { "content-type": "text/event-stream" } }) },
  });
  assert.deepEqual((await orders.tools.list()).map(({ name }) => name), ["hold", "ship"]);
  await assert.rejects(svc.tools.call({ name: "drop", arguments: {} }), /outcome is unknown/);
});

test("an endpoint binding reads a resource, and an environment-bound client watches it through subscriptions", { timeout: 20000 }, async t => {
  const uri = "orders://summary";
  let total = 1;
  const resourceServer = (subscribe: boolean) => serve(t, () => {
    const server = new McpServer({ name: "orders", version: "1" }, subscribe ? { capabilities: { resources: { subscribe: true } } } : {});
    server.registerResource("summary", uri, { mimeType: "application/json" }, () => ({ ttlMs: 0, cacheScope: "private", contents: [{ uri, mimeType: "application/json", text: JSON.stringify({ total }) }] }));
    return server;
  });
  const [live, plain] = await Promise.all([resourceServer(true), resourceServer(false)]);
  const contract = { tools: [], resources: [{ name: uri, outputSchema: z.toJSONSchema(z.object({ total: z.number() })) }] } as const;
  const identity = { name: "script", version: "1" };
  assert.deepEqual(await bindApps(identity, { orders: contract }, { orders: { endpoint: live.endpoint } }).orders.resources[uri].read(), { total: 1 });

  const seen: unknown[] = [];
  environment(t, { ORDERS_MCP_URL: live.endpoint });
  for await (const value of createApps(identity, { orders: contract }).orders.resources[uri].watch()) {
    seen.push(value);
    if (total === 2) break;
    total = 2;
    live.handler.notify.resourceUpdated(uri);
  }
  assert.deepEqual(seen, [{ total: 1 }, { total: 2 }]);

  for await (const value of bindApps(identity, { orders: contract }, { orders: { endpoint: plain.endpoint } }).orders.resources[uri].watch()) {
    assert.deepEqual(value, { total: 2 });
    break;
  }
});

test("a session binding passes a call and its signal to the session, and a read rejects contents outside the contract", async () => {
  const contract = { tools: [{ name: "get_order", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false } }], resources: [{ name: "orders://summary", outputSchema: { type: "object", properties: { total: { type: "number" } }, required: ["total"] } }] } as const;
  const identity = { name: "checkout", version: "1" };
  const calls: unknown[] = [];
  const controller = new AbortController();
  const session: ToolSession = {
    callTool: async (request, options) => { controller.abort(); calls.push([request, options?.signal?.aborted]); return { content: [] }; },
    readResource: async request => ({ contents: [{ uri: request.uri, text: '{"total":"7"}' }] }),
  };
  const { orders } = bindApps(identity, { orders: contract }, { orders: { session } });
  await orders.get_order({ id: "s" }, { signal: controller.signal });
  assert.deepEqual(calls, [[{ name: "get_order", arguments: { id: "s" } }, true]]);
  await assert.rejects(orders.resources["orders://summary"].read(), /Invalid contents from orders orders:\/\/summary/);
});

test("a prepared call reaches the tool it is handed to as the tool-call object, without a file, and an app's own functions can only be prepared, by name too", async () => {
  const sent: unknown[] = [];
  const session: ToolSession = {
    callTool: async request => { sent.push(request.arguments); return { content: [] }; },
    readResource: async () => ({ contents: [] }),
  };
  const identity = { name: "com.example/checkout", version: "1" };
  const { orders } = bindApps(identity, { orders: { tools: [{ name: "hold", inputSchema: { type: "object" } }, { name: "get_order", inputSchema: { type: "object" } }] } }, { orders: { session } });
  type Checkout = OwnApp<{ inputs: { reorder: { orderId: string; pages?: unknown[] }; tasks: { since: string } }; outputs: {}; returns: {}; resources: {}; subscriptions: {}; occurrences: {} }>;
  const { checkout } = createApps(identity, {}, "checkout") as unknown as { checkout: Checkout };
  await orders.hold({ calls: [orders.get_order.prepare({ id: "o1" }), checkout.reorder.prepare({ orderId: "o2" }), checkout.tools.prepare({ name: "tasks", arguments: { since: "o1" } })] });
  assert.deepEqual(sent, [{ calls: [{ app: "orders", name: "get_order", arguments: { id: "o1" } }, { app: "checkout", name: "reorder", arguments: { orderId: "o2" } }, { app: "checkout", name: "tasks", arguments: { since: "o1" } }] }]);
  class Page { scan = new File([], "a.txt"); }
  const filed = { orderId: "o1", pages: [new Page()] };
  for (const prepare of [() => orders.hold.prepare(filed), () => orders.tools.prepare({ name: "hold", arguments: filed }), () => checkout.reorder.prepare(filed)]) assert.throws(prepare, /a prepared call is data and cannot carry a file; call the tool directly/);
  assert.deepEqual([typeof checkout.reorder, Object.keys(checkout.tools), ...["tasks", "then"].map(name => Reflect.get(checkout, name))], ["object", ["prepare"], undefined, undefined]);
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
    const { orders } = bindApps({ name: "view", version: "1" }, { orders: contract }, { orders: { endpoint: process.argv[1] } });
    assert.deepEqual(await orders.total(), { total: 1 });
    await assert.rejects(orders.total({}));
  `;
  await promisify(execFile)(process.execPath, ["--conditions=browser", "--disallow-code-generation-from-strings", "--input-type=module", "-e", view, endpoint], { cwd: import.meta.dirname });
});
