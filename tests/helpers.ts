import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { json } from "node:stream/consumers";
import type { TestContext } from "node:test";
import { Client, StreamableHTTPClientTransport, type ClientOptions } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { serve as servePages, type App } from "holon-sh/serve";
import { testApp } from "holon-sh/testing";

export { buffer as readBody } from "node:stream/consumers";

const repository = dirname(import.meta.dirname);

export function environment(t: TestContext, variables: Record<string, string>) {
  const saved = process.env;
  process.env = { ...saved, ...variables };
  t.after(() => { process.env = saved; });
}

/** A test's client of an app, closed when the test ends. */
export async function openApp(t: TestContext, ...served: Parameters<typeof testApp>) {
  const client = await testApp(...served);
  t.after(() => client.close());
  return client;
}

export function withHeaders(extra: Record<string, string>): typeof fetch {
  return (input, init) => fetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...extra } });
}

export async function connectClient(t: TestContext, endpoint: string, { headers, ...options }: ClientOptions & { headers?: Record<string, string> } = {}): Promise<Client> {
  const client = new Client({ name: "test", version: "1.0.0" }, { versionNegotiation: { mode: "auto" }, ...options });
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint), headers ? { fetch: withHeaders(headers) } : undefined));
  t.after(() => client.close());
  return client;
}

export async function spawnServe(t: TestContext, entry: string, env: Record<string, string> = {}, args: string[] = []) {
  const { bin } = JSON.parse(readFileSync(join(repository, "packages/node/package.json"), "utf8"));
  const child = spawn(process.execPath, [join(repository, "packages/node", bin["holon-serve"]), entry, ...args], {
    env: { ...process.env, PORT: "0", ...env },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => child.kill("SIGKILL"));
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const origin = /http:\/\/[^/]+/.exec((await lines.next()).value)![0];
  return { child, origin };
}

export function temporary(t: TestContext): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "holon-sdk-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

export async function listen(t: TestContext, http: Server, close: () => Promise<unknown> = async () => {}): Promise<string> {
  t.after(async () => {
    await close();
    http.closeAllConnections();
    await http[Symbol.asyncDispose]();
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  return `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
}

export async function serve(t: TestContext, factory: Parameters<typeof createMcpHandler>[0], onRequest?: (req: IncomingMessage) => void) {
  const handler = createMcpHandler(factory, { legacy: "reject" });
  const dispatch = toNodeHandler(handler);
  const http = createServer((req, res) => {
    onRequest?.(req);
    void dispatch(req, res).catch(() => res.destroy());
  });
  return { handler, endpoint: await listen(t, http, () => handler.close()) };
}

export interface Message { id: number; method: string; params: { arguments?: Record<string, unknown>; inputResponses?: unknown } }

/** An MCP endpoint that answers each request with what `answer` returns, and never answers one it returns nothing for. */
export function scripted(t: TestContext, answer: (message: Message) => { result: object } | { error: object } | undefined): Promise<string> {
  return listen(t, createServer(async (req, res) => {
    const message = await json(req) as Message;
    const answered = answer(message);
    if (answered) res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...answered }));
  }));
}

export async function start(t: TestContext, app: App, variables: Record<string, string> = {}): Promise<string> {
  const saved = process.env;
  process.env = { ...saved, PORT: "0", ...variables };
  const server = await servePages(app).finally(() => { process.env = saved; });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
