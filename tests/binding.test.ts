import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { McpServer, CLIENT_CAPABILITIES_META_KEY } from "@modelcontextprotocol/server";
import { z } from "zod";
import { bindApps, createApps } from "holon-sh/runtime";
import { EXTENSION } from "holon-sh/ext/files";
import { environment, listen, scripted, serve } from "./helpers.ts";

function orders() {
  const server = new McpServer({ name: "orders", version: "1" });
  server.registerTool("get_order", { inputSchema: z.strictObject({ id: z.string() }) }, async ({ id }) => ({ content: [], structuredContent: { id } }));
  return server;
}

const contract = { tools: [{ name: "get_order", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false } }] };
const identity = { name: "checkout", version: "1" };

test("an explicit binding keeps one session until its signal aborts and none after, clients declare on every request that they can be asked and take files, and the environment is read on every call with the environment's bearer token", { timeout: 10000 }, async t => {
  environment(t, { PAYMENTS_MCP_URL: "" });
  const authorization = new Set();
  const { endpoint } = await serve(t, orders, req => authorization.add(req.headers.authorization));
  // Each new connection starts by discovering the server.
  let connections = 0;
  const capabilities: unknown[] = [];
  const counting: typeof fetch = async (input, init) => {
    if (typeof init?.body === "string") {
      const { method, params } = JSON.parse(init.body);
      if (method === "server/discover") connections += 1;
      capabilities.push(params._meta[CLIENT_CAPABILITIES_META_KEY]);
      if (params.arguments?.id === "held") return new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
    }
    return fetch(input, init);
  };
  const ended = new AbortController();
  const bound = bindApps(identity, { orders: contract }, { orders: { endpoint, fetch: counting } }, { signal: ended.signal });
  await bound.orders.tools.get_order({ id: "a" });
  await bound.orders.tools.get_order({ id: "b" });
  assert.equal(connections, 1);
  const declared = { elicitation: { form: {}, url: {} }, extensions: { "io.modelcontextprotocol/files": { upload: {}, download: {} } } };
  assert.deepEqual(capabilities, capabilities.map(() => declared));
  const held = bound.orders.tools.get_order({ id: "held" });
  ended.abort();
  await assert.rejects(held);
  await bound.orders.tools.get_order({ id: "c" });
  await bound.orders.tools.get_order({ id: "d" });
  assert.equal(connections, 3);
  const apps = createApps(identity, { payments: null });
  process.env.PAYMENTS_MCP_URL = endpoint;
  // payments has no contract: an untyped client that calls any tool without validation. PAYMENTS_MCP_TOKEN is read on every call too and sent as the bearer token.
  for (const [id, token, header] of [["d", "", undefined], ["e", "secret", "Bearer secret"]]) {
    process.env.PAYMENTS_MCP_TOKEN = token;
    authorization.clear();
    await apps.payments.callTool({ name: "get_order", arguments: { id } });
    assert.deepEqual([...authorization], [header]);
  }
});

const labelled = { [EXTENSION]: { downloads: [{ mimeType: "text/plain", size: 1, path: "/label.txt", credentials: "omit" }] } };

test("an environment-bound call reaches a 2026-07-28 server that refuses discovery, or leaves it unanswered until the caller aborts, with a file in its result", { timeout: 10000 }, async t => {
  const caller = new AbortController();
  const refuse = () => ({ error: { code: 1001, message: "Connect your account to continue." } });
  const abandon = () => { caller.abort(); return undefined; };
  let discover: typeof refuse | typeof abandon;
  environment(t, { ORDERS_MCP_URL: await scripted(t, ({ method }) => method === "server/discover"
    ? discover()
    : { result: { resultType: "complete", content: [], structuredContent: { id: "a" }, _meta: labelled } }) });
  const { orders: app } = createApps(identity, { orders: contract });
  for (discover of [refuse, abandon]) {
    const result = await app.callTool({ name: "get_order", arguments: { id: "a" } }, { signal: caller.signal });
    assert.deepEqual(result.structuredContent, { id: "a" });
  }
});

test("an environment-bound call follows no redirect, not even within its origin", { timeout: 10000 }, async t => {
  const reached: unknown[] = [];
  const endpoint = await listen(t, createServer((req, res) => {
    if (req.url === "/mcp") return void res.writeHead(307, { location: "/moved" }).end();
    reached.push(req.url);
    res.writeHead(404).end();
  }));
  environment(t, { ORDERS_MCP_URL: endpoint });
  await assert.rejects(createApps(identity, { orders: contract }).orders.callTool({ name: "get_order", arguments: { id: "a" } }));
  assert.deepEqual(reached, []);
});
