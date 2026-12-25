import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { CLIENT_CAPABILITIES_META_KEY, createMcpHandler, McpServer, type CallToolResult, type ClientCapabilities } from "@modelcontextprotocol/server";
import { z } from "zod";
import { bindApps, type RuntimeClient } from "holon-sh/runtime";

// https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md#extension-identifier
const TASKS = "io.modelcontextprotocol/tasks";
const packed = { content: [], structuredContent: { size: "small" } };
const task = { taskId: "786512e2", createdAt: "2026-11-26T15:04:05Z", lastUpdatedAt: "2026-11-26T15:04:05Z", ttlMs: 7200000, pollIntervalMs: 2000 };
const created = { resultType: "task", status: "working", ...task };
const served = { _meta: { "io.modelcontextprotocol/serverInfo": { name: "packer", version: "1" } } };
const answer = { size: { action: "accept", content: { size: "small" } } } as const;
const label = "label\n";
const file = { type: "resource", resource: { uri: "file:///label.txt", mimeType: "text/plain", blob: btoa(label) } };
const bare = { ...task, status: "completed", result: {} };
const labelled = { ...task, taskId: "9b2f4c1d", status: "completed", result: { content: [file] } };

interface Row {
  name: string;
  act: (app: RuntimeClient) => Promise<unknown>;
  request: string;
  returns: unknown;
}

const rows: Row[] = [
  {
    name: "startTask returns the task as the server sent it",
    act: app => app.startTask({ name: "pack", arguments: { answer: "task" } }),
    request: "tools/call pack declared",
    returns: { ...created, content: [], ...served },
  },
  {
    name: "startTask returns the tool result when the server answers directly",
    act: app => app.startTask({ name: "pack", arguments: { answer: "direct" } }),
    request: "tools/call pack declared",
    returns: { resultType: "complete", ...packed, ...served },
  },
  {
    name: "getTask gives a completed task's files as downloads",
    act: async app => {
      const got = await app.getTask(labelled.taskId);
      return got.status === "completed" && new Response(got.result.downloads?.[0]?.stream()).text();
    },
    request: `tasks/get ${labelled.taskId} declared`,
    returns: label,
  },
  {
    name: "getTask returns a completed task whose result has no content as the server sent it",
    act: app => app.getTask(task.taskId),
    request: `tasks/get ${task.taskId} declared`,
    returns: { ...bare, ...served },
  },
  {
    name: "callTool rejects a task it did not ask for",
    act: app => app.callTool({ name: "pack", arguments: { answer: "task" } }).then(() => "resolved", () => "rejected"),
    request: "tools/call pack undeclared",
    returns: "rejected",
  },
  {
    name: "updateTask sends the answers",
    act: app => app.updateTask(task.taskId, answer),
    request: `tasks/update ${task.taskId} declared ${JSON.stringify(answer)}`,
    returns: served,
  },
  {
    name: "cancelTask asks the server to cancel",
    act: app => app.cancelTask(task.taskId),
    request: `tasks/cancel ${task.taskId} declared`,
    returns: served,
  },
];

function packer(t: TestContext, contract: Parameters<typeof bindApps>[1]["packer"] = null) {
  const received: string[] = [];
  const tenantHeaders: Array<string | null> = [];
  const params = z.object({ taskId: z.string() });
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "packer", version: "1" });
    server.registerTool("pack", { inputSchema: z.object({ answer: z.enum(["task", "direct"]) }) }, async ({ answer }) => (answer === "task" ? created : packed) as CallToolResult);
    server.registerTool("route", { inputSchema: z.object({ tenant: z.string().meta({ "x-mcp-header": "Tenant" }) }) }, async () => created as unknown as CallToolResult);
    server.registerTool("ping", { inputSchema: z.object({ tenant: z.string().meta({ "x-mcp-header": "Tenant" }) }) }, async () => packed);
    server.server.setRequestHandler("tasks/get", { params }, async ({ taskId }) => taskId === labelled.taskId ? labelled : bare);
    server.server.setRequestHandler("tasks/update", { params }, async () => ({}));
    server.server.setRequestHandler("tasks/cancel", { params }, async () => ({}));
    return server;
  });
  const fetch = async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.headers.get("mcp-method") === "tools/call") tenantHeaders.push(request.headers.get("mcp-param-tenant"));
    if (request.headers.get("mcp-method") === "tools/list" && !request.headers.has("x-workspace")) return new Response(null, { status: 403 });
    const body = request.method === "POST" ? await request.clone().json() as { method?: string; params?: { inputResponses?: unknown; _meta?: Record<string, ClientCapabilities> } } : undefined;
    if (body?.method && body.method !== "server/discover") {
      const declared = body.params?._meta?.[CLIENT_CAPABILITIES_META_KEY]?.extensions?.[TASKS] ? "declared" : "undeclared";
      const responses = body.params?.inputResponses ? ` ${JSON.stringify(body.params.inputResponses)}` : "";
      received.push(`${body.method} ${request.headers.get("mcp-name")} ${declared}${responses}`);
    }
    return handler.fetch(request);
  };
  const { packer: app } = bindApps({ name: "shop", version: "1" }, { packer: contract }, { packer: { endpoint: "http://packer.localhost/mcp", fetch } });
  t.after(async () => { await app.close(); await handler.close(); });
  return { app, received, tenantHeaders };
}

for (const row of rows) {
  test(`tasks: ${row.name}`, async t => {
    const { app, received } = packer(t);
    assert.deepEqual(await row.act(app), row.returns);
    assert.deepEqual(received, [row.request]);
  });
}

test("a task and a call send the x-mcp-header arguments their contract declares, or the server's own when the contract is stale or missing", async t => {
  const { app, tenantHeaders } = packer(t, {
    tools: [
      { name: "route", inputSchema: { type: "object", properties: { tenant: { type: "string", "x-mcp-header": "Tenant" } }, required: ["tenant"] } },
      { name: "ping", inputSchema: { type: "object", properties: { tenant: { type: "string" } }, required: ["tenant"] } },
    ],
  });
  const options = { headers: { "x-workspace": "a" } };
  await app.startTask({ name: "route", arguments: { tenant: "acme" } }, options);
  await app.callTool({ name: "ping", arguments: { tenant: "gamma" } }, options);
  assert.deepEqual(tenantHeaders, ["acme", null, "gamma"]);

  const untyped = packer(t);
  await untyped.app.startTask({ name: "route", arguments: { tenant: "beta" } }, options);
  assert.equal(untyped.tenantHeaders.at(-1), "beta");
});
