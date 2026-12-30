import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import type { OAuthClientProvider } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { bindApps, createApps } from "holon-sh/runtime";
import { environment, listen, serve, type Message } from "./helpers.ts";

function orders() {
  const server = new McpServer({ name: "orders", version: "1" });
  server.registerTool("get_order", { inputSchema: z.strictObject({ id: z.string() }) }, async ({ id }) => ({ content: [], structuredContent: { id, declared: server.server.getClientCapabilities() } }));
  return server;
}

const contract = { tools: [{ name: "get_order", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false } }] } as const;
const identity = { name: "checkout", version: "1" };

test("an explicit and an environment-bound call each send a server one request, clients declare only that they can be asked and take files, and the environment is read on every call with the environment's bearer token", { timeout: 10000 }, async t => {
  environment(t, { PAYMENTS_MCP_URL: "" });
  const authorization = new Set();
  const requests: unknown[] = [];
  const { endpoint } = await serve(t, orders, req => {
    authorization.add(req.headers.authorization);
    requests.push(req.headers["mcp-method"]);
  });
  const bound = bindApps(identity, { orders: contract }, { orders: { endpoint } });
  const { structuredContent } = await bound.orders.get_order({ id: "a" }) as { structuredContent: unknown };
  assert.deepEqual(structuredContent, { id: "a", declared: { elicitation: { form: {}, url: {} }, extensions: { "io.modelcontextprotocol/files": {} } } });
  await bound.orders.get_order({ id: "b" });
  const apps = createApps(identity, { payments: null });
  process.env.PAYMENTS_MCP_URL = endpoint;
  // payments has no contract: a client that calls any tool by name without validation. PAYMENTS_MCP_TOKEN is read on every call too and sent as the bearer token.
  for (const [id, token, header] of [["d", "", undefined], ["e", "secret", "Bearer secret"]]) {
    process.env.PAYMENTS_MCP_TOKEN = token;
    authorization.clear();
    await apps.payments.tools.call({ name: "get_order", arguments: { id } });
    assert.deepEqual([...authorization], [header]);
  }
  assert.deepEqual(requests, Array(4).fill("tools/call"));
  const asked: unknown[] = [];
  process.env.HOLON_APPS_URL = new URL(await listen(t, createServer((req, res) => {
    asked.push([req.method, req.url, req.headers.authorization, req.headers["x-holon-subject"]]);
    const status = { "/payments/mcp": 307, "/missing/mcp": 403, "/away/mcp": 503 }[req.url!];
    if (status) res.writeHead(status, { location: endpoint }).end();
  }))).origin;
  process.env.PAYMENTS_MCP_URL = "";
  authorization.clear();
  await apps.withSubject("alice").payments.tools.call({ name: "get_order", arguments: { id: "f" } });
  assert.deepEqual([...authorization], [undefined]);
  for (const [name, refusal] of [["missing", /missing is unavailable/], ["away", { status: 503 }], ["stuck", /timed out/]] as const) {
    await assert.rejects(createApps(identity, { [name]: null })[name]!.tools.call({ name: "get_order", arguments: { id: "g" } }, { timeout: name === "stuck" ? 50 : 5000 }), refusal);
  }
  assert.deepEqual(asked, ["payments", "missing", "away", "stuck"].map(name => ["GET", `/${name}/mcp`, undefined, undefined]));
});

test("an endpoint binding's OAuth provider discards the credentials its authorization server refuses", { timeout: 10000 }, async t => {
  const endpoint = await listen(t, createServer((req, res) => req.url === "/token"
    ? res.writeHead(400, { "content-type": "application/json" }).end('{"error":"invalid_client"}')
    : res.writeHead(req.url === "/mcp" ? 401 : 404).end()));
  const { origin } = new URL(endpoint);
  const discarded: string[] = [];
  const authProvider: OAuthClientProvider = {
    sdkLogger: {},
    redirectUrl: "http://localhost/callback",
    clientMetadata: { redirect_uris: ["http://localhost/callback"] },
    discoveryState: () => ({ authorizationServerUrl: origin, authorizationServerMetadata: { issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, response_types_supported: ["code"] } }),
    clientInformation: () => ({ client_id: "checkout" }),
    tokens: () => ({ access_token: "stale", token_type: "Bearer", refresh_token: "stale" }),
    saveTokens: () => {},
    invalidateCredentials: scope => void discarded.push(scope),
    redirectToAuthorization: () => {},
    saveCodeVerifier: () => {},
    codeVerifier: () => "",
  };
  const { orders: app } = bindApps(identity, { orders: contract }, { orders: { endpoint, authProvider } });
  await assert.rejects(app.get_order({ id: "a" }));
  assert.deepEqual(discarded, ["client", "tokens"]);
});

test("a call reads a result sent under a reason phrase outside ASCII", { timeout: 10000 }, async t => {
  environment(t, { ORDERS_MCP_URL: await listen(t, createServer(async (req, res) => {
    const { id } = await json(req) as Message;
    res.writeHead(200, "Reçu", { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result: { resultType: "complete", content: [], structuredContent: { id: "a" } } }));
  })) });
  const result = await createApps(identity, { orders: contract }).orders.tools.call({ name: "get_order", arguments: { id: "a" } });
  assert.deepEqual(result.structuredContent, { id: "a" });
});

test("an environment-bound call follows no redirect, not even within its origin", { timeout: 10000 }, async t => {
  const reached: unknown[] = [];
  const endpoint = await listen(t, createServer((req, res) => {
    if (req.url === "/mcp") return void res.writeHead(307, { location: "/moved" }).end();
    reached.push(req.url);
    res.writeHead(404).end();
  }));
  environment(t, { ORDERS_MCP_URL: endpoint });
  await assert.rejects(createApps(identity, { orders: contract }).orders.tools.call({ name: "get_order", arguments: { id: "a" } }));
  assert.deepEqual(reached, []);
});
