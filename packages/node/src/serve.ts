import { once } from "node:events";
import { readFile, realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AuthInfo } from "@modelcontextprotocol/client";
import mime from "mime";
import { holder, type Answering } from "./holder.js";
import { markdown, markdownType, prefersMarkdown } from "./markdown.js";
import { media, player, withPreview } from "./preview.js";
import { setupTelemetry } from "./telemetry.node.js";
import { appName, context, finish, incoming, isTraced, messageOf, ResponseWatcher, startServer, trace, type Message } from "./telemetry.js";

/** An app's module: the MCP handler it exports by default, and the directory of its page. */
export interface App {
  default: { fetch(request: Request, options?: { authInfo?: AuthInfo }): Promise<Response>; close?(): Promise<void> };
  /** The directory of the page's files, as a file URL. */
  frontend?: URL;
}

/**
 * Imports an app's module from its path, relative to the working directory, and checks that serve can run it: it
 * default-exports an MCP handler, such as createMcpHandler's, and its frontend, if it exports one, is a file URL. holon
 * reads an app's types through it too.
 */
export async function load(entry: string): Promise<App> {
  const app: Partial<App> = await import(pathToFileURL(resolve(entry)).href);
  if (typeof app.default?.fetch !== "function") throw new Error(`${entry} must default-export an MCP handler, such as createMcpHandler's`);
  if (app.frontend !== undefined && !(app.frontend instanceof URL && app.frontend.protocol === "file:")) throw new Error(`${entry} must export frontend as a file URL`);
  // An app defined with defineApp carries its page's directory itself.
  const own = (app.default as { frontend?: unknown }).frontend;
  return { default: app.default, frontend: app.frontend ?? (own instanceof URL && own.protocol === "file:" ? own : undefined) };
}

/**
 * Runs an app at the paths Holon gives it: the MCP endpoint at `/mcp` and `/mcp/<app>`, and the page's files everywhere
 * else. Listens on `PORT` and `HOST`, or else on 127.0.0.1:3000, until SIGTERM.
 *
 * ```ts
 * await serve(await load("server.ts"));
 * ```
 *
 * Inside Holon, where `HOLON_PLATFORM` is `1`, a tool reads its caller from `ctx.http.authInfo`, and the dependencies it
 * calls through `<NAME>_MCP_URL` act for the same caller. Elsewhere every request is anonymous. Without Holon in front,
 * the handler answers clients of the 2025 MCP versions itself, so create it without `legacy: "reject"`.
 */
export async function serve({ default: handler, frontend }: App): Promise<Server> {
  const { PORT = "3000", HOST = "127.0.0.1", HOLON_PLATFORM } = process.env;
  // After the app's module has loaded, so an OpenTelemetry SDK it registered itself stays.
  const telemetry = await setupTelemetry();
  // A directory's URL ends in `/`. Without it, a name would resolve beside the directory instead of in it.
  const directory = frontend && new URL(frontend.href.replace(/\/?$/, "/"));
  const answering = new Map<ServerResponse, Answering>();
  const server = createServer({ maxHeaderSize: 65536 }, (req, res) => {
    res.on("close", () => server.listening || server.closeIdleConnections());
    respond(handler, HOLON_PLATFORM === "1", directory, req, res, answering).catch((error: unknown) => {
      console.error(error);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  server.listen(Number(PORT), HOST);
  await once(server, "listening");
  const stop = async () => {
    const closing = new Promise(resolve => server.close(resolve));
    const deadline = sleep(1000, undefined, { ref: false });
    void deadline.then(() => server.closeAllConnections());
    const closed = Array.from(answering, ([res, { end }]) => end && (end(), new Promise(resolve => res.once("close", resolve))));
    await Promise.race([Promise.all(closed), deadline]);
    await handler.close?.().catch((error: unknown) => console.error(error));
    await closing;
    await telemetry.shutdown();
    await Promise.all([process.stdout, process.stderr].map(out => new Promise(resolve => out.write("", resolve))));
    process.exit();
  };
  process.once("SIGTERM", stop);
  server.once("close", () => process.off("SIGTERM", stop));
  const { port } = server.address() as AddressInfo;
  const origin = `http://${HOST.includes(":") ? `[${HOST}]` : HOST}:${port}`;
  console.log(`Serving ${origin}/ with the MCP endpoint at ${origin}/mcp`);
  return server;
}

/**
 * Answers a Node server's requests with an app, as `serve` does: the MCP endpoint at `/mcp` and `/mcp/<app>`, and the
 * page's files everywhere else. With `platform`, the caller is read from the headers Holon sets, so only Holon may be
 * in front.
 */
export function handle(app: App, options: { platform?: boolean } = {}): (req: IncomingMessage, res: ServerResponse) => void {
  const directory = app.frontend && new URL(app.frontend.href.replace(/\/?$/, "/"));
  const answering = new Map<ServerResponse, Answering>();
  return (req, res) => void respond(app.default, options.platform === true, directory, req, res, answering).catch((error: unknown) => {
    console.error(error);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
}

async function respond(handler: App["default"], platform: boolean, directory: URL | undefined, req: IncomingMessage, res: ServerResponse, answering: Map<ServerResponse, Answering>) {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  // A name is one segment: no slash, encoded or not, and only valid percent-escapes.
  if (/^\/mcp(\/(?:[^/%]|%(?!2[fF])[0-9a-fA-F]{2})+)?$/.test(url.pathname)) {
    const admitted = platform ? admit(req) : { token: "" };
    // A context the waypoint could not have sent is a malformed request (RFC 9110 §15.5.1).
    if (!admitted) {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" }).end("Malformed Holon context\n");
      return;
    }
    const { token, authInfo } = admitted;
    const request: Answering = { token, ended: false };
    const gone = new AbortController();
    answering.set(res, request);
    res.on("close", () => {
      request.ended = true;
      gone.abort();
      answering.delete(res);
    });
    const headers = new Headers();
    for (const [name, values = []] of Object.entries(req.headersDistinct))
      if (!name.startsWith("x-holon-") && name !== "authorization") for (const value of values) headers.append(name, value);
    // serve reads the message for its trace context; the handler still gets the bytes, and applies its own body limit.
    const { body, message } = req.method === "GET" || req.method === "HEAD" ? {} : await readMessage(req);
    const span = message && isTraced(message) ? startServer(message, incoming(req.headers, message.meta), appName()) : undefined;
    const active = span ? trace.setSpan(context.active(), span) : context.active();
    const within = <T>(run: () => T) => holder.run(request, () => context.with(active, run));
    let response: Response;
    try {
      response = await within(() =>
        handler.fetch(new Request(url, { method: req.method, headers, body, duplex: "half", signal: gone.signal }), { authInfo }),
      );
    } catch (error) {
      if (span) finish(span, undefined, "transport");
      throw error;
    }
    res.setHeaders(response.headers).writeHead(response.status);
    const watcher = span && new ResponseWatcher(response.headers.get("content-type"), message?.id);
    // The JSON-RPC response decides the span's outcome; without one, a failed stream or HTTP status does.
    const end = (failed?: string) => {
      if (!span) return;
      const result = watcher?.result();
      finish(span, result, result === undefined ? (failed ?? (response.ok ? undefined : `http_${String(response.status)[0]}xx`)) : undefined);
    };
    if (!response.body) return void (res.end(), end());
    const reader = response.body.getReader();
    const reentered = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await within(() => reader.read());
        if (done) controller.close();
        else watcher?.push(value), controller.enqueue(value);
      },
      cancel: reason => reader.cancel(reason),
    });
    // When the client leaves, pipeline cancels the body, so a stream between events ends then and not at its next
    // write. Either side failing ends the response, and the span records it unless the result had already gone out.
    end(await pipeline(Readable.fromWeb(reentered), res).then(() => undefined, () => "transport"));
    return;
  }
  if (!directory || (req.method !== "GET" && req.method !== "HEAD")) return void (await missing(directory, url.pathname, req, res));
  const file = await page(directory, url.pathname);
  if (!file) {
    if (url.pathname === "/og-player.html" && (await previewed(directory))?.video)
      return void res.writeHead(200, { "content-type": "text/html; charset=utf-8", "x-content-type-options": "nosniff" }).end(player);
    const source = url.pathname.endsWith(".md") && (await twinned(directory, url.pathname));
    if (!source) return void (await missing(directory, url.pathname, req, res));
    return void res.writeHead(200, { "content-type": markdownType, "x-content-type-options": "nosniff" }).end(markdown(source.contents.toString()));
  }
  // Like Holon, take the type from the MIME database, and call text UTF-8, which a built page is.
  const type = mime.getType(file.name) ?? "application/octet-stream";
  const contentType = type.startsWith("text/") ? `${type}; charset=utf-8` : type;
  const headers: Record<string, string> = { "content-type": contentType, "x-content-type-options": "nosniff", "accept-ranges": "bytes" };
  let { contents } = file;
  if (type === "text/html") {
    const twin = file.index ? `${url.pathname.replace(/\/?$/, "/")}index.md` : `${url.pathname}.md`;
    const reference = `./${twin.slice(url.pathname.lastIndexOf("/") + 1)}`;
    Object.assign(headers, { vary: "Accept", link: `<${reference}>; rel="alternate"; type="text/markdown"` });
    if (prefersMarkdown(req.headers.accept)) {
      const own = await page(directory, twin);
      const authored = own?.index === false ? own.contents : undefined;
      return void res
        .writeHead(200, { "content-type": markdownType, "x-content-type-options": "nosniff", vary: "Accept" })
        .end(authored ?? markdown(contents.toString()));
    }
    const preview = await previewed(directory);
    if (preview) contents = Buffer.from(withPreview(contents.toString(), base(req), url.pathname, preview));
  }
  const size = contents.length;
  // One range of bytes, which a media player asks for before it plays a video (RFC 9110 §14.2). Any other Range, or one
  // under If-Range, whose validator no file here has, gets the whole file instead (§13.1.5, §14.2).
  const asked = req.headers["if-range"] === undefined && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  if (asked && (asked[1] || asked[2])) {
    const [first, last] = asked[1] ? [Number(asked[1]), asked[2] ? Math.min(Number(asked[2]), size - 1) : size - 1] : [size - Number(asked[2]), size - 1];
    if (first >= size || last < 0) return void res.writeHead(416, { ...headers, "content-range": `bytes */${size}` }).end();
    if (first <= last) {
      const part = contents.subarray(Math.max(first, 0), last + 1);
      res.writeHead(206, { ...headers, "content-range": `bytes ${Math.max(first, 0)}-${last}/${size}`, "content-length": part.length });
      return void res.end(part);
    }
  }
  res.writeHead(200, { ...headers, "content-length": size }).end(contents);
}

// createMcpHandler's default limit on a request body. A bigger body gets no span; the handler refuses it or, with a higher
// limit, serves it.
const MAX_PARSED = 4 * 1024 * 1024;

/** Read a request's body and the JSON-RPC message in it, when it is JSON within the limit; the body goes on as it came. */
async function readMessage(req: IncomingMessage): Promise<{ body?: Buffer | ReadableStream<Uint8Array>; message?: Message }> {
  const chunks: Buffer[] = [];
  let size = 0;
  const iterator = req[Symbol.asyncIterator]();
  for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
    const chunk = next.value as Buffer;
    chunks.push(chunk);
    size += chunk.length;
    if (size > MAX_PARSED) {
      async function* rest() {
        yield* chunks;
        for (let more = await iterator.next(); !more.done; more = await iterator.next()) yield more.value as Buffer;
      }
      return { body: Readable.toWeb(Readable.from(rest())) as ReadableStream<Uint8Array> };
    }
  }
  const bytes = Buffer.concat(chunks);
  try {
    return { body: bytes, message: messageOf(JSON.parse(utf8.decode(bytes))) };
  } catch {
    return { body: bytes };
  }
}

const contextForm = /^[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/;
const callerForm = /^([^/]+)\/([^/]+)$/;

type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const text = (value: unknown) => (isString(value) ? value : "");
const principalTypes = { iss: isString, sub: isString, client_id: isString, scope: isString, claims: isObject, act: isObject };
// A byte order mark stays in the text, where JSON.parse refuses it.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function admit(req: IncomingMessage): { token: string; authInfo?: AuthInfo } | undefined {
  const contexts = req.headersDistinct["x-holon-context"] ?? [];
  const callers = req.headersDistinct["x-holon-caller"] ?? [];
  if (contexts.length > 1 || callers.length > 1) return undefined;
  const token = contexts[0] ?? "";
  const principal = contexts.length ? principalOf(token) : null;
  const found = callers.length ? callerForm.exec(callers[0]!) : null;
  if (principal === undefined || (callers.length && !found)) return undefined;
  const caller = found ? { app: found[2]!, session: found[1]! } : undefined;
  if (!principal && !caller) return { token };
  return {
    token,
    authInfo: {
      token,
      clientId: text(principal?.client_id),
      scopes: text(principal?.scope).split(" ").filter(Boolean),
      extra: {
        ...(caller && { caller }),
        ...(principal && {
          iss: text(principal.iss), sub: text(principal.sub),
          ...(principal.claims != null && { claims: principal.claims }), ...(principal.act != null && { act: principal.act }),
        }),
      },
    },
  };
}

function principalOf(token: string): Fields | null | undefined {
  const payload = contextForm.exec(token)?.[1];
  let claims: unknown;
  try {
    // Base64url without padding never leaves one character over, and the payload is UTF-8.
    claims = payload && payload.length % 4 !== 1 && JSON.parse(utf8.decode(Buffer.from(payload, "base64url")));
  } catch {
    return undefined;
  }
  if (!isObject(claims)) return undefined;
  const principal = claims.principal ?? null;
  if (principal === null) return null;
  const typed = isObject(principal) && Object.entries(principalTypes).every(([name, is]) => principal[name] == null || is(principal[name]));
  return typed ? principal : undefined;
}

async function page(directory: URL, pathname: string): Promise<{ name: string; contents: Buffer; index: boolean } | undefined> {
  const found = await locate(directory, pathname);
  return found && readFile(found.name).then(contents => ({ ...found, contents }), () => undefined);
}

async function locate(directory: URL, pathname: string): Promise<{ name: string; index: boolean } | undefined> {
  if (/\/(\.|%2e)/i.test(pathname)) return;
  try {
    const root = await realpath(fileURLToPath(directory));
    // The URL parser has resolved every `..`, and a file URL may not encode `/`, so no name leads out of the directory.
    let name = await realpath(fileURLToPath(new URL(`.${pathname}`, directory)));
    const index = (await stat(name)).isDirectory();
    if (index) name = await realpath(join(name, "index.html"));
    const path = relative(root, name);
    if (isAbsolute(path) || path.split(sep)[0] === ".." || !(await stat(name)).isFile()) return;
    return { name, index };
  } catch {
    return undefined;
  }
}

async function previewed(directory: URL) {
  const [png, video] = await Promise.all([locate(directory, "/og.png"), locate(directory, "/og.mp4")]);
  return png && media(png.name, video !== undefined).catch(() => undefined);
}

function base(req: IncomingMessage) {
  const forwarded = (name: string) => req.headersDistinct[name]?.[0]?.split(",")[0]!.trim();
  return `${forwarded("x-forwarded-proto") ?? "http"}://${forwarded("x-forwarded-host") ?? req.headers.host}${forwarded("x-forwarded-prefix")?.replace(/\/+$/, "") ?? ""}`;
}

async function twinned(directory: URL, pathname: string) {
  const base = pathname.slice(0, -".md".length);
  const index = base.endsWith("/index");
  const source = await page(directory, index ? base.slice(0, -"index".length) : base);
  return source && source.index === index && mime.getType(source.name) === "text/html" ? source : undefined;
}

// A 404 explains itself to a request that prefers Markdown (RFC 9110 §15.5.5).
async function missing(directory: URL | undefined, pathname: string, req: IncomingMessage, res: ServerResponse) {
  if (!prefersMarkdown(req.headers.accept)) return void res.writeHead(404, { vary: "Accept" }).end();
  const home = directory && (await page(directory, "/"));
  const up = "../".repeat(pathname.split("/").length - 2) || "./";
  const next = home ? `\n\nThe home page is at [${up}index.md](${up}index.md).` : "";
  res.writeHead(404, { "content-type": markdownType, "x-content-type-options": "nosniff", vary: "Accept" }).end(`# Not found\n\nThere is no page at this address.${next}\n`);
}
