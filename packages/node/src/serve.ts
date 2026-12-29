/**
 * Runs an app as a plain Node.js server, without Holon.
 *
 * ```ts
 * import { serve } from "holon-sh/serve";
 *
 * await serve(await import("./server.ts"));
 * ```
 *
 * The `holon-serve` command does the same: `npx holon-serve server.ts`.
 *
 * @module holon-sh/serve
 */
import { once } from "node:events";
import { open, readFile, realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AuthInfo } from "@modelcontextprotocol/client";
import { callerOf } from "./context.js";
import { enterPlatformServe, holder, type Answering } from "./holder.js";
import { isRecord } from "./protocol.js";

type OtelApi = typeof import("@opentelemetry/api");
const otelGlobal = () => (globalThis as Record<symbol, Record<string, unknown> | undefined>)[Symbol.for("opentelemetry.js.api.1")];
const hasGlobalOtel = () => {
  const api = otelGlobal();
  return Boolean(api?.trace || api?.propagation || api?.context);
};
const hasTraceHeaders = (headers: IncomingMessage["headers"]) =>
  headers.traceparent !== undefined || headers.tracestate !== undefined || headers.baggage !== undefined;

let mimeTypes: Promise<typeof import("mime").default> | undefined;
let otelApi: Promise<OtelApi> | undefined;
let otelPropagation: Promise<OtelApi> | undefined;

const loadOtelApi = () => (otelApi ??= import("@opentelemetry/api"));

function setupPropagation(): Promise<OtelApi> {
  return (otelPropagation ??= Promise.all([
    loadOtelApi(),
    import("@opentelemetry/context-async-hooks"),
    import("@opentelemetry/core"),
  ]).then(([api, { AsyncLocalStorageContextManager }, { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator }]) => {
    const manager = new AsyncLocalStorageContextManager().enable();
    if (!api.context.setGlobalContextManager(manager)) manager.disable();
    api.propagation.setGlobalPropagator(new CompositePropagator({ propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()] }));
    return api;
  }));
}

/** An app's module: the MCP handler it exports by default, and the directory of its page. */
export interface App {
  /** The app: an `App` of `holon-sh`, or any other MCP handler with a `fetch`. */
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

/**
 * Runs an app at the paths Holon gives it: the MCP endpoint at `/mcp` and `/mcp/<app>`, and the page's files everywhere
 * else. Listens on the `PORT` and `HOST` of the environment, or else on 127.0.0.1:3000, until SIGTERM. It then takes no
 * more requests, ends the streams that clients reopen, answers calls that wait for a task that the task goes on, and exits
 * once the other calls in flight have been answered, or cuts them after 50 seconds.
 *
 * Without Holon in front, nobody signs in: every caller is anonymous. With `OTEL_EXPORTER_OTLP_ENDPOINT` set, it exports
 * its traces there.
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
    if (stopping.signal.aborted) {
      req.resume();
      res.writeHead(503, { connection: "close" }).end();
      return;
    }
    if (!isStream(req)) calls.add(res);
    res.once("close", () => {
      calls.delete(res);
      if (!server.listening) server.closeIdleConnections();
    });
    answer(req, res);
  });
  await once(server.listen(Number(PORT), HOST), "listening");
  const leavePlatform = platform ? enterPlatformServe() : undefined;
  const stop = async () => {
    const closing = new Promise(resolve => server.close(resolve));
    stopping.abort();
    const cut = sleep(DRAIN_MS, undefined, { ref: false });
    for (const res of calls) await Promise.race([new Promise(resolve => res.once("close", resolve)), cut]);
    const interrupted = calls.size > 0;
    const deadline = sleep(1000, undefined, { ref: false });
    void deadline.then(() => server.closeAllConnections());
    await Promise.race([app.default.close?.().catch((error: unknown) => console.error(error)), deadline]);
    if (interrupted) await sleep(3000); // their functions clean up
    await closing;
    await shutdownTelemetry?.();
    await Promise.all([process.stdout, process.stderr].map(out => new Promise(resolve => out.write("", resolve))));
    process.exit();
  };
  process.once("SIGTERM", stop);
  server.once("close", () => {
    leavePlatform?.();
    process.off("SIGTERM", stop);
  });
  const { port } = server.address() as AddressInfo;
  const origin = `http://${HOST.includes(":") ? `[${HOST}]` : HOST}:${port}`;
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

function closeUnread(req: IncomingMessage, res: ServerResponse) {
  if (!req.complete && (req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"] ?? 0) > 0)) {
    res.setHeader("connection", "close");
    req.resume();
  }
}

// The requests whose answer is a stream that ends only when one side leaves, which its client then opens again.
const isStream = ({ method, headers }: IncomingMessage) =>
  method === "GET" ? /\btext\/event-stream\b/.test(headers.accept ?? "") : ["subscriptions/listen", "events/stream"].includes(String(headers["mcp-method"]));

const markdownHeaders = { "content-type": "text/markdown; charset=utf-8", "x-content-type-options": "nosniff", vary: "Accept" };

async function respond(handler: App["default"], platform: boolean, stopping: AbortSignal | undefined, directory: URL | undefined, req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  if (/^\/mcp(\/(?:[^/%]|%(?!2[fF])[0-9a-fA-F]{2})+)?$/.test(url.pathname)) {
    const admitted = platform ? admit(req) : { token: "", authenticated: false };
    if (!admitted) {
      closeUnread(req, res);
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" }).end("Malformed Holon context\n");
      return;
    }
    const { authInfo, ...identity } = admitted;
    const gone = new AbortController();
    const abandoned = new AbortController();
    const signal = stopping && isStream(req) ? AbortSignal.any([gone.signal, stopping]) : gone.signal;
    const request: Answering = { ...identity, ended: false, signal: gone.signal, abandoned: abandoned.signal };
    const api = stopping
      ? (otelPropagation || hasGlobalOtel() || hasTraceHeaders(req.headers) ? await setupPropagation() : undefined)
      : (hasGlobalOtel() ? await loadOtelApi() : undefined);
    const active = api?.propagation.extract(api.context.active(), req.headers);
    const within = <T>(run: () => T) => holder.run(request, () => (api ? api.context.with(active!, run) : run()));
    res.once("close", () => {
      if (!res.writableEnded) {
        request.ended = true;
        within(() => { gone.abort(); abandoned.abort(); });
      }
    });
    const headers = new Headers();
    for (const [name, values = []] of Object.entries(req.headersDistinct))
      if (!name.startsWith("x-holon-") && name !== "txn-token" && name !== "authorization") for (const value of values) headers.append(name, value);
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : Readable.toWeb(req) as ReadableStream<Uint8Array>;
    try {
      const response = await within(() =>
        handler.fetch(new Request(url, { method: req.method, headers, body, duplex: "half", signal }), { authInfo }),
      );
      res.setHeaders(response.headers);
      closeUnread(req, res);
      res.writeHead(response.status === 499 ? 500 : response.status); // the MCP SDK answers 499 to a call that stopping cut, as if its caller had left
      if (!response.body) {
        res.end();
        return;
      }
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
      await pipeline(stream, res).catch(() => {});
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
  if (!root || !found || !file) return void (await missing(root, url.pathname, req, res));
  try {
    const type = (await (mimeTypes ??= import("mime").then(module => module.default))).getType(found.name) ?? "application/octet-stream";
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
      await new Promise<void>((sent) => {
        closed = sent;
        res.write(part, () => sent());
      });
    }
  } finally {
    await file.close();
  }
}

function prefersMarkdown(accept = ""): boolean {
  const ranges = new Map<string, number>();
  for (const range of accept.toLowerCase().split(",")) {
    const [type = "", ...parameters] = range.split(";").map(part => part.trim());
    const q = parameters.find(parameter => parameter.startsWith("q="))?.slice(2) ?? "1";
    if (!ranges.has(type) && /^(0(\.\d{0,3})?|1(\.0{0,3})?)$/.test(q)) ranges.set(type, Number(q));
  }
  const wildcard = ranges.get("text/*") ?? ranges.get("*/*") ?? 0;
  const markdown = ranges.get("text/markdown") ?? wildcard;
  const html = ranges.get("text/html") ?? wildcard;
  return markdown > 0 && (markdown > html || (markdown === html && ranges.has("text/markdown")));
}

const tokenForm = /^[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/;
const isString = (value: unknown): value is string => typeof value === "string";
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function admit(req: IncomingMessage): { token: string; authenticated: boolean; authInfo?: AuthInfo; expiresAt?: number } | undefined {
  const tokens = req.headersDistinct["txn-token"] ?? [];
  const callers = req.headersDistinct["x-holon-caller"] ?? [];
  if (tokens.length > 1 || callers.length > 1) return undefined;
  const [session, app, extra] = callers[0]?.split("/") ?? [];
  const caller = extra === undefined && session && app ? callerOf(app, session) : undefined;
  if (callers.length && !caller) return undefined;
  const [token = ""] = tokens;
  const read = tokens.length ? readToken(token) : {};
  if (!read) return undefined;
  const { person, expiresAt } = read;
  const client = person ?? (caller && { clientId: `${caller.session}/${caller.app}`, scopes: [], extra: {} });
  const authInfo = client && { token: "", ...client, extra: { ...client.extra, ...(caller && { caller }) } };
  return { token, authenticated: person !== undefined, authInfo, expiresAt };
}

// The mesh has verified the token. Its `sub` names a workload when nobody is signed in, so only `sub_id` tells who is.
function readToken(token: string): { person?: Omit<AuthInfo, "token">; expiresAt?: number } | undefined {
  const payload = tokenForm.exec(token)?.[1];
  let body: unknown;
  try {
    body = payload && payload.length % 4 !== 1 && JSON.parse(utf8.decode(Buffer.from(payload, "base64url")));
  } catch {
    return undefined;
  }
  if (!isRecord(body)) return undefined;
  const { exp, sub_id: id, client_id, scope, act, tctx } = body;
  const expiresAt = typeof exp === "number" && Number.isFinite(exp) ? exp : undefined;
  if (id == null) return { expiresAt };
  const claims = isRecord(tctx) ? tctx.claims : undefined;
  if (!isRecord(id) || !isString(id.iss) || !id.iss || !isString(id.sub) || !id.sub
    || client_id != null && !isString(client_id) || scope != null && !isString(scope)
    || claims != null && !isRecord(claims) || act != null && !isRecord(act)) return undefined;
  const extra = { iss: id.iss, sub: id.sub, ...(claims && { claims }), ...(act && { act }) };
  return { person: { clientId: client_id ?? "", scopes: (scope ?? "").split(" ").filter(Boolean), extra }, expiresAt };
}

/**
 * Registers what an app needs to continue the traces it is called in, unless the app registered its own: an
 * AsyncLocalStorage context manager and the W3C trace context and baggage propagators always, and a tracer provider
 * exporting over OTLP when OTEL_EXPORTER_OTLP_ENDPOINT is set and OTEL_SDK_DISABLED is not "true". Without a provider,
 * context still flows from each request to the calls it makes, and nothing is exported.
 */
async function setupTelemetry(): Promise<(() => Promise<void>) | undefined> {
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT || process.env.OTEL_SDK_DISABLED?.trim().toLowerCase() === "true") return;
  const [api, { BatchSpanProcessor, TracerProvider }, { OTLPTraceExporter }, { defaultResource, detectResources, envDetector }] = await Promise.all([
    setupPropagation(),
    import("@opentelemetry/sdk-trace"),
    import("@opentelemetry/exporter-trace-otlp-proto"),
    import("@opentelemetry/resources"),
  ]);
  // OTEL_SERVICE_NAME and OTEL_RESOURCE_ATTRIBUTES, which Holon sets in an app's pod, name the app and its session.
  const resource = defaultResource().merge(detectResources({ detectors: [envDetector] }));
  const provider = new TracerProvider({ resource, spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter() })] });
  if (api.trace.setGlobalTracerProvider(provider)) return () => provider.shutdown().catch((error: unknown) => console.error(error));
  await provider.shutdown();
}

type Root = { url: URL; real: string };

function inside(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return !isAbsolute(path) && path.split(sep)[0] !== "..";
}

async function webRoot(directory: URL): Promise<Root | undefined> {
  let base: string;
  try {
    base = await realpath(fileURLToPath(directory));
  } catch {
    return undefined;
  }
  const web = new URL("web/", directory);
  try {
    const target = await realpath(fileURLToPath(web));
    if (inside(base, target) && (await stat(target)).isDirectory()) return { url: web, real: target };
  } catch {}
  return { url: directory, real: base };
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
  closeUnread(req, res);
  if (!prefersMarkdown(req.headers.accept)) return void res.writeHead(404, { vary: "Accept" }).end();
  const home = root && (await locate(root, "/index.md"));
  const readable = home?.index === false && (await open(home.name).then(file => file.close().then(() => true), () => false));
  const up = "../".repeat(pathname.split("/").length - 2) || "./";
  const next = readable ? `\n\nThe home page is at [${up}index.md](${up}index.md).` : "";
  res.writeHead(404, markdownHeaders).end(`# Not found\n\nThere is no page at this address.${next}\n`);
}
