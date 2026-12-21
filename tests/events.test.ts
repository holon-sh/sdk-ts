import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { ProtocolError } from "@modelcontextprotocol/client";
import { NoCompatibleDeliveryModeError } from "@modelcontextprotocol/client/ext/events";
import { McpServer } from "@modelcontextprotocol/server";
import { EventsError, EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { z } from "zod";
import { bindApps, createApps, type Contract, type SubscribeOptions, type Subscription } from "holon-sh/runtime";
import { serve } from "./helpers.ts";

const identity = { name: "test", version: "1.0.0" };

function rooms() {
  const events = new EventsExtension({ defaultNextPollMs: 100 });
  const said = events.registerEvent("room.said", {
    emitOnly: true,
    description: "Someone said something in a room",
    inputSchema: z.object({ room: z.string(), listener: z.string() }),
    payloadSchema: z.object({ text: z.string(), speaker: z.string().optional() }),
    match: (_ctx, event, args) => event.data.speaker !== args.listener && (!event._meta?.room || event._meta.room === args.room),
    transform: (_ctx, event) => ({ ...event, data: { text: event.data.text } }),
  });
  const say = (room: string, speaker: string, text: string) =>
    said.emit({ eventId: text, data: { text, speaker }, _meta: { room } });
  const factory = () => new McpServer({ name: "test", version: "1.0.0" }, { extensions: [events] });
  return { events, factory, said, say };
}

function connect(t: TestContext, endpoint: string, { contract = null, fetch }: { contract?: Contract | null; fetch?: typeof globalThis.fetch } = {}) {
  const { app } = bindApps(identity, { app: contract }, { app: { endpoint, ...(fetch && { fetch }) } });
  const ended = new AbortController();
  t.after(() => { ended.abort(); return app.close(); });
  const { list, subscribe } = app.ext.events;
  return {
    list,
    subscribe: (name: string, args: Record<string, unknown>, { signal, ...options }: SubscribeOptions = {}) =>
      subscribe(name, args, { ...options, signal: signal ? AbortSignal.any([signal, ended.signal]) : ended.signal }),
  };
}

async function take(subscription: Subscription, count: number) {
  const ids: string[] = [];
  for await (const event of subscription) {
    ids.push(event.eventId);
    if (ids.length === count) break;
  }
  return ids;
}

test("events client lists event types, subscribes by push and poll, resumes with cursor, and validates contract data", { timeout: 20_000 }, async t => {
  const { events, factory, say } = rooms();
  events.registerEvent("alarm.rang", { emitOnly: true, inputSchema: z.object({}), payloadSchema: z.object({}), delivery: { poll: false } });
  const { endpoint } = await serve(t, factory);
  const client = connect(t, endpoint);

  const listed = await client.list();
  assert.deepEqual(listed.map(e => e.name), ["room.said", "alarm.rang"]);

  const pushed = await client.subscribe("room.said", { room: "a", listener: "bob" }, { delivery: "push" });
  const polled = await client.subscribe("room.said", { room: "a", listener: "bob" }, { delivery: "poll" });
  assert.equal(pushed.delivery, "push");
  assert.equal(polled.delivery, "poll");

  await say("a", "ann", "one");
  await say("a", "bob", "bob's own");
  await say("b", "ann", "other room");
  await say("a", "cat", "two");

  assert.deepEqual(await take(pushed, 2), ["one", "two"]);
  assert.deepEqual(await take(polled, 2), ["one", "two"]);

  // Unknown event and incompatible delivery reject cleanly.
  await assert.rejects(client.subscribe("room.left", {}, { delivery: "push" }), error => ProtocolError.isInstance(error));
  await assert.rejects(client.subscribe("alarm.rang", {}, { delivery: "poll" }), NoCompatibleDeliveryModeError);

  // Contract payload validation rejects mismatched data.
  const typed = connect(t, endpoint, { contract: { tools: [], events: [{ name: "room.said", outputSchema: { type: "object", required: ["volume"] } }] } });
  const strict = await typed.subscribe("room.said", { room: "a", listener: "bob" });
  await say("a", "ann", "quiet");
  await assert.rejects(take(strict, 1), /Invalid data of app room\.said/);
});

test("events client forwards x-mcp-header routing headers and retries -32020 HeaderMismatch", { timeout: 15_000 }, async t => {
  const events = new EventsExtension();
  events.registerEvent("room.said", {
    emitOnly: true,
    inputSchema: z.object({ room: z.string().meta({ "x-mcp-header": "Room" }) }),
    payloadSchema: z.object({ text: z.string() }),
  });
  const seenHeaders: string[] = [];
  const { endpoint } = await serve(t, () => new McpServer({ name: "test", version: "1.0.0" }, { extensions: [events] }), ({ headers }) => {
    if (headers["mcp-method"] === "events/stream") seenHeaders.push(`${headers["mcp-name"]}:${headers["mcp-param-room"]}`);
  });
  const sub = await connect(t, endpoint).subscribe("room.said", { room: "lobby" }, { delivery: "push" });
  sub.cancel();
  assert.ok(seenHeaders.includes("room.said:lobby"), JSON.stringify(seenHeaders));
});

test("events client propagates termination errors and works with actAs on environment-bound clients", { timeout: 15_000 }, async t => {
  const { factory, said } = rooms();
  const subjects: unknown[] = [];
  const { endpoint } = await serve(t, factory, req => subjects.push(req.headers["x-holon-subject"]));
  const saved = process.env;
  process.env = { ...saved, ROOMS_MCP_URL: endpoint };
  t.after(() => { process.env = saved; });

  const { rooms: app } = createApps(identity, { rooms: null });
  const sub = await app.actAs("bob").ext.events.subscribe("room.said", { room: "a", listener: "cat" }, { delivery: "push" });
  assert.ok(subjects.includes("bob"), JSON.stringify(subjects));
  await said.terminate(new EventsError("forbidden", "Access revoked"));
  await assert.rejects(take(sub, 1), error => ProtocolError.isInstance(error));
});

test("events client preserves cursor on early break without replaying processed events or skipping unread batch items", { timeout: 15_000 }, async t => {
  const { factory, say } = rooms();
  const { endpoint } = await serve(t, factory);
  const client = connect(t, endpoint);

  const pushed = await client.subscribe("room.said", { room: "p", listener: "bob" }, { delivery: "push" });
  await say("p", "ann", "p1");
  await say("p", "ann", "p2");
  assert.deepEqual(await take(pushed, 1), ["p1"]);
  const pushCursor = pushed.cursor;
  assert.ok(pushCursor);
  const resumedPush = await client.subscribe("room.said", { room: "p", listener: "bob" }, { delivery: "push", cursor: pushCursor });
  await say("p", "ann", "p3");
  assert.deepEqual(await take(resumedPush, 2), ["p2", "p3"]);

  const polled = await client.subscribe("room.said", { room: "q", listener: "bob" }, { delivery: "poll" });
  const beforeBatch = polled.cursor;
  assert.ok(beforeBatch);
  await say("q", "ann", "q1");
  await say("q", "ann", "q2");
  assert.deepEqual(await take(polled, 1), ["q1"]);
  assert.equal(polled.cursor, beforeBatch);

  const fullBatch = await client.subscribe("room.said", { room: "q", listener: "bob" }, { delivery: "poll", cursor: polled.cursor });
  assert.deepEqual(await take(fullBatch, 2), ["q1", "q2"]);
  const afterBatch = fullBatch.cursor;
  assert.ok(afterBatch && afterBatch !== beforeBatch);

  const resumedPoll = await client.subscribe("room.said", { room: "q", listener: "bob" }, { delivery: "poll", cursor: afterBatch });
  await say("q", "ann", "q3");
  assert.deepEqual(await take(resumedPoll, 1), ["q3"]);
});

test("events list honors caller timeout without an explicit abort signal", { timeout: 10_000 }, async t => {
  const { factory } = rooms();
  const { endpoint } = await serve(t, factory);
  const delayedFetch: typeof globalThis.fetch = async (input, init) => {
    const method = new Headers(init?.headers).get("mcp-method");
    if (method === "events/list") {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 1000);
        init?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(init.signal!.reason); }, { once: true });
      });
    }
    return globalThis.fetch(input, init);
  };
  const client = connect(t, endpoint, { fetch: delayedFetch });
  const started = Date.now();
  await assert.rejects(client.list({ timeout: 50 }));
  assert.ok(Date.now() - started < 600);
});
