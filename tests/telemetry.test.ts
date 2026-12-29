import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { propagation, SpanKind, trace } from "@opentelemetry/api";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { McpServer } from "@modelcontextprotocol/server";
import { bindApps } from "holon-sh/runtime";
import { load } from "holon-sh/serve";
import { connectClient, environment, listen, readBody, serve as serveMcp, spawnServe, start } from "./helpers.ts";

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const INCOMING = `00-${TRACE}-b7ad6b7169203331-01`;
const relayApp = join(import.meta.dirname, "fixtures/relay.ts");

async function relay(t: TestContext, origin: string) {
  const client = await connectClient(t, `${origin}/mcp`, { headers: { traceparent: INCOMING } });
  await client.callTool({ name: "relay", arguments: {} });
}

async function peer(t: TestContext) {
  const metas: unknown[] = [];
  const headers: unknown[] = [];
  const { endpoint } = await serveMcp(t, () => {
    const server = new McpServer({ name: "peer", version: "1.0.0" });
    server.registerTool("echo", {}, async ctx => { metas.push(ctx.mcpReq._meta?.traceparent); return { content: [] }; });
    return server;
  }, req => headers.push(req.headers.traceparent));
  return { endpoint, metas, headers };
}

test("without an OTLP endpoint, holon-serve still passes the caller's trace to dependencies", { timeout: 15000 }, async t => {
  const { endpoint, metas, headers } = await peer(t);
  const { origin } = await spawnServe(t, relayApp, { PEER_MCP_URL: endpoint, OTEL_EXPORTER_OTLP_ENDPOINT: "" });
  await relay(t, origin);
  // No provider records spans, so the dependency continues the caller's own span.
  assert.deepEqual(metas, [INCOMING]);
  assert.ok(headers.includes(INCOMING), JSON.stringify(headers));
});

test("with an OTLP endpoint, holon-serve exports its spans, named for the app and its session, and flushes them on SIGTERM", { timeout: 15000 }, async t => {
  const exports: Buffer[] = [];
  const otlp = await listen(t, createServer(async (req, res) => {
    if (req.url === "/v1/traces") exports.push(await readBody(req));
    res.writeHead(200, { "content-type": "application/x-protobuf" }).end();
  }));
  const { endpoint } = await peer(t);
  const { child, origin } = await spawnServe(t, relayApp, { PEER_MCP_URL: endpoint, OTEL_EXPORTER_OTLP_ENDPOINT: new URL(otlp).origin, OTEL_SERVICE_NAME: "relay-app", OTEL_RESOURCE_ATTRIBUTES: "holon.session=s1" });
  await relay(t, origin);
  child.kill("SIGTERM");
  await once(child, "exit");
  const body = Buffer.concat(exports);
  for (const text of ["relay-app", "holon.session", "s1", "tools/call relay", "tools/call echo"]) assert.ok(body.includes(text), `exported spans lack ${text}`);
  assert.ok(body.includes(Buffer.from(TRACE, "hex")), "exported spans lack the caller's trace ID");
});

test("an app's own tracer provider is kept, and the dependency continues its client span", { timeout: 10000 }, async t => {
  const exporter = new InMemorySpanExporter();
  trace.setGlobalTracerProvider(new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }));
  const { endpoint, metas, headers } = await peer(t);
  environment(t, { PEER_MCP_URL: endpoint });
  await relay(t, await start(t, await load(relayApp), { OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9" }));
  const client = exporter.getFinishedSpans().find(({ name, kind }) => name === "tools/call echo" && kind === SpanKind.CLIENT);
  const sent = `00-${TRACE}-${client?.spanContext().spanId}-01`;
  assert.deepEqual(metas, [sent]);
  assert.ok(headers.includes(sent), JSON.stringify(headers));
});

test("an outbound connection opened before a propagator is registered injects trace headers once one is registered", { timeout: 10000 }, async t => {
  propagation.disable();
  t.after(() => propagation.disable());
  const seen: Array<string | null> = [];
  const customFetch: typeof fetch = async (_input, init) => {
    seen.push(new Headers(init?.headers).get("traceparent"));
    const { id, params } = JSON.parse(String(init?.body)) as { id: number; params?: { cursor?: string } };
    if (!params?.cursor) {
      propagation.setGlobalPropagator({ inject: (_ctx, carrier, setter) => setter.set(carrier, "traceparent", INCOMING), extract: ctx => ctx, fields: () => ["traceparent"] });
      return Response.json({ jsonrpc: "2.0", id, result: { resultType: "complete", tools: [{ name: "a", inputSchema: { type: "object" } }], nextCursor: "p2", ttlMs: 0, cacheScope: "private" } });
    }
    return Response.json({ jsonrpc: "2.0", id, result: { resultType: "complete", tools: [{ name: "b", inputSchema: { type: "object" } }], ttlMs: 0, cacheScope: "private" } });
  };
  const { app } = bindApps({ name: "client", version: "1.0.0" }, { app: null }, { app: { endpoint: "http://peer.localhost/mcp", fetch: customFetch } });
  await app.tools.list();
  assert.deepEqual(seen, [null, INCOMING]);
});
