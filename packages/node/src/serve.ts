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
    if (stopping.signal.aborted) {
      req.resume();
      res.writeHead(503, { connection: "close" }).end();
      return;
    }
    if (!isStream(req)) calls.add(res);
    res.on("close", () => {
      calls.delete(res);
      if (!server.listening) server.closeIdleConnections();
    });
    answer(req, res);
  });
  server.listen(Number(PORT), HOST);
  await once(server, "listening");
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
    await shutdownTelemetry();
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
        await Promise.race([once(req, "end", opts), once(req, "close", opts), once(res, "close", opts), sleep(50, undefined, { ref: false, ...opts })]).catch(() => {});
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

async function respond(handler: App["default"], platform: boolean, stopping: AbortSignal | undefined, directory: URL | undefined, req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  if (/^\/mcp(\/(?:[^/%]|%(?!2[fF])[0-9a-fA-F]{2})+)?$/.test(url.pathname)) {
    const admitted = platform ? admit(req) : { token: "", authenticated: false };
    if (!admitted) return reply(req, res, 400, { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" }, "Malformed Holon context\n");
    const { token, authenticated, authInfo, expiresAt } = admitted;
    const gone = new AbortController();
    const abandoned = new AbortController();
    const signal = stopping && isStream(req) ? AbortSignal.any([gone.signal, stopping]) : gone.signal;
    const request: Answering = { token, authenticated, ended: false, expiresAt, signal: gone.signal, abandoned };
    const active = propagation.extract(context.active(), req.headers);
    const within = <T>(run: () => T) => holder.run(request, () => context.with(active, run));
    res.on("close", () => {
      if (!res.writableEnded) {
        request.ended = true;
        within(() => { gone.abort(); abandoned.abort(); });
      }
    });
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
        const reentered = new ReadableStream<Uint8Array>({
          async pull(controller) {
            const { done, value } = await within(() => reader.read());
            if (done) controller.close();
            else controller.enqueue(value);
          },
          cancel: reason => reader.cancel(reason),
        });
        await pipeline(Readable.fromWeb(reentered), res, { end: !finish }).catch(() => {});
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
  if (!root || (req.method !== "GET" && req.method !== "HEAD")) return void (await missing(root, url.pathname, req, res));
  const found = await locate(root, url.pathname);
  // A pipelined request has no socket until its turn, and is never told if the client leaves before then.
  if (found && !res.socket) await once(res, "socket");
  const file = found && (await open(found.name).catch(() => undefined));
  if (!found || !file) return void (await missing(root, url.pathname, req, res));
  try {
    const type = mime.getType(found.name) ?? "application/octet-stream";
    const contentType = type.startsWith("text/") ? `${type}; charset=utf-8` : type;
    const headers: Record<string, string> = { "content-type": contentType, "x-content-type-options": "nosniff", "accept-ranges": "bytes" };
    if (type === "text/html") {
      const twin = found.index ? `${url.pathname.replace(/\/?$/, "/")}index.md` : `${url.pathname}.md`;
      const own = await page(root, twin);
      const authored = own?.index === false ? own.contents : undefined;
      if (authored) {
        const reference = `./${twin.slice(url.pathname.lastIndexOf("/") + 1)}`;
        Object.assign(headers, { vary: "Accept", link: `<${reference}>; rel="alternate"; type="text/markdown"` });
        if (prefersMarkdown(req.headers.accept)) {
          return void res
            .writeHead(200, { "content-type": markdownType, "x-content-type-options": "nosniff", vary: "Accept" })
            .end(authored);
        }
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

const markdownType = "text/markdown; charset=utf-8";

function prefersMarkdown(accept = ""): boolean {
  const ranges = new Map<string, number>();
  for (const range of accept.toLowerCase().split(",")) {
    const [type = "", ...parameters] = range.split(";").map(part => part.trim());
    const q = parameters.find(parameter => parameter.startsWith("q="))?.slice("q=".length) ?? "1";
    if (!ranges.has(type) && /^(0(\.\d{0,3})?|1(\.0{0,3})?)$/.test(q)) ranges.set(type, Number(q));
  }
  const wildcard = ranges.get("text/*") ?? ranges.get("*/*") ?? 0;
  const named = ranges.get("text/markdown");
  const markdown = named ?? wildcard;
  const html = ranges.get("text/html") ?? wildcard;
  return markdown > 0 && (markdown > html || (markdown === html && named !== undefined));
}

const contextForm = /^[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function callerOf(header: string): Caller | undefined {
  const slash = header.indexOf("/");
  if (slash < 1 || header.indexOf("/", slash + 1) !== -1) return undefined;
  const session = header.slice(0, slash);
  const app = header.slice(slash + 1);
  try {
    return { app, session, identifier: callerIdentifier(app, session) };
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

function admit(req: IncomingMessage): { token: string; authenticated: boolean; authInfo?: AuthInfo; expiresAt?: number } | undefined {
  const contexts = req.headersDistinct["x-holon-context"] ?? [];
  const callers = req.headersDistinct["x-holon-caller"] ?? [];
  if (contexts.length > 1 || callers.length > 1) return undefined;
  const token = contexts[0] ?? "";
  const parsed = contexts.length ? contextOf(token) : { principal: null, expiresAt: undefined };
  const caller = callers.length ? callerOf(callers[0]!) : undefined;
  if (parsed === undefined || (callers.length && !caller)) return undefined;
  const { principal, expiresAt } = parsed;
  if (!principal && !caller) return { token, authenticated: false, expiresAt };
  return {
    token,
    authenticated: principal !== null,
    expiresAt,
    authInfo: {
      token: "",
      clientId: principal ? (principal.client_id ?? "") : `${caller!.session}/${caller!.app}`,
      scopes: (principal?.scope ?? "").split(" ").filter(Boolean),
      extra: {
        ...(caller && { caller }),
        ...(principal && {
          iss: principal.iss, sub: principal.sub,
          ...(principal.claims && { claims: principal.claims }), ...(principal.act && { act: principal.act }),
        }),
      },
    },
  };
}

function contextOf(token: string) {
  const payload = contextForm.exec(token)?.[1];
  let claims: unknown;
  try {
    claims = payload && payload.length % 4 !== 1 && JSON.parse(utf8.decode(Buffer.from(payload, "base64url")));
  } catch {
    return undefined;
  }
  if (!isObject(claims)) return undefined;
  const expiresAt = typeof claims.exp === "number" && Number.isFinite(claims.exp) ? claims.exp : undefined;
  const principal = claims.principal ?? null;
  if (principal === null) return { principal: null, expiresAt };
  if (!isObject(principal) || !isString(principal.iss) || !principal.iss || !isString(principal.sub) || !principal.sub) return undefined;
  const { iss, sub, client_id, scope, claims: userClaims, act } = principal;
  if (client_id != null && !isString(client_id) || scope != null && !isString(scope)
    || userClaims != null && !isObject(userClaims) || act != null && !isObject(act)) return undefined;
  return { principal: { iss, sub, client_id, scope, claims: userClaims, act }, expiresAt };
}

/**
 * Registers what an app needs to continue the traces it is called in, unless the app registered its own: an
 * AsyncLocalStorage context manager and the W3C trace context and baggage propagators always, and a tracer provider
 * exporting over OTLP when OTEL_EXPORTER_OTLP_ENDPOINT is set and OTEL_SDK_DISABLED is not "true". Without a provider,
 * context still flows from each request to the calls it makes, and nothing is exported.
 */
async function setupTelemetry(): Promise<() => Promise<void>> {
  const manager = new AsyncLocalStorageContextManager().enable();
  if (!context.setGlobalContextManager(manager)) manager.disable();
  propagation.setGlobalPropagator(new CompositePropagator({ propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()] }));
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT || process.env.OTEL_SDK_DISABLED?.trim().toLowerCase() === "true") return async () => {};
  // The SDK loads only when it will export, so an app without an endpoint never pays for it.
  const [{ BatchSpanProcessor, TracerProvider }, { OTLPTraceExporter }, { defaultResource, detectResources, envDetector }] = await Promise.all([
    import("@opentelemetry/sdk-trace"),
    import("@opentelemetry/exporter-trace-otlp-proto"),
    import("@opentelemetry/resources"),
  ]);
  // OTEL_SERVICE_NAME and OTEL_RESOURCE_ATTRIBUTES, which Holon sets in an app's pod, name the app and its session.
  const resource = defaultResource().merge(detectResources({ detectors: [envDetector] }));
  const provider = new TracerProvider({ resource, spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter() })] });
  if (!trace.setGlobalTracerProvider(provider)) {
    await provider.shutdown();
    return async () => {};
  }
  return () => provider.shutdown().catch((error: unknown) => console.error(error));
}

function inside(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return !isAbsolute(path) && path.split(sep)[0] !== "..";
}

async function webRoot(directory: URL): Promise<URL> {
  const web = new URL("web/", directory);
  try {
    const base = await realpath(fileURLToPath(directory));
    const target = await realpath(fileURLToPath(web));
    if (inside(base, target) && (await stat(target)).isDirectory()) return web;
  } catch {}
  return directory;
}

async function page(directory: URL, pathname: string): Promise<{ name: string; contents: Buffer; index: boolean } | undefined> {
  const found = await locate(directory, pathname);
  return found && readFile(found.name).then(contents => ({ ...found, contents }), () => undefined);
}

async function locate(directory: URL, pathname: string): Promise<{ name: string; index: boolean } | undefined> {
  if (/\/(\.|%2e)/i.test(pathname)) return;
  try {
    const root = await realpath(fileURLToPath(directory));
    let name = await realpath(fileURLToPath(new URL(`.${pathname}`, directory)));
    let info = await stat(name);
    const index = info.isDirectory();
    if (index) {
      name = await realpath(join(name, "index.html"));
      info = await stat(name);
    }
    if (!inside(root, name) || !info.isFile()) return;
    return { name, index };
  } catch {
    return undefined;
  }
}

async function missing(directory: URL | undefined, pathname: string, req: IncomingMessage, res: ServerResponse) {
  if (!prefersMarkdown(req.headers.accept)) return reply(req, res, 404, { vary: "Accept" });
  const home = directory && (await page(directory, "/index.md"));
  const up = "../".repeat(pathname.split("/").length - 2) || "./";
  const next = home ? `\n\nThe home page is at [${up}index.md](${up}index.md).` : "";
  return reply(req, res, 404, { "content-type": markdownType, "x-content-type-options": "nosniff", vary: "Accept" }, `# Not found\n\nThere is no page at this address.${next}\n`);
}
