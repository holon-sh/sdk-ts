import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { ProtocolError } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { EventsError, EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { z } from "zod";
import { bindApps, type Contract, type EndpointBinding, type Subscription } from "holon-sh/runtime";
import { serve } from "./helpers.ts";

async function rooms(t: TestContext) {
  const events = new EventsExtension({ defaultNextPollMs: 100 });
  const said = events.registerEvent("room.said", {
    emitOnly: true,
    inputSchema: z.object({ room: z.string() }),
    payloadSchema: z.object({ text: z.string() }),
    match: (_ctx, event, args) => event._meta?.room === args.room,
  });
  const { endpoint } = await serve(t, () => new McpServer({ name: "test", version: "1.0.0" }, { extensions: [events] }));
  const client = (contract: Contract | null = null, binding?: Partial<EndpointBinding>) =>
    bindApps({ name: "test", version: "1.0.0" }, { app: contract }, { app: { endpoint, ...binding } }).app.ext.events;
  return { said, client, say: (text: string, room = "a") => said.emit({ eventId: text, data: { text }, _meta: { room } }) };
}

async function take(subscription: Subscription, count: number) {
  const ids: string[] = [];
  for await (const event of subscription) {
    ids.push(event.eventId);
    if (ids.length === count) break;
  }
  return ids;
}

test("a client lists event types, and gets the events its arguments ask for by push and by poll until the server ends them", { timeout: 20_000 }, async t => {
  const { said, client, say } = await rooms(t);
  const { list, subscribe } = client();
  assert.deepEqual((await list()).map(({ name }) => name), ["room.said"]);

  const subscriptions = [await subscribe("room.said", { room: "a" }, { delivery: "push" }), await subscribe("room.said", { room: "a" }, { delivery: "poll" })];
  assert.deepEqual(subscriptions.map(({ delivery }) => delivery), ["push", "poll"]);
  await say("one");
  await say("elsewhere", "b");
  await say("two");
  for (const subscription of subscriptions) assert.deepEqual(await take(subscription, 2), ["one", "two"]);

  await assert.rejects(subscribe("room.left", {}), error => ProtocolError.isInstance(error));
  const strict = await client({ tools: [], events: [{ name: "room.said", outputSchema: { type: "object", required: ["volume"] } }] }).subscribe("room.said", { room: "a" });
  await say("quiet");
  await assert.rejects(take(strict, 1), /Invalid data of app room\.said/);

  const ended = await subscribe("room.said", { room: "a" }, { delivery: "push" });
  await said.terminate(new EventsError("forbidden", "Access revoked"));
  await assert.rejects(take(ended, 1), error => ProtocolError.isInstance(error));
});

test("an early break leaves a cursor that resumes the subscription without skipping an event", { timeout: 15_000 }, async t => {
  const { client, say } = await rooms(t);
  const { subscribe } = client();
  const pushed = await subscribe("room.said", { room: "a" }, { delivery: "push" });
  await say("p1");
  await say("p2");
  assert.deepEqual(await take(pushed, 1), ["p1"]);
  const resumedPush = await subscribe("room.said", { room: "a" }, { delivery: "push", cursor: pushed.cursor });
  await say("p3");
  assert.deepEqual(await take(resumedPush, 2), ["p2", "p3"]);

  // A poll's events share the cursor of their batch, so breaking within one leaves the cursor before it.
  const polled = await subscribe("room.said", { room: "b" }, { delivery: "poll" });
  await say("q1", "b");
  await say("q2", "b");
  assert.deepEqual(await take(polled, 1), ["q1"]);
  const batch = await subscribe("room.said", { room: "b" }, { delivery: "poll", cursor: polled.cursor });
  assert.deepEqual(await take(batch, 2), ["q1", "q2"]);
  const resumedPoll = await subscribe("room.said", { room: "b" }, { delivery: "poll", cursor: batch.cursor });
  await say("q3", "b");
  assert.deepEqual(await take(resumedPoll, 1), ["q3"]);
});

test("cancelling a subscription ends it, though its next occurrence has already arrived", { timeout: 10_000 }, async t => {
  const { client, say } = await rooms(t);
  const { subscribe } = client();
  const start = await subscribe("room.said", { room: "a" }, { delivery: "poll" });
  await say("one");
  await say("two");
  start.cancel();
  // Resuming from before both puts them in one poll's batch, so the second has arrived when the first is read.
  const subscription = await subscribe("room.said", { room: "a" }, { delivery: "poll", cursor: start.cursor });
  const occurrences = subscription[Symbol.asyncIterator]();
  assert.equal((await occurrences.next()).value.eventId, "one");
  subscription.cancel();
  assert.equal((await occurrences.next()).done, true);
});

test("listing event types from a server that never answers ends at the caller's timeout", { timeout: 10_000 }, async t => {
  const { client } = await rooms(t);
  const stalled: typeof fetch = (input, init) => new Headers(init?.headers).get("mcp-method") === "events/list" ? new Promise(() => {}) : fetch(input, init);
  await assert.rejects(client(null, { fetch: stalled }).list({ timeout: 50 }), { name: "TimeoutError" });
});
