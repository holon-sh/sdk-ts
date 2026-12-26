import { once } from "node:events";
import { open, readFile, realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { context, propagation, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator } from "@opentelemetry/core";
import type { AuthInfo } from "@modelcontextprotocol/client";
import mime from "mime";
import { callerIdentifier, type Caller } from "./context.js";
import { enterPlatformServe, holder, type Answering } from "./holder.js";

/** An app's module: the MCP handler it exports by default, and the directory of its page. */
export interface App {
  default: { fetch(request: Request, options?: { authInfo?: AuthInfo }): Promise<Response>; close?(): Promise<void>; frontend?: URL };
  /** The directory of the page's files, as a file URL. Without it, the handler's own `frontend`. */
  frontend?: URL;
}

/**
 * Imports an app's module from its path, relative to the working directory, and checks that serve can run it: it
 * default-exports an MCP handler, such as createMcpHandler's, and its frontend, if it exports one, is a file URL.
 */
export async function load(entry: string): Promise<App> {
  const app: Partial<App> = await import(pathToFileURL(resolve(entry)).href);
  if (typeof app.default?.fetch !== "function") throw new Error(`${entry} must default-export an App, or another MCP handler`);
  if (app.frontend !== undefined && !(app.frontend instanceof URL && app.frontend.protocol === "file:")) throw new Error(`${entry} must export frontend as a file URL`);
  return { default: app.default, frontend: app.frontend };
}

// Holon gives a pod 60 seconds to stop, of which it waits 5 before SIGTERM, and the calls this cuts need a moment to clean up.
const DRAIN_MS = 50_000;
const wait = (ms: number, signal?: AbortSignal) => sleep(ms, undefined, { ref: false, signal });

/**
 * Runs an app at the paths Holon gives it: the MCP endpoint at `/mcp` and `/mcp/<app>`, and the page's files everywhere
 * else. Listens on `PORT` and `HOST`, or else on 127.0.0.1:3000, until SIGTERM. It then takes no more requests, ends the
 * streams that clients reopen, and exits once the calls in flight have been answered, or cuts them after 50 seconds.
 */
export async function serve(app: App): Promise<Server> {
  const { PORT = "3000", HOST = "127.0.0.1", HOLON_PLATFORM } = process.env;
  const platform = HOLON_PLATFORM === "1";
  const shutdownTelemetry = await setupTelemetry();
  const stopping = new AbortController();
  const answer = answering(app, platform, stopping.signal);
  const calls = new Set<ServerResponse>();
  const server = createServer({ maxHeaderSize: 65536 }, (req, res) => {
    // A connection that still carries a call can bring another request, which a process that stops could cut halfway.
    if (stopping.signal.aborted) { req.resume(); return void res.writeHead(503, { connection: "close" }).end(); }
    if (!isStream(req)) calls.add(res);
    res.once("close", () => { calls.delete(res); if (!server.listening) server.closeIdleConnections(); });
    answer(req, res);
  });
  await once(server.listen(Number(PORT), HOST), "listening");
  const leavePlatform = platform ? enterPlatformServe() : undefined;
  const stop = async () => {
    const closing = new Promise(resolve => server.close(resolve));
    stopping.abort();
    const cut = wait(DRAIN_MS);
    for (const res of calls) await Promise.race([new Promise(resolve => res.once("close", resolve)), cut]);
    const interrupted = calls.size > 0;
    const deadline = wait(1000);
    void deadline.then(() => server.closeAllConnections());
    await Promise.race([app.default.close?.().catch((error: unknown) => console.error(error)), deadline]);
    if (interrupted) await sleep(3000); // their functions clean up
    await closing;
    await shutdownTelemetry?.();
    await Promise.all([process.stdout, process.stderr].map(out => new Promise(resolve => out.write("", resolve))));
    process.exit();
  };
  process.once("SIGTERM", stop);
  server.once("close", () => { leavePlatform?.(); process.off("SIGTERM", stop); });
  const origin = `http://${HOST.includes(":") ? `[${HOST}]` : HOST}:${(server.address() as AddressInfo).port}`;
  console.log(`Serving ${origin}/ with the MCP endpoint at ${origin}/mcp`);
  return server;
}

/**
 * Answers a Node HTTP server's requests with an app, as `serve` does: the MCP endpoint at `/mcp` and `/mcp/<app>`, and
 * the page's files everywhere else. With `platform`, the caller is read from the headers Holon sets, so only Holon may
 * sit in front.
 */
export function handle(app: App, { platform }: { platform: boolean }): (req: IncomingMessage, res: ServerResponse) => void {
  return answering(app, platform);
}

function answering({ default: handler, frontend = handler.frontend }: App, platform: boolean, stopping?: AbortSignal): ReturnType<typeof handle> {
  const directory = frontend && new URL(frontend.href.replace(/\/?$/, "/"));
  return (req, res) =>
    void respond(handler, platform, stopping, directory, req, res).catch((error: unknown) => {
      console.error(error);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
}

// RFC 9112 §9.6 (https://www.rfc-editor.org/rfc/rfc9112#section-9.6): closing a socket while request bytes
// remain unread can send a TCP RST that discards an early response before the client reads it.
function closeUnread(req: IncomingMessage, res: ServerResponse): (() => Promise<void>) | undefined {
  if (req.complete || (req.headers["transfer-encoding"] === undefined && !(Number(req.headers["content-length"] ?? 0) > 0))) return;
  res.setHeader("connection", "close");
  req.on("error", () => {}).removeAllListeners("data").resume();
  return async () => {
    if (!res.destroyed && !res.closed) {
      res.flushHeaders();
      if (!req.complete && !req.destroyed) {
        const done = new AbortController();
        const opts = { signal: done.signal };
        await Promise.race([once(req, "end", opts), once(req, "close", opts), once(res, "close", opts), wait(50, done.signal)]).catch(() => {});
        done.abort();
      }
    }
    res.end();
  };
}

function reply(req: IncomingMessage, res: ServerResponse, status: number, headers: Record<string, string>, body?: string) {
  const finish = closeUnread(req, res);
  res.writeHead(status, headers);
  if (!finish) return void res.end(body);
  if (body) res.write(body);
  return finish();
}

// The requests whose answer is a stream that ends only when one side leaves, which its client then opens again.
const isStream = ({ method, headers }: IncomingMessage) =>
  method === "GET" ? /\btext\/event-stream\b/.test(headers.accept ?? "") : ["subscriptions/listen", "events/stream"].includes(String(headers["mcp-method"]));

const markdownHeaders = { "content-type": "text/markdown; charset=utf-8", "x-content-type-options": "nosniff", vary: "Accept" };

async function respond(handler: App["default"], platform: boolean, stopping: AbortSignal | undefined, directory: URL | undefined, req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  if (/^\/mcp(\/(?:[^/%]|%(?!2[fF])[0-9a-fA-F]{2})+)?$/.test(url.pathname)) {
    const admitted = platform ? admit(req) : { token: "", authenticated: false, authInfo: undefined, expiresAt: undefined };
    if (!admitted) return reply(req, res, 400, { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" }, "Malformed Holon context\n");
    const { authInfo, ...identity } = admitted;
    const gone = new AbortController();
    const abandoned = new AbortController();
    const signal = stopping && isStream(req) ? AbortSignal.any([gone.signal, stopping]) : gone.signal;
    const request: Answering = { ...identity, ended: false, signal: gone.signal, abandoned };
    const active = propagation.extract(context.active(), req.headers);
    const within = <T>(run: () => T) => holder.run(request, () => context.with(active, run));
    res.once("close", () => { if (!res.writableEnded) { request.ended = true; within(() => { gone.abort(); abandoned.abort(); }); } });
    const headers = new Headers();
    for (const [name, values = []] of Object.entries(req.headersDistinct))
      if (!name.startsWith("x-holon-") && name !== "authorization") for (const value of values) headers.append(name, value);
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : Readable.toWeb(req) as ReadableStream<Uint8Array>;
    try {
      const response = await within(() =>
        handler.fetch(new Request(url, { method: req.method, headers, body, duplex: "half", signal }), { authInfo }),
      );
      res.setHeaders(response.headers);
      const finish = closeUnread(req, res);
      res.writeHead(response.status === 499 ? 500 : response.status); // the MCP SDK answers 499 to a call that stopping cut, as if its caller had left
      if (response.body) {
        const reader = response.body.getReader();
        const stream = new Readable({
          read() {
            void within(() => reader.read()).then(
              ({ done, value }) => { if (!stream.destroyed) stream.push(done ? null : value); },
              error => stream.destroy(error),
            );
          },
          destroy(error, done) { void reader.cancel(error).then(() => done(error), () => done(error)); },
        });
        await pipeline(stream, res, { end: !finish }).catch(() => {});
      }
      if (finish) await finish();
      else if (!response.body) res.end();
    } finally {
      request.ended = true;
      within(() => gone.abort());
    }
    return;
  }
  const root = directory && (await webRoot(directory));
  const found = root && (req.method === "GET" || req.method === "HEAD") ? await locate(root, url.pathname) : undefined;
  // A pipelined request has no socket until its turn, and is never told if the client leaves before then.
  if (found && !res.socket) await once(res, "socket");
  const file = found && (await open(found.name).catch(() => undefined));
  if (!root || !found || !file) return missing(root, url.pathname, req, res);
  try {
    const type = mime.getType(found.name) ?? "application/octet-stream";
    const headers: Record<string, string> = { "content-type": type.startsWith("text/") ? `${type}; charset=utf-8` : type, "x-content-type-options": "nosniff", "accept-ranges": "bytes" };
    if (type === "text/html") {
      const twin = found.index ? `${url.pathname.replace(/\/?$/, "/")}index.md` : `${url.pathname}.md`;
      const own = await locate(root, twin);
      const authored = own?.index === false ? await readFile(own.name).catch(() => undefined) : undefined;
      if (authored) {
        Object.assign(headers, { vary: "Accept", link: `<./${twin.slice(url.pathname.lastIndexOf("/") + 1)}>; rel="alternate"; type="text/markdown"` });
        if (prefersMarkdown(req.headers.accept)) return void res.writeHead(200, markdownHeaders).end(authored);
      }
    }
    const { size } = await file.stat();
    let [status, start, end] = [200, 0, size - 1];
    const asked = req.headers["if-range"] === undefined && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
    if (asked && (asked[1] || asked[2])) {
      const [first, last] = asked[1] ? [Number(asked[1]), asked[2] ? Math.min(Number(asked[2]), size - 1) : size - 1] : [size - Number(asked[2]), size - 1];
      if (first >= size || last < 0) return void res.writeHead(416, { ...headers, "content-range": `bytes */${size}` }).end();
      if (first <= last) {
        [status, start, end] = [206, Math.max(first, 0), last];
        headers["content-range"] = `bytes ${start}-${end}/${size}`;
      }
    }
    res.writeHead(status, { ...headers, "content-length": end + 1 - start });
    if (req.method === "HEAD" || end < start) return void res.end();
    let closed: (() => void) | undefined;
    res.once("close", () => closed?.());
    const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, end + 1 - start));
    for (let at = start; ; ) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, end + 1 - at), at).catch(() => ({ bytesRead: 0 }));
      // Ending a response short of its content-length would let the next one on the connection pass for its body.
      if (!bytesRead || res.destroyed) return void res.destroy();
      at += bytesRead;
      const part = buffer.subarray(0, bytesRead);
      if (at > end) return void res.end(part);
      // The socket sends from the buffer itself, and a write to a closed connection may never call back.
      await new Promise<void>(sent => { closed = sent; res.write(part, () => sent()); });
    }
  } finally {
    await file.close();
  }
}

function prefersMarkdown(accept = ""): boolean {
  const q = new Map<string, number>();
  for (const range of accept.toLowerCase().split(",")) {
    const [type = "", ...params] = range.split(";").map(part => part.trim());
    const value = params.find(p => p.startsWith("q="))?.slice(2) ?? "1";
    if (!q.has(type) && /^(0(\.\d{0,3})?|1(\.0{0,3})?)$/.test(value)) q.set(type, Number(value));
  }
  const wild = q.get("text/*") ?? q.get("*/*") ?? 0;
  const md = q.get("text/markdown") ?? wild;
  const html = q.get("text/html") ?? wild;
  return md > 0 && (md > html || (md === html && q.has("text/markdown")));
}

const contextForm = /^[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function admit(req: IncomingMessage) {
  const contexts = req.headersDistinct["x-holon-context"] ?? [];
  const callers = req.headersDistinct["x-holon-caller"] ?? [];
  if (contexts.length > 1 || callers.length > 1) return;
  let caller: Caller | undefined;
  if (callers.length) {
    const [session, app, extra] = callers[0]!.split("/");
    if (extra !== undefined || !session || !app) return;
    try { caller = { app, session, identifier: callerIdentifier(app, session) }; }
    catch (error) { if (error instanceof RangeError) return; throw error; }
  }
  const [token = ""] = contexts;
  let expiresAt: number | undefined;
  let authInfo: AuthInfo | undefined;
  if (contexts.length) {
    const payload = contextForm.exec(token)?.[1];
    let claims: unknown;
    try { claims = payload && payload.length % 4 !== 1 && JSON.parse(utf8.decode(Buffer.from(payload, "base64url"))); } catch { return; }
    if (!isObject(claims)) return;
    if (typeof claims.exp === "number" && Number.isFinite(claims.exp)) expiresAt = claims.exp;
    if (claims.principal != null) {
      if (!isObject(claims.principal)) return;
      const { iss, sub, client_id, scope, claims: userClaims, act } = claims.principal;
      if (!isString(iss) || !iss || !isString(sub) || !sub
        || (client_id != null && !isString(client_id)) || (scope != null && !isString(scope))
        || (userClaims != null && !isObject(userClaims)) || (act != null && !isObject(act))) return;
      authInfo = {
        token: "", clientId: client_id ?? "", scopes: (scope ?? "").split(" ").filter(Boolean),
        extra: { ...(caller && { caller }), iss, sub, ...(userClaims && { claims: userClaims }), ...(act && { act }) },
      };
    }
  }
  const authenticated = Boolean(authInfo);
  authInfo ??= caller && { token: "", clientId: `${caller.session}/${caller.app}`, scopes: [], extra: { caller } };
  return { token, authenticated, expiresAt, ...(authInfo && { authInfo }) };
}

/**
 * Registers what an app needs to continue the traces it is called in, unless the app registered its own: an
 * AsyncLocalStorage context manager and the W3C trace context and baggage propagators always, and a tracer provider
 * exporting over OTLP when OTEL_EXPORTER_OTLP_ENDPOINT is set and OTEL_SDK_DISABLED is not "true". Without a provider,
 * context still flows from each request to the calls it makes, and nothing is exported.
 */
async function setupTelemetry(): Promise<(() => Promise<void>) | undefined> {
  const manager = new AsyncLocalStorageContextManager().enable();
  if (!context.setGlobalContextManager(manager)) manager.disable();
  propagation.setGlobalPropagator(new CompositePropagator({ propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()] }));
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT || process.env.OTEL_SDK_DISABLED?.trim().toLowerCase() === "true") return;
  // The SDK loads only when it will export, so an app without an endpoint never pays for it.
  const [{ BatchSpanProcessor, TracerProvider }, { OTLPTraceExporter }, { defaultResource, detectResources, envDetector }] = await Promise.all([
    import("@opentelemetry/sdk-trace"),
    import("@opentelemetry/exporter-trace-otlp-proto"),
    import("@opentelemetry/resources"),
  ]);
  // OTEL_SERVICE_NAME and OTEL_RESOURCE_ATTRIBUTES, which Holon sets in an app's pod, name the app and its session.
  const resource = defaultResource().merge(detectResources({ detectors: [envDetector] }));
  const provider = new TracerProvider({ resource, spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter() })] });
  if (trace.setGlobalTracerProvider(provider)) return () => provider.shutdown().catch((error: unknown) => console.error(error));
  await provider.shutdown();
}

type Root = { url: URL; real: string };

const inside = (root: string, candidate: string) => { const p = relative(root, candidate); return !isAbsolute(p) && p.split(sep)[0] !== ".."; };

async function webRoot(directory: URL): Promise<Root | undefined> {
  const base = await realpath(fileURLToPath(directory)).catch(() => undefined);
  if (!base) return;
  const web = new URL("web/", directory);
  const target = await realpath(fileURLToPath(web)).catch(() => undefined);
  return target && inside(base, target) && (await stat(target).catch(() => undefined))?.isDirectory()
    ? { url: web, real: target } : { url: directory, real: base };
}

async function locate(root: Root, pathname: string): Promise<{ name: string; index: boolean } | undefined> {
  if (/\/(\.|%2e)/i.test(pathname)) return;
  try {
    let name = await realpath(fileURLToPath(new URL(`.${pathname}`, root.url)));
    let info = await stat(name);
    const index = info.isDirectory();
    if (index) {
      name = await realpath(join(name, "index.html"));
      info = await stat(name);
    }
    if (inside(root.real, name) && info.isFile()) return { name, index };
  } catch {}
}

async function missing(root: Root | undefined, pathname: string, req: IncomingMessage, res: ServerResponse) {
  if (!prefersMarkdown(req.headers.accept)) return reply(req, res, 404, { vary: "Accept" });
  const home = root && (await locate(root, "/index.md"));
  const up = "../".repeat(pathname.split("/").length - 2) || "./";
  const next = home?.index === false ? `\n\nThe home page is at [${up}index.md](${up}index.md).` : "";
  return reply(req, res, 404, markdownHeaders, `# Not found\n\nThere is no page at this address.${next}\n`);
}
