import { test } from "node:test";
import assert from "node:assert/strict";
import { acceptedContent, inputRequired, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { bindApps, ToolCallError } from "holon-sh/runtime";
import { serve } from "./helpers.ts";

test("elicitation forwards declines, bounds repeated questions, and reports unanswered URL questions", { timeout: 10000 }, async t => {
  const input = z.object({ id: z.string() }), answer = z.object({ size: z.string() }), question = "Which size should I ship?";
  const { endpoint } = await serve(t, () => {
    const server = new McpServer({ name: "orders", version: "1" });
    server.registerTool("ship", { inputSchema: input }, async ({ id }, ctx) => {
      if (id === "connect") return inputRequired({ inputRequests: { link: inputRequired.elicitUrl({ message: "Connect your account.", url: "https://orders.example/connect" }) } });
      const responses = ctx.mcpReq.inputResponses;
      if (responses?.size && !acceptedContent(responses, "size", answer)) return { isError: true, content: [{ type: "text", text: "Nothing shipped" }] };
      return inputRequired({ inputRequests: { size: inputRequired.elicit({ message: question, requestedSchema: answer }) } });
    });
    return server;
  });
  const app = bindApps({ name: "checkout", version: "1" }, { orders: { tools: [{ name: "ship", inputSchema: z.toJSONSchema(input), outputSchema: { type: "object" } }] } as const }, { orders: { endpoint } }).orders;
  await assert.rejects(app.ship({ id: "A-1" }, { elicit: () => ({ action: "decline" }) }), e => e instanceof ToolCallError && /Nothing shipped/.test(e.message));
  await assert.rejects(app.ship({ id: "A-1" }, { elicit: () => ({ action: "accept", content: { size: "M" } }) }), e => e instanceof ToolCallError && e.result.resultType === "input_required" && e.message.includes(question));
  const elicit = t.mock.fn(() => undefined);
  for (const options of [{}, { elicit }]) {
    await assert.rejects(app.ship({ id: "connect" }, options), e => e instanceof ToolCallError && e.result.resultType === "input_required" && e.message === "orders.ship: additional input required: Connect your account. https://orders.example/connect");
  }
  assert.equal(elicit.mock.callCount(), 1);
});
