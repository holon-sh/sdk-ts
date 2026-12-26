import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { json } from "node:stream/consumers";
import type { TestContext } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { CLIENT_CAPABILITIES_META_KEY, createMcpHandler, type ClientCapabilities } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { serve as servePages, type App } from "holon-sh/serve";

export { buffer as readBody } from "node:stream/consumers";

const repository = dirname(import.meta.dirname);

export function environment(t: TestContext, variables: Record<string, string>) {
  const saved = process.env;
  process.env = { ...saved, ...variables };
  t.after(() => { process.env = saved; });
}

export function withHeaders(extra: Record<string, string>): typeof fetch {
  return (input, init) => fetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...extra } });
}

export async function connectClient(t: TestContext, endpoint: string, { headers }: { headers?: Record<string, string> } = {}): Promise<Client> {
  const client = new Client({ name: "test", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint), headers ? { fetch: withHeaders(headers) } : undefined));
  t.after(() => client.close());
  return client;
}

export async function spawnServe(t: TestContext, entry: string, env: Record<string, string> = {}) {
  const { bin } = JSON.parse(readFileSync(join(repository, "packages/node/package.json"), "utf8"));
  const child = spawn(process.execPath, [join(repository, "packages/node", bin["holon-serve"]), entry], {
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

interface Kept { status: string; result?: object; error?: object; statusMessage?: string; cancelled?: boolean }

/** What Holon's endpoint does for the tasks of apps, at `/<name>/mcp` over HTTP: it holds one plain call to the app for each task. */
export async function holon(t: TestContext, apps: Record<string, string>) {
  const kept = new Map<string, Kept>();
  const requests: { path: string; method: string; headers: IncomingMessage["headers"] }[] = [];
  const endpoint = await listen(t, createServer(async (req, res) => {
    const path = String(req.url);
    const message = await json(req) as Message & { params?: { taskId?: string; _meta?: Record<string, unknown> } };
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => /^(x-holon-|mcp-|accept$|content-type$)/.test(name)).map(([name, value]) => [name, String(value)]));
    requests.push({ path, method: message.method, headers: req.headers });
    const ask = async (body: object, began?: () => void) => {
      const response = await fetch(apps[path.split("/")[1]!]!, { method: "POST", headers, body: JSON.stringify(body) });
      let answered: { method?: string; params?: { _meta?: Record<string, unknown> }; result?: { isError?: boolean }; error?: object } = {};
      for await (const line of createInterface({ input: Readable.fromWeb(response.body as ReadableStream) })) {
        if (!/^(data: )?\{/.test(line)) continue;
        answered = JSON.parse(line.replace("data: ", ""));
        if (answered.method === "notifications/progress" && answered.params?._meta?.["sh.holon/began"]) began?.();
      }
      return answered;
    };
    const answer = (body: object) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...body }));
    const { taskId, _meta: { "sh.holon/task": starting, ..._meta } = {} } = message.params ?? {};
    const now = { createdAt: "2026-11-26T15:04:05Z", lastUpdatedAt: "2026-11-26T15:04:05Z", ttlMs: null, pollIntervalMs: 20 };
    if (starting && !(_meta[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities).extensions?.["io.modelcontextprotocol/tasks"]) return void answer({ error: { code: -32021, message: "Missing the tasks extension" } });
    if (starting) {
      const id = `task-${kept.size + 1}`;
      const task: Kept = { status: "working" };
      const answered = await ask({ ...message, params: { ...message.params, _meta: { ..._meta, "sh.holon/run": id, progressToken: id } } }, () => {
        kept.set(id, task);
        answer({ result: { resultType: "task", taskId: id, status: "working", ...now } });
      }).catch(() => ({ result: undefined, error: { code: -32603, message: "The app stopped", data: { reason: "interrupted" } } }));
      if (!kept.has(id)) return void answer(answered);
      return void Object.assign(task, answered.error ? { status: "failed", error: answered.error } : task.cancelled && answered.result?.isError ? { status: "cancelled" } : { status: "completed", result: answered.result });
    }
    const task = kept.get(String(taskId));
    if (!task) return void answer({ error: { code: -32602, message: "Task not found" } });
    if (message.method === "tasks/cancel") {
      task.cancelled = true;
      return void answer(await ask(message));
    }
    const { cancelled, ...state } = task;
    answer({ result: { resultType: "complete", taskId, ...now, ...state } });
  }));
  return { url: new URL(endpoint).origin, kept, requests };
}
