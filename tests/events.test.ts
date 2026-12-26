import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { ProtocolError } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { EventsError, EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { z } from "zod";
import { App } from "holon-sh/app";
import { bindApps, createApps, type Contract, type EndpointBinding, type Subscription } from "holon-sh/runtime";
import { testApp } from "holon-sh/testing";
import { environment, scripted, serve } from "./helpers.ts";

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

let afterEnd!: Promise<unknown>, ended = Promise.withResolvers<void>();
let insideAbort!: Promise<unknown>, reached = Promise.withResolvers<void>();
const { dep } = createApps({ name: "caller", version: "1" }, { dep: null });
const callerApp = new App({ name: "com.example/caller", version: "1.0.0", description: "Caller" });
/** Check request scope. */
const checkScope = callerApp.fn.read((): void => { afterEnd = ended.promise.then(() => dep.events.list()); });
/** Check caller hangup. */
const checkHangup = callerApp.fn.read(async (): Promise<void> => { insideAbort = dep.events.list(); await reached.promise; await insideAbort; });

test("listing event types honors timeout, caller signal, request scope, and caller cancellation", { timeout: 10_000 }, async t => {
  const { client } = await rooms(t);
  const stalled = client(null, { fetch: (input, init) => new Headers(init?.headers).get("mcp-method") === "events/list" ? new Promise(() => {}) : fetch(input, init) });
  await assert.rejects(stalled.list({ timeout: 50 }), { name: "TimeoutError" });
  const abort = new AbortController();
  const listing = stalled.list({ signal: abort.signal });
  abort.abort(new DOMException("stop", "AbortError"));
  await assert.rejects(listing, { name: "AbortError" });
  await assert.rejects(stalled.list({ signal: AbortSignal.abort() }), { name: "AbortError" });

  ended = Promise.withResolvers<void>();
  reached = Promise.withResolvers<void>();
  environment(t, { DEP_MCP_URL: await scripted(t, () => { reached.resolve(); return undefined; }) });
  const caller = await testApp(callerApp, { principal: { subject: "ada" } });
  t.after(() => caller.close());
  await caller.call(checkScope);
  ended.resolve();
  await assert.rejects(afterEnd, /after its request has ended without actAs/);
  const stop = new AbortController();
  const pending = caller.call(checkHangup, {}, { signal: stop.signal });
  await reached.promise;
  stop.abort();
  await assert.rejects(pending);
  await assert.rejects(insideAbort);
});

test("a server's refusal of an events request reaches the caller", { timeout: 10_000 }, async t => {
  const refusal = { code: 1001, message: "Connect your account to continue." };
  const endpoint = await scripted(t, ({ method }) => ({ error: method === "initialize" ? { code: -32601, message: "Method not found" } : refusal }));
  const { events } = bindApps({ name: "test", version: "1.0.0" }, { app: null }, { app: { endpoint } }).app;
  await assert.rejects(events.list(), refusal);
  await assert.rejects(events.subscribe("room.said", {}), refusal);
});

test("a subscription falls back to a poll that has no cursor", { timeout: 10_000 }, async t => {
  const results: Record<string, object> = { "events/list": { events: [{ name: "room.said", delivery: ["push", "poll"], inputSchema: { type: "object" }, payloadSchema: { type: "object" } }] }, "events/poll": { events: [], cursor: null, nextPollMs: 1000 } };
  const endpoint = await scripted(t, ({ method }) => results[method] ? { result: { resultType: "complete", ...results[method] } } : { error: { code: -32603, message: "no streams here" } });
  const subscription = await bindApps({ name: "test", version: "1.0.0" }, { app: null }, { app: { endpoint } }).app.events.subscribe("room.said", {});
  assert.deepEqual([subscription.delivery, subscription.cursor], ["poll", null]);
  subscription.cancel();
});

test("a subscription waits for a server that is away, until it has said where the subscription starts", { timeout: 10_000 }, async t => {
  const { client, say } = await rooms(t);
  let asked = 0;
  const { subscribe } = client(null, { fetch: async (input, init) => {
    if (++asked === 1) throw new TypeError("fetch failed");
    return asked === 3 || asked === 4 ? Response.json({ jsonrpc: "2.0", id: JSON.parse(String(init?.body)).id, error: { code: -32603, message: "no database" } }) : fetch(input, init);
  } });
  const subscription = await subscribe("room.said", { room: "a" });
  assert.ok(subscription.cursor);
  await say("one");
  assert.deepEqual(await take(subscription, 1), ["one"]);
});
