import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { ProtocolError } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { EventsError, EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { z } from "zod";
import { bindApps, type Contract, type EndpointBinding, type Subscription } from "holon-sh/runtime";
import { scripted, serve } from "./helpers.ts";

async function rooms(t: TestContext) {
  const events = new EventsExtension({ defaultNextPollMs: 100 });
  const said = events.registerEvent("room.said", {
    emitOnly: true,
    inputSchema: z.object({ room: z.string() }),
    payloadSchema: z.object({ text: z.string() }),
  });
  const { endpoint } = await serve(t, () => new McpServer({ name: "test", version: "1.0.0" }, { extensions: [events] }));
  const client = (contract: Contract | null = null, binding?: Partial<EndpointBinding>) =>
    bindApps({ name: "test", version: "1.0.0" }, { app: contract }, { app: { endpoint, ...binding } }).app.events;
  return { said, client, say: (text: string) => said.emit({ eventId: text, data: { text } }) };
}

async function take(subscription: Subscription, count: number) {
  const ids: string[] = [];
  for await (const event of subscription) {
    ids.push(event.eventId);
    if (ids.length === count) break;
  }
  return ids;
}

test("a client lists event types, and gets an event's occurrences by push and by poll until the server ends them", { timeout: 20_000 }, async t => {
  const { said, client, say } = await rooms(t);
  const { list, subscribe } = client();
  assert.deepEqual((await list()).map(({ name }) => name), ["room.said"]);

  const subscriptions = [await subscribe("room.said", { room: "a" }, { delivery: "push" }), await subscribe("room.said", { room: "a" }, { delivery: "poll" })];
  assert.deepEqual(subscriptions.map(({ delivery }) => delivery), ["push", "poll"]);
  await say("one");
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
  const polled = await subscribe("room.said", { room: "a" }, { delivery: "poll" });
  await say("q1");
  await say("q2");
  assert.deepEqual(await take(polled, 1), ["q1"]);
  const batch = await subscribe("room.said", { room: "a" }, { delivery: "poll", cursor: polled.cursor });
  assert.deepEqual(await take(batch, 2), ["q1", "q2"]);
  const resumedPoll = await subscribe("room.said", { room: "a" }, { delivery: "poll", cursor: batch.cursor });
  await say("q3");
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

test("a server's refusal of an events request reaches the caller", { timeout: 10_000 }, async t => {
  const refusal = { code: 1001, message: "Connect your account to continue." };
  const endpoint = await scripted(t, ({ method }) => ({ error: method === "initialize" ? { code: -32601, message: "Method not found" } : refusal }));
  const { events } = bindApps({ name: "test", version: "1.0.0" }, { app: null }, { app: { endpoint } }).app;
  await assert.rejects(events.list(), refusal);
  await assert.rejects(events.subscribe("room.said", {}), refusal);
});

test("a subscription waits for a server that is away when it starts, and tells of it once", { timeout: 15_000 }, async t => {
  const warned = t.mock.method(console, "warn", () => {});
  const { client, say } = await rooms(t);
  const failures = [() => new Response("no healthy upstream", { status: 503 }), () => { throw new TypeError("fetch failed"); }];
  const { subscribe } = client(null, { fetch: async (input, init) => failures.shift()?.() ?? fetch(input, init) });
  const subscription = await subscribe("room.said", { room: "a" });
  await say("one");
  assert.deepEqual(await take(subscription, 1), ["one"]);
  assert.equal(failures.length, 0);
  assert.deepEqual(warned.mock.calls.map(({ arguments: [text] }) => text), ["The subscription to app room.said failed and is tried again until it works."]);

  const away = client(null, { fetch: async () => { throw new TypeError("fetch failed"); } });
  await assert.rejects(away.subscribe("room.said", { room: "a" }, { signal: AbortSignal.timeout(100) }), { name: "TimeoutError" });
});

test("a subscription is given once the server has said where it starts, also when its first requests fail", { timeout: 15_000 }, async t => {
  t.mock.method(console, "warn", () => {});
  const { client, say } = await rooms(t);
  let failures = 0;
  const { subscribe } = client(null, { fetch: async (input, init) => {
    const method = new Headers(init?.headers).get("mcp-method");
    if (method === "events/list" || failures === 3) return fetch(input, init);
    failures++;
    const { id } = JSON.parse(String(init?.body)) as { id: number };
    return Response.json({ jsonrpc: "2.0", id, error: { code: -32603, message: "no database" } });
  } });
  const subscription = await subscribe("room.said", { room: "a" });
  assert.equal(failures, 3);
  assert.ok(subscription.cursor);
  await say("one");
  assert.deepEqual(await take(subscription, 1), ["one"]);
});
