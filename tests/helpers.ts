import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { createMcpHandler, type McpServer } from "@modelcontextprotocol/server";
import { NodeStreamableHTTPServerTransport, toNodeHandler } from "@modelcontextprotocol/node";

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
  return { handler, http, endpoint: await listen(t, http, () => handler.close()) };
}

export async function serveLegacy(t: TestContext, factory: () => McpServer) {
  const sessions = new Map<string, NodeStreamableHTTPServerTransport>();
  const http = createServer(async (req, res) => {
    const id = req.headers["mcp-session-id"];
    if (typeof id === "string") {
      const session = sessions.get(id);
      return session ? session.handleRequest(req, res).catch(() => res.destroy()) : void res.writeHead(404).end();
    }
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, onsessioninitialized: id => { sessions.set(id, transport); }, onsessionclosed: id => { sessions.delete(id); } });
    await factory().connect(transport);
    await transport.handleRequest(req, res).catch(() => res.destroy());
    if (!transport.sessionId) await transport.close();
  });
  return { endpoint: await listen(t, http, () => Promise.all([...sessions.values()].map(transport => transport.close()))) };
}
