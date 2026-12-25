import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import { install } from "@sinonjs/fake-timers";
import { DEFAULT_REQUEST_TIMEOUT_MSEC } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { bindApps, createApps } from "holon-sh/runtime";
import { environment, listen, serve, type Message } from "./helpers.ts";

test("a call without a timeout outlasts the MCP and HTTP clients' own timers, progress restarts a timeout, and a silent call ends at its timeout", { timeout: 10000 }, async t => {
  const clock = install({ toFake: ["setTimeout", "clearTimeout"] });
  t.after(() => clock.uninstall());
  const checkpoints: Array<() => void> = [];
  let arrived: (() => void) | undefined;
  const checkpoint = () => new Promise<void>(resume => { checkpoints.push(resume); arrived?.(); });
  const reached = async () => { while (!checkpoints.length) await new Promise<void>(resolve => (arrived = resolve)); return checkpoints.shift()!; };
  const { endpoint } = await serve(t, () => {
    const server = new McpServer({ name: "builds", version: "1" });
    server.registerTool("build", { inputSchema: z.object({ progress: z.boolean() }) }, async ({ progress }, ctx) => {
      const progressToken = ctx.mcpReq._meta?.progressToken;
      await checkpoint();
      if (progress) {
        await ctx.mcpReq.notify({ method: "notifications/progress", params: { progressToken, progress: 1 } });
        await checkpoint();
      }
      return { content: [{ type: "text", text: "built" }] };
    });
    return server;
  });
  const contract = { tools: [{ name: "build", inputSchema: { type: "object" } }] } as const;
  const identity = { name: "script", version: "1" };
  const { builds } = bindApps(identity, { builds: contract }, { builds: { endpoint } });
  environment(t, { BUILDS_MCP_URL: endpoint });

  for (const app of [builds, createApps(identity, { builds: contract }).builds]) {
    const unbounded = app.build({ progress: false });
    const resume = await reached();
    clock.tick(320_000);
    resume();
    await unbounded;
  }

  let progressed: () => void;
  const kept = builds.build({ progress: true }, { timeout: 400_000, onprogress: () => progressed() });
  let resume = await reached();
  clock.tick(320_000);
  await Promise.race([kept, new Promise<void>(resolve => { progressed = resolve; resume(); })]);
  resume = await reached();
  clock.tick(320_000);
  resume();
  await kept;

  const ended = builds.build({ progress: false }, { timeout: 400_000 });
  resume = await reached();
  clock.tick(400_000);
  await assert.rejects(ended, /timed out/);
  resume();
});

test("an earlier-revision server that never ends its session holds a refused event listing no longer than the MCP client's default timeout", { timeout: 10000 }, async t => {
  const clock = install({ toFake: ["setTimeout", "clearTimeout"] });
  t.after(() => clock.uninstall());
  let ending: () => void;
  const asked = new Promise<void>(resolve => { ending = resolve; });
  const endpoint = await listen(t, createServer(async (req, res) => {
    if (req.method !== "POST") return void (req.method === "DELETE" ? ending() : res.writeHead(405).end());
    const { id, method } = await json(req) as Message;
    if (id === undefined) return void res.writeHead(202).end();
    const answer = method === "initialize"
      ? { result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "builds", version: "1" } } }
      : { error: { code: -32601, message: "Method not found" } };
    res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "one" }).end(JSON.stringify({ jsonrpc: "2.0", id, ...answer }));
  }));
  const { builds } = bindApps({ name: "script", version: "1" }, { builds: null }, { builds: { endpoint } });
  const listed = assert.rejects(builds.events.list());
  await asked;
  clock.tick(DEFAULT_REQUEST_TIMEOUT_MSEC);
  await listed;
});
