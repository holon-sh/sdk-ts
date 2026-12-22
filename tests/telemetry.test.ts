import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { context, propagation, ROOT_CONTEXT, SpanKind, trace, TraceFlags } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider, type ReadableSpan } from "@opentelemetry/sdk-trace";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { bindApps, createApps } from "holon-sh/runtime";
import { serve, type App } from "holon-sh/serve";
import { serve as serveMcp } from "./helpers.ts";

const exporter = new InMemorySpanExporter();
trace.setGlobalTracerProvider(new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }));
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
propagation.setGlobalPropagator(new W3CTraceContextPropagator());

const HEADER_TRACE = "0af7651916cd43dd8448eb211c80319c";
const META_TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const parent = (traceId: string) => `00-${traceId}-b7ad6b7169203331-01`;

function environment(t: TestContext, variables: Record<string, string>) {
  const saved = process.env;
  process.env = { ...saved, ...variables };
  t.after(() => { process.env = saved; });
}

async function start(t: TestContext, server: (() => McpServer) | App["default"]) {
  environment(t, { PORT: "0", OTEL_SERVICE_NAME: "relay-app", OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9" });
  const http = await serve({ default: typeof server === "function" ? createMcpHandler(server) : server });
  t.after(() => { http.closeAllConnections(); http.close(); });
  return `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
}

async function rawCall(t: TestContext, endpoint: string, name: string, { header, meta }: { header?: string; meta?: Record<string, unknown> }) {
  const client = new Client({ name: "test", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint), {
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      if (header) headers.set("traceparent", header);
      return fetch(input, { ...init, headers });
    },
  }));
  t.after(() => client.close());
  return client.callTool({ name, arguments: {}, ...(meta && { _meta: meta }) });
}

const named = (name: string, kind: SpanKind) => (span: ReadableSpan) => span.name === name && span.kind === kind;
const parentOf = (span: ReadableSpan) => span.parentSpanContext?.spanId;

test("a request continues the trace from its traceparent header or params._meta", { timeout: 10000 }, async t => {
  const endpoint = await start(t, () => {
    const server = new McpServer({ name: "app", version: "1.0.0" }, { openTelemetry: true });
    server.registerTool("noop", {}, async () => ({ content: [] }));
    return server;
  });
  for (const { expected, ...sent } of [
    { header: parent(HEADER_TRACE), expected: HEADER_TRACE },
    { meta: { traceparent: parent(META_TRACE) }, expected: META_TRACE },
  ]) {
    exporter.reset();
    await rawCall(t, endpoint, "noop", sent);
    const span = exporter.getFinishedSpans().find(named("tools/call noop", SpanKind.SERVER));
    assert.ok(span, JSON.stringify(exporter.getFinishedSpans().map(({ name }) => name)));
    assert.equal(span.spanContext().traceId, expected);
    assert.equal(parentOf(span), "b7ad6b7169203331");
    assert.deepEqual(
      { method: span.attributes["mcp.method.name"], tool: span.attributes["gen_ai.tool.name"] },
      { method: "tools/call", tool: "noop" },
    );
  }
});

test("a call a handler makes carries its trace to the dependency in _meta and headers, and other _meta keys stay", { timeout: 10000 }, async t => {
  const seen: Array<{ header?: string; meta?: Record<string, unknown> }> = [];
  const headers: string[] = [];
  const peer = await serveMcp(t, () => {
    const server = new McpServer({ name: "peer", version: "1.0.0" });
    server.registerTool("echo", {}, async ctx => {
      seen.push({ meta: { ...ctx.mcpReq._meta } });
      return { content: [] };
    });
    server.registerTool("fail", {}, async () => ({ content: [], isError: true }));
    return server;
  }, req => { if (typeof req.headers.traceparent === "string") headers.push(req.headers.traceparent); });
  environment(t, { PEER_MCP_URL: peer.endpoint });
  const identity = { name: "generated-name", version: "1.0.0" };
  const endpoint = await start(t, () => {
    const server = new McpServer({ name: "app", version: "1.0.0" }, { openTelemetry: true });
    server.registerTool("relay", {}, async () => {
      await new Promise(resolve => setTimeout(resolve, 1));
      await createApps(identity, { peer: null }).peer.callTool({ name: "echo", arguments: {}, _meta: { custom: "kept" } });
      await createApps(identity, { peer: null }).peer.callTool({ name: "fail", arguments: {} });
      return { content: [] };
    });
    return server;
  });

  exporter.reset();
  await rawCall(t, endpoint, "relay", { header: parent(HEADER_TRACE) });
  const spans = exporter.getFinishedSpans();
  const server = spans.find(named("tools/call relay", SpanKind.SERVER))!;
  const echo = spans.find(named("tools/call echo", SpanKind.CLIENT))!;
  const fail = spans.find(named("tools/call fail", SpanKind.CLIENT))!;
  assert.ok(server && echo && fail, JSON.stringify(spans.map(({ name, kind }) => [name, kind])));
  for (const span of [echo, fail]) {
    assert.equal(span.spanContext().traceId, HEADER_TRACE);
    assert.equal(parentOf(span), server.spanContext().spanId);
  }
  assert.equal(echo.attributes["error.type"], undefined);
  assert.equal(fail.attributes["error.type"], "tool_error");

  const sent = `00-${HEADER_TRACE}-${echo.spanContext().spanId}-01`;
  assert.equal(seen[0]?.meta?.traceparent, sent);
  assert.equal(seen[0]?.meta?.custom, "kept");
  assert.ok(headers.includes(sent), JSON.stringify(headers));
});

test("a tool error and a JSON-RPC error set attributes on the server span", { timeout: 10000 }, async t => {
  const endpoint = await start(t, () => {
    const server = new McpServer({ name: "app", version: "1.0.0" }, { openTelemetry: true });
    server.registerTool("broken", {}, async () => ({ content: [{ type: "text", text: "no" }], isError: true }));
    return server;
  });
  exporter.reset();
  await rawCall(t, endpoint, "broken", {});
  await rawCall(t, endpoint, "missing", {}).catch(() => {});
  const spans = exporter.getFinishedSpans();
  assert.equal(spans.find(named("tools/call broken", SpanKind.SERVER))?.attributes["error.type"], "tool_error");
  const missing = spans.find(span => span.kind === SpanKind.SERVER && span.attributes["mcp.method.name"] === "tools/call" && span.attributes["rpc.response.status_code"] !== undefined);
  assert.ok(missing);
  assert.match(String(missing.attributes["rpc.response.status_code"]), /^-3260[12]$/);
  assert.equal(missing.attributes["error.type"], undefined);
});

test("a dependency call outside any request starts its own trace at its client span", { timeout: 10000 }, async t => {
  const metas: Array<Record<string, unknown> | undefined> = [];
  const peer = await serveMcp(t, () => {
    const server = new McpServer({ name: "peer", version: "1.0.0" });
    server.registerTool("echo", {}, async ctx => { metas.push(ctx.mcpReq._meta); return { content: [] }; });
    return server;
  });
  environment(t, { PEER_MCP_URL: peer.endpoint, OTEL_SERVICE_NAME: "" });
  exporter.reset();
  await context.with(ROOT_CONTEXT, () => createApps({ name: "x", version: "1" }, { peer: null }).peer.callTool({ name: "echo", arguments: {} }));
  const [client] = exporter.getFinishedSpans().filter(named("tools/call echo", SpanKind.CLIENT));
  assert.ok(client);
  assert.equal(client.parentSpanContext, undefined);
  assert.equal(metas[0]?.traceparent, `00-${client.spanContext().traceId}-${client.spanContext().spanId}-0${TraceFlags.SAMPLED}`);
});

test("a page with no propagator keeps the traceparent it puts in _meta", { timeout: 10000 }, async t => {
  const metas: Array<Record<string, unknown> | undefined> = [];
  const peer = await serveMcp(t, () => {
    const server = new McpServer({ name: "peer", version: "1.0.0" });
    server.registerTool("echo", {}, async ctx => { metas.push(ctx.mcpReq._meta); return { content: [] }; });
    return server;
  });
  environment(t, { PEER_MCP_URL: peer.endpoint });
  propagation.disable();
  t.after(() => propagation.setGlobalPropagator(new W3CTraceContextPropagator()));
  await createApps({ name: "x", version: "1" }, { peer: null }).peer.callTool({ name: "echo", arguments: {}, _meta: { traceparent: parent(META_TRACE) } });
  assert.equal(metas[0]?.traceparent, parent(META_TRACE));
});

const toolCall = (name: string, padding = "") => JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { padding } } });
const post = (endpoint: string, body: string) => fetch(endpoint, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body });

test("the handler's own request body limit applies without serve buffering the body", { timeout: 10000 }, async t => {
  const endpoint = await start(t, createMcpHandler(() => new McpServer({ name: "app", version: "1.0.0" }), { maxRequestBodySize: 256 }));
  assert.equal((await post(endpoint, toolCall("noop", "x".repeat(1024)))).status, 413);
});

test("a call cancelled after its response stream opened, on a kept connection, ends its span", { timeout: 10000 }, async t => {
  const peer = await serveMcp(t, () => {
    const server = new McpServer({ name: "peer", version: "1.0.0" });
    server.registerTool("wait", {}, async ctx => {
      await ctx.mcpReq.notify({ method: "notifications/progress", params: { progressToken: ctx.mcpReq._meta?.progressToken!, progress: 1 } });
      await new Promise(resolve => ctx.mcpReq.signal.addEventListener("abort", resolve));
      return { content: [] };
    });
    return server;
  });
  const { peer: client } = bindApps({ name: "x", version: "1" }, { peer: null }, { peer: { endpoint: peer.endpoint } });
  t.after(() => client.close());
  exporter.reset();
  const controller = new AbortController();
  await assert.rejects(client.callTool({ name: "wait", arguments: {} }, { signal: controller.signal, onprogress: () => controller.abort() }));
  const span = exporter.getFinishedSpans().find(named("tools/call wait", SpanKind.CLIENT));
  assert.equal(span?.attributes["error.type"], "cancelled");
});
