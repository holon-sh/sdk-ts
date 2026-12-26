import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { acceptedContent, inputRequired, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { bindApps, ToolCallError } from "holon-sh/runtime";
import { serve } from "./helpers.ts";

const input = z.object({ id: z.string() });
const answer = z.object({ size: z.string() });
const contract = { tools: [{ name: "ship", inputSchema: z.toJSONSchema(input), outputSchema: { type: "object" } }] } as const;
const question = "Which size should I ship?";

// Keeps asking for a size until the question is declined.
async function orders(t: TestContext) {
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
  return bindApps({ name: "checkout", version: "1" }, { orders: contract }, { orders: { endpoint } }).orders;
}

test("a declined question reaches the tool", { timeout: 10000 }, async t => {
  const app = await orders(t);
  await assert.rejects(app.ship({ id: "A-1" }, { elicit: () => ({ action: "decline" }) }), thrown => thrown instanceof ToolCallError && /Nothing shipped/.test(thrown.message));
});

test("answering a server that keeps asking stops, and the question reaches the caller", { timeout: 10000 }, async t => {
  const app = await orders(t);
  await assert.rejects(app.ship({ id: "A-1" }, { elicit: () => ({ action: "accept", content: { size: "M" } }) }), thrown => thrown instanceof ToolCallError && thrown.result.resultType === "input_required" && thrown.message.includes(question));
});

test("a URL question is declared for, and names its URL when no handler answers it", { timeout: 10000 }, async t => {
  const app = await orders(t);
  const elicit = t.mock.fn(() => undefined);
  for (const options of [{}, { elicit }]) await assert.rejects(app.ship({ id: "connect" }, options), thrown => thrown instanceof ToolCallError && thrown.result.resultType === "input_required" && thrown.message === "orders.ship: additional input required: Connect your account. https://orders.example/connect");
  assert.equal(elicit.mock.callCount(), 1);
});
