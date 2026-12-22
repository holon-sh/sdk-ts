import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { McpServer, CLIENT_INFO_META_KEY } from "@modelcontextprotocol/server";
import { DEFAULT_REQUEST_TIMEOUT_MSEC } from "@modelcontextprotocol/client";
import { z } from "zod";
import { createApps, bindApps, ToolCallError, type ToolSession } from "holon-sh/runtime";
import { serve } from "./helpers.ts";

test("callTool sends its app's identity, returns error results, and rejects output its contract does not allow", {timeout: 10000}, async t => {
  const input = z.strictObject({ id: z.string(), limit: z.number().default(5) });
  const output = z.number();
  const identities: string[] = [];
  const { endpoint } = await serve(t, () => {
    const server = new McpServer({ name: "orders", version: "1" });
    server.registerTool("get_order", { inputSchema: input }, async (args, ctx) => {
      // The SDK leaves the request envelope untyped.
      identities.push((ctx.mcpReq.envelope as Record<string, { name: string }>)[CLIENT_INFO_META_KEY].name);
      if (args.id === "error") return { isError: true, content: [{ type: "text", text: "Unavailable" }], structuredContent: "failure" };
      if (args.id === "unstructured") return { content: [{ type: "text", text: "Order" }] };
      return { content: [{ type: "text", text: "Order" }], structuredContent: args.id === "bad" ? "invalid" : args.limit };
    });
    return server;
  });
  const contract = { tools: [{ name: "get_order", inputSchema: z.toJSONSchema(input, { io: "input" }), outputSchema: z.toJSONSchema(output) }] };
  const make = (name: string) => bindApps({ name, version: "1" }, { orders: contract }, { orders: { endpoint, scoped: true } });
  const first = make("first");
  const second = make("second");
  await Promise.all([first.orders.tools.get_order({ id: "valid" }), second.orders.callTool({ name: "get_order", arguments: { id: "valid", limit: 2 } })]);
  assert.deepEqual(identities.sort(), ["first", "second"]);
  const error = await first.orders.callTool({ name: "get_order", arguments: { id: "error" } });
  assert.equal(error.structuredContent, "failure");
  for (const id of ["bad", "unstructured"]) await assert.rejects(first.orders.callTool({ name: "get_order", arguments: { id } }));
  await assert.rejects(first.orders.callTool({ name: "get_order", arguments: { id: "unstructured" } }), /missing structuredContent/);
});

test("an SSE stream that drops before returning a result rejects promptly instead of hanging, while normal SSE completes", { timeout: 10000 }, async t => {
  const { createServer } = await import("node:http");
  const { listen } = await import("./helpers.ts");
  const endpoint = await listen(t, createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
    if (method === "server/discover") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        jsonrpc: "2.0",
        id,
        result: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} } },
      }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (params?.name === "ok") {
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: { resultType: "complete", content: [{ type: "text", text: "done" }] } })}\n\n`);
    } else {
      res.write(": keepalive\n\n");
    }
    res.end();
  }));
  const { svc } = bindApps({ name: "test", version: "1" }, { svc: null }, { svc: { endpoint, scoped: true } });
  const ok = await svc.callTool({ name: "ok", arguments: {} });
  assert.equal(ok.resultType, "complete");
  await assert.rejects(svc.callTool({ name: "drop", arguments: {} }), /outcome is unknown/);
});

test("endpoint bindings carry the auth provider, and an environment-bound client watches resources through subscriptions", { timeout: 20000 }, async t => {
  const summary = z.object({ total: z.number() });
  const uri = "orders://summary";
  let total = 1;
  const authorizations: unknown[] = [];
  const installations: unknown[] = [];
  const resourceServer = (subscribe: boolean) => serve(t, () => {
    const server = new McpServer({ name: "orders", version: "1" }, subscribe ? { capabilities: { resources: { subscribe: true } } } : {});
    server.registerResource("summary", uri, { mimeType: "application/json" }, () => ({ ttlMs: 0, cacheScope: "private", contents: [{ uri, mimeType: "application/json", text: JSON.stringify({ total }) }] }));
    return server;
  }, req => { authorizations.push(req.headers.authorization); installations.push(req.headers["x-holon-installation-uid"]); });
  const [live, plain] = await Promise.all([resourceServer(true), resourceServer(false)]);
  const { endpoint } = live;
  const contract = { tools: [], resources: [{ name: uri, outputSchema: z.toJSONSchema(summary) }] };
  const identity = { name: "script", version: "1" };
  const bound = bindApps(identity, { orders: contract }, { orders: { endpoint, authProvider: { token: async () => "external" }, installationUID: "installation-one" } });
  t.after(() => bound.orders.close());
  assert.deepEqual(await bound.orders.resources[uri].read(), { total: 1 });
  assert.ok(authorizations.length > 0 && authorizations.every(value => value === "Bearer external"), JSON.stringify(authorizations));
  assert.ok(installations.length > 0 && installations.every(value => value === "installation-one"), JSON.stringify(installations));

  const seen: unknown[] = [];
  const arrivals: Array<() => void> = [];
  const next = () => new Promise<void>(resolve => arrivals.push(resolve));
  const controller = new AbortController();
  const saved = process.env;
  process.env = { ...saved, ORDERS_MCP_URL: endpoint };
  t.after(() => { process.env = saved; });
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

  let initialReads = 0;
  const broken = await serve(t, () => {
    const server = new McpServer({ name: "broken", version: "1" }, { capabilities: { resources: { subscribe: true } } });
    server.registerResource("summary", uri, { mimeType: "application/json" }, () => {
      initialReads++;
      throw new Error("boom");
    });
    return server;
  });
  const brokenClient = bindApps(identity, { orders: contract }, { orders: { endpoint: broken.endpoint } }).orders;
  t.after(() => brokenClient.close());
  await assert.rejects(brokenClient.resources[uri].watch(() => {}), /boom/);
  assert.equal(initialReads, 1);
});

test("a session binding passes a call and its signal to the session, and a custom validator's errors fail a read", async () => {
  const contract = { tools: [{ name: "get_order", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false } }], resources: [{ name: "orders://summary", outputSchema: { type: "object", properties: { total: { type: "number" } }, required: ["total"] } }] };
  const identity = { name: "checkout", version: "1" };
  const calls: unknown[] = [];
  const controller = new AbortController();
  const session: ToolSession = {
    callTool: async (request, options) => { controller.abort(); calls.push([request, options?.signal?.aborted]); return { content: [] }; },
    readResource: async request => ({ contents: [{ uri: request.uri, text: '{"total":7}' }] }),
  };
  await bindApps(identity, { orders: contract }, { orders: { session } }).orders.tools.get_order({ id: "s" }, { signal: controller.signal });
  assert.deepEqual(calls, [[{ name: "get_order", arguments: { id: "s" } }, true]]);
  const validator = () => Object.assign(() => false, { errors: ["rejected"] });
  await assert.rejects(bindApps(identity, { orders: contract }, { orders: { session } }, { validator }).orders.resources["orders://summary"].read(), /rejected/);
});

test("a prepared call reaches the tool it is handed to as the tool-call object", async () => {
  const sent: unknown[] = [];
  const session: ToolSession = {
    callTool: async request => { sent.push(request.arguments); return { content: [] }; },
    readResource: async () => ({ contents: [] }),
  };
  const contract = { tools: [{ name: "hold", inputSchema: { type: "object" } }, { name: "get_order", inputSchema: { type: "object" } }] };
  const identity = { name: "com.example/checkout", version: "1" };
  const { orders } = bindApps(identity, { orders: contract }, { orders: { session } });
  const { checkout } = createApps(identity, {}, "checkout");
  await orders.tools.hold({ calls: [orders.tools.get_order.prepare({ id: "o1" }), checkout.tools.reorder.prepare({ orderId: "o2" })] });
  assert.deepEqual(sent, [{ calls: [{ app: "orders", name: "get_order", arguments: { id: "o1" } }, { app: "checkout", name: "reorder", arguments: { orderId: "o2" } }] }]);
});

test("a failure carries the server's text and its JSON", { timeout: 10000 }, async t => {
  const problem = { type: "about:blank", title: "Conflict", status: 409 };
  const { endpoint } = await serve(t, () => {
    const server = new McpServer({ name: "files", version: "1" });
    server.registerTool("export", {}, async () => ({ isError: true, content: [{ type: "text", text: JSON.stringify(problem) }] }));
    return server;
  });
  const contract = { tools: [{ name: "export", inputSchema: { type: "object" } }] };
  const { files } = bindApps({ name: "script", version: "1" }, { files: contract }, { files: { endpoint, scoped: true } });
  await assert.rejects(files.tools.export({}), error => {
    assert.ok(error instanceof ToolCallError);
    assert.deepEqual(error.data, problem);
    assert.equal(error.text, JSON.stringify(problem));
    return true;
  });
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
  const contract = { tools: [{ name: "build", inputSchema: { type: "object" } }] };
  const { builds } = bindApps({ name: "script", version: "1" }, { builds: contract }, { builds: { endpoint } });
  t.after(() => builds.close());
  // The session connects before timers are faked.
  await builds.listTools();
  t.mock.timers.enable({ apis: ["setTimeout"] });

  const unbounded = builds.tools.build({ progress: false });
  let resume = await reached();
  t.mock.timers.tick(DEFAULT_REQUEST_TIMEOUT_MSEC + 1);
  resume();
  await unbounded;

  let progressed: () => void;
  const kept = builds.tools.build({ progress: true }, { timeout: 1000, onprogress: () => progressed() });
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
    assert.deepEqual(await orders.tools.total({}), { total: 1 });
    await assert.rejects(orders.tools.total({}));
  `;
  await promisify(execFile)(process.execPath, ["--conditions=browser", "--disallow-code-generation-from-strings", "--input-type=module", "-e", view, endpoint], { cwd: import.meta.dirname });
});
