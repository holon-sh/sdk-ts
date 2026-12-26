import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import type { OAuthClientProvider } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { bindApps, createApps } from "holon-sh/runtime";
import { fetchEndpoint, peerFetch } from "../packages/node/dist/ext/platform.node.js";
import { environment, listen, readBody, serve, type Message } from "./helpers.ts";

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

test("fetchEndpoint and peerFetch accept Request inputs with bodies, headers, credentials, and signals", async t => {
  const url = await listen(t, createServer(async (req, res) => {
    const body = (await readBody(req)).toString("utf8");
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ method: req.method, headers: req.headers, body }));
  }));
  const echo = async (response: Response) => await response.json() as { method: string; headers: Record<string, string | undefined>; body: string };

  const posted = await echo(await fetchEndpoint(new Request(url, { method: "POST", headers: { "x-req": "1" }, body: "hello" })));
  assert.deepEqual([posted.method, posted.headers["x-req"], posted.body], ["POST", "1", "hello"]);

  const overridden = await echo(await fetchEndpoint(new Request(url, { method: "POST", headers: { "x-req": "1" }, body: "kept" }), { headers: { "x-init": "2" } }));
  assert.deepEqual([overridden.headers["x-req"], overridden.headers["x-init"], overridden.body], [undefined, "2", "kept"]);

  await assert.rejects(fetchEndpoint(new Request(url, { signal: AbortSignal.abort(new Error("stop")) })), { message: "stop" });

  const asAda = peerFetch({ kind: "user", subject: "ada" });
  const forwarded = await echo(await asAda(new Request(url, { method: "POST", headers: { "x-req": "1" }, body: "hi" })));
  assert.deepEqual([forwarded.headers["x-req"], forwarded.headers["x-holon-subject"], forwarded.body], ["1", "ada", "hi"]);

  const omitted = await echo(await asAda(new Request(url, { credentials: "omit", headers: { "x-req": "1" } })));
  assert.deepEqual([omitted.headers["x-req"], omitted.headers["x-holon-subject"]], ["1", undefined]);
});
