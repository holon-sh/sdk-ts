import { test } from "node:test";
import assert from "node:assert/strict";
import { acceptedContent, inputRequired, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { bindApps, CallError } from "holon-sh/runtime";
import { serve } from "./helpers.ts";

test("elicitation forwards declines, bounds repeated questions, and reports unanswered URL questions", { timeout: 10000 }, async t => {
  const input = z.object({ id: z.string() });
  const answer = z.object({ size: z.string() });
  const question = "Which size should I ship?";
  // Keeps asking for a size until the question is declined.
  const { endpoint } = await serve(t, () => {
    const server = new McpServer({ name: "orders", version: "1" });
    server.registerTool("ship", { inputSchema: input }, async ({ id }, ctx) => {
      const asks = inputRequired.elicit({ message: question, requestedSchema: answer });
      if (id === "both") return inputRequired({ inputRequests: { size: asks, color: asks } });
      if (id === "connect") return inputRequired({ inputRequests: { link: inputRequired.elicitUrl({ message: "Connect your account.", url: "https://orders.example/connect" }) } });
      const responses = ctx.mcpReq.inputResponses;
      if (responses?.size && !acceptedContent(responses, "size", answer)) return { isError: true, content: [{ type: "text", text: "Nothing shipped" }] };
      return inputRequired({ inputRequests: { size: asks } });
    });
    return server;
  });
  const app = bindApps({ name: "checkout", version: "1" }, { orders: { tools: [{ name: "ship", inputSchema: z.toJSONSchema(input), outputSchema: { type: "object" } }] } as const }, { orders: { endpoint } }).orders;
  await assert.rejects(app.ship({ id: "A-1" }, { elicit: () => ({ action: "decline" }) }), thrown => thrown instanceof CallError && thrown.app === "orders" && thrown.tool === "ship" && !thrown.cancelled && /Nothing shipped/.test(thrown.message));
  await assert.rejects(app.ship({ id: "A-1" }, { elicit: () => ({ action: "accept", content: { size: "M" } }) }), thrown => thrown instanceof CallError && thrown.result.resultType === "input_required" && thrown.message.includes(question));
  const caller = new AbortController();
  const gone = t.mock.fn(() => { caller.abort(new Error("gone")); return { action: "decline" as const }; });
  await assert.rejects(app.ship({ id: "both" }, { elicit: gone, signal: caller.signal }), /gone/);
  assert.equal(gone.mock.callCount(), 1);
  const elicit = t.mock.fn(() => undefined);
  for (const options of [{}, { elicit }]) {
    await assert.rejects(app.ship({ id: "connect" }, options), thrown => thrown instanceof CallError && thrown.result.resultType === "input_required" && thrown.message === "orders.ship: additional input required: Connect your account. https://orders.example/connect");
  }
  assert.equal(elicit.mock.callCount(), 1);
});
