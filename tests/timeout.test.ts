import { test } from "node:test";
import assert from "node:assert/strict";
import { install } from "@sinonjs/fake-timers";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { bindApps, createApps } from "holon-sh/runtime";
import { environment, serve } from "./helpers.ts";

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
  const contract = { tools: [{ name: "build", inputSchema: { type: "object" } }] };
  const identity = { name: "script", version: "1" };
  const { builds } = bindApps(identity, { builds: contract }, { builds: { endpoint } });
  t.after(() => builds.close());
  environment(t, { BUILDS_MCP_URL: endpoint });

  for (const app of [builds, createApps(identity, { builds: contract }).builds]) {
    const unbounded = app.tools.build({ progress: false });
    const resume = await reached();
    clock.tick(320_000);
    resume();
    await unbounded;
  }

  let progressed: () => void;
  const kept = builds.tools.build({ progress: true }, { timeout: 400_000, onprogress: () => progressed() });
  let resume = await reached();
  clock.tick(320_000);
  await Promise.race([kept, new Promise<void>(resolve => { progressed = resolve; resume(); })]);
  resume = await reached();
  clock.tick(320_000);
  resume();
  await kept;

  const ended = builds.tools.build({ progress: false }, { timeout: 400_000 });
  resume = await reached();
  clock.tick(400_000);
  await assert.rejects(ended, /timed out/);
  resume();
});
