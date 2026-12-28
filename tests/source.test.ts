import { test } from "node:test";
import assert from "node:assert/strict";
import { EVENTS_EXTENSION_ID, EventsExtension, type ListEventsResult, type PollEventsResult } from "@modelcontextprotocol/server/ext/events";
import { z } from "zod";
import { App, context, ToolError, type MaxSize } from "holon-sh";
import { bindApps, ToolCallError } from "holon-sh/runtime";
import { connectClient, start } from "./helpers.ts";

interface Order { id: number; store: string; note?: string }

const about = { name: "com.example/shop", version: "1.0.0", description: "Orders" };
const own = new EventsExtension({ webhookTtlMs: 60_000, webhookSender: async () => ({ status: 200, body: "" }), getPrincipal: () => "a" });
own.registerEvent("restarted", { emitOnly: true, payloadSchema: z.object({}) });
const shop = new App({ ...about, extensions: [own] });
const rows: Order[] = [];
let newest: unknown = null;

/** Orders placed in a store, oldest first. */
const orderPlaced = shop.event({
  now: ({ store }: { store: string }): number | null => {
    assert.ok(!context().signal.aborted);
    if (store === "closed") throw new ToolError("The store is closed.");
    return newest as number | null;
  },
  poll: ({ store }, since): Order[] => {
    if (store === "closed") throw new ToolCallError("stores", "open", { resultType: "complete", isError: true, content: [{ type: "text", text: "The store is closed." }] });
    return rows.filter(row => row.store === store && (since === null || row.id > Number(since)));
  },
});

/** Notes on orders, oldest first. */
const noted = shop.event({
  now: async ({ about }: { about?: File & MaxSize<8> }): Promise<string | null> => (about ? await about.text() : null),
  poll: async ({ about }, since): Promise<{ id: string | number; note?: string }[]> => (since !== null ? [] : [{ id: 1, ...(about && { note: await about.text() }) }, { id: "a" }]),
});

/** Orders filtered by store when now ignores its input. */
const storeFiltered = shop.event({
  now: (): null => null,
  poll: ({ store }: { store: string }, since: string | null): Order[] => rows.filter(row => row.store === store && (since === null || row.id > Number(since))),
});

/** Heartbeat events with no input. */
const ticked = shop.event({
  now: (): number | null => null,
  poll: (since): { id: number }[] => (since === null ? [{ id: 1 }, { id: 2 }] : []),
});

// Event-only app (no app.fn.read!) must still advertise resources.subscribe for holon://changes.
const eventOnly = new App({ name: "com.example/events-only", version: "1.0.0", description: "Only events" });
/** Ping occurred. */
const pinged = eventOnly.event({
  now: (): number | null => null,
  poll: (): { id: number }[] => [],
});

test("app.event registers only in events/list (never tools/list), advertises holon://changes, handles 0-row start, exact hasMore, and direct-poll per-event cursors", { timeout: 15_000 }, async t => {
  t.mock.method(console, "error", () => {});
  void [orderPlaced, noted, storeFiltered, ticked, pinged];

  const eventOnlyClient = await connectClient(t, `${await start(t, { default: eventOnly })}/mcp`);
  assert.deepEqual((await eventOnlyClient.listTools()).tools, []);
  assert.deepEqual([eventOnlyClient.getServerCapabilities()?.resources?.subscribe, eventOnlyClient.getServerCapabilities()?.extensions?.[EVENTS_EXTENSION_ID]], [true, {}]);

  const endpoint = `${await start(t, { default: shop })}/mcp`;
  const client = await connectClient(t, endpoint);
  assert.deepEqual((await client.listTools()).tools, []);
  const { resources, extensions } = client.getServerCapabilities()!;
  assert.deepEqual([resources?.subscribe, extensions?.[EVENTS_EXTENSION_ID]], [true, {}]);

  const any = z.looseObject({});
  const { events } = await client.request({ method: "events/list" }, any) as unknown as ListEventsResult;
  assert.deepEqual(events.map(({ name, delivery }) => [name, delivery]), [["restarted", ["poll", "push", "webhook"]], ["orderPlaced", ["poll"]], ["noted", ["poll"]], ["storeFiltered", ["poll"]], ["ticked", ["poll"]]]);
  const order = { type: "object", properties: { id: { type: "number" }, store: { type: "string" }, note: { type: "string" } }, required: ["id", "store"] };
  assert.deepEqual(events[1], {
    name: "orderPlaced",
    description: "Orders placed in a store, oldest first.",
    delivery: ["poll"],
    inputSchema: { type: "object", properties: { store: { type: "string" } }, required: ["store"], additionalProperties: false },
    payloadSchema: order,
  });
  assert.deepEqual(events[3]!.inputSchema, { type: "object", properties: { store: { type: "string" } }, required: ["store"], additionalProperties: false });
  assert.deepEqual(events[4]!.inputSchema, { type: "object", properties: {}, additionalProperties: false });

  const poll = async (cursor?: string, { name = "orderPlaced", store = "sf", ...params }: { name?: string; store?: string; arguments?: object; maxEvents?: number } = {}) => {
    const { events, ...rest } = await client.request({ method: "events/poll", params: { name, arguments: name === "orderPlaced" ? { store } : {}, cursor, ...params } }, any) as unknown as PollEventsResult;
    return [events.map(({ eventId, data }) => [eventId, data]), rest.cursor, rest.hasMore];
  };
  for (newest of [null, undefined, ""]) assert.deepEqual(await poll(), [[], "start", false]);
  rows.push({ id: 8, store: "sf" }, { id: 9, store: "la" }, { id: 10, store: "sf" }, { id: 11, store: "sf" });
  newest = 8;
  assert.deepEqual(await poll(), [[], "8", false]);
  // All 3 rows fit within default maxEvents -> hasMore is false!
  assert.deepEqual(await poll("start"), [[["8", { id: 8, store: "sf" }], ["10", { id: 10, store: "sf" }], ["11", { id: 11, store: "sf" }]], "11", false]);
  // Truncated to maxEvents: 1 -> hasMore is true!
  assert.deepEqual(await poll("8", { maxEvents: 1 }), [[["10", { id: 10, store: "sf" }]], "10", true]);
  assert.deepEqual(await poll("11"), [[], "11", false]);

  const aboutFile = { id: "f", mimeType: "text/plain", size: 1, data: btoa("a") };
  assert.deepEqual(await poll(undefined, { name: "noted", arguments: { about: aboutFile } }), [[], "a", false]);
  await assert.rejects(poll(undefined, { name: "noted", arguments: { about: { ...aboutFile, data: "?" } } }), { code: -32024, message: /noted did nothing: / });
  assert.deepEqual(await poll("start", { name: "noted" }), [[["1", { id: 1 }], ["a", { id: "a" }]], "a", false]);
  assert.deepEqual(await poll("start", { name: "ticked" }), [[["1", { id: 1 }], ["2", { id: 2 }]], "2", false]);

  // Client direct-poll mode derives per-event cursors, encodes File inputs, and respects poll-inferred input schemas!
  const contract = { tools: [], events: [{ name: "orderPlaced" }, { name: "noted" }, { name: "storeFiltered" }, { name: "ticked" }] } as const;
  const typed = bindApps({ name: "client", version: "1" }, { shop: contract }, { shop: { endpoint } }).shop;
  assert.equal(await typed.orderPlaced.now({ store: "sf" }), "8");
  assert.equal(await typed.ticked.now(), "start");
  assert.equal(await typed.storeFiltered.now({ store: "la" }), "start");
  for await (const ev of typed.storeFiltered.subscribe({ store: "la" }, { since: "start" })) {
    assert.deepEqual(ev, { id: "9", cursor: "9", data: { id: 9, store: "la" } });
    break;
  }
  assert.equal(await typed.noted.now({ about: new File(["a"], "note.txt", { type: "text/plain" }) }), "a");
  for await (const ev of typed.noted.subscribe({ about: new File(["hi"], "note.txt", { type: "text/plain" }) }, { since: "start" })) {
    assert.deepEqual(ev, { id: "1", cursor: "1", data: { id: 1, note: "hi" } });
    break;
  }
  await assert.rejects(typed.noted.now({ about: new File(["123456789"], "big.txt") }), /over the 8 that the server takes/);
  const seen: [string, string][] = [];
  for await (const ev of typed.orderPlaced.subscribe({ store: "sf" }, { since: "start" })) {
    seen.push([ev.id, ev.cursor]);
    break; // break after first event in a 3-event batch!
  }
  assert.deepEqual(seen, [["8", "8"]]);
  // Resuming from cursor "8" receives "10" and "11" without replaying "8".
  const resumed: [string, string][] = [];
  for await (const ev of typed.orderPlaced.subscribe({ store: "sf" }, { since: "8" })) {
    resumed.push([ev.id, ev.cursor]);
    if (resumed.length === 2) break;
  }
  assert.deepEqual(resumed, [["10", "10"], ["11", "11"]]);

  for (const cursor of [undefined, "8"]) await assert.rejects(poll(cursor, { store: "closed" }), { code: -32024, message: /The store is closed\.$/ });
  rows.unshift({ id: Number.MAX_SAFE_INTEGER + 1, store: "sf" });
  await assert.rejects(poll("start"), { code: -32603, message: /orderPlaced failed\. The app's logs have the cause/ });
});
