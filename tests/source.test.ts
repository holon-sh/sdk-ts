import { test } from "node:test";
import assert from "node:assert/strict";
import { EVENTS_EXTENSION_ID, EventsExtension, type ListEventsResult, type PollEventsResult } from "@modelcontextprotocol/server/ext/events";
import { z } from "zod";
import { App, ToolError, type Context, type Cursor } from "holon-sh/app";
import type { File, MaxSize } from "holon-sh/ext/files";
import { connectClient, start } from "./helpers.ts";

interface Order { id: number; store: string; note?: string }
interface Created { id: string; a: 1 }

const about = { name: "com.example/shop", version: "1.0.0", description: "Orders" };
const own = new EventsExtension({ webhookTtlMs: 60_000, webhookSender: async () => ({ status: 200, body: "" }), getPrincipal: () => "a" });
own.registerEvent("restarted", { emitOnly: true, payloadSchema: z.object({}) });
const shop = new App({ ...about, extensions: [own] });
const rows: Order[] = [];
let newest: unknown = null;

/** Orders placed in a store, oldest first. */
const orderPlaced = shop.fn.read(({ store, since }: { store: string; since?: Cursor }): { orders: Order[]; note?: string } => {
  if (store === "closed") throw new ToolError("The store is closed.");
  return { orders: rows.filter(row => row.store === store && row.id > Number(since ?? 0)).slice(0, 2) };
}, {
  now: ({ store }, { signal }) => {
    assert.ok(!signal.aborted);
    if (store === "closed") throw new ToolError("The store is closed.");
    return newest as number | null;
  },
});

/** Notes on orders, oldest first. */
const noted = shop.fn.read(({ since }: { since?: Cursor; about?: File & MaxSize<8> }): { id: string | number }[] => (since ? [] : [{ id: 1 }, { id: "a" }]), { now: ({ about }) => new Response(about?.stream()).text() });

/** Changes across union row shapes, oldest first. */
const changes = shop.fn.read(({ since }: { since?: Cursor } = {}): { rows: (Created | { id: number; b: 2 })[] } => ({ rows: since ? [] : [{ id: "c1", a: 1 }, { id: 2, b: 2 }] }), { now: () => 2 });

/** List the stores. */
const stores = shop.fn.read((_ctx: Context): { stores: string[] } => ({ stores: ["sf"] }), { task: true });

test("an event source is a read with now, whose rows clients poll as MCP events", { timeout: 10_000 }, async t => {
  t.mock.method(console, "error", () => {});
  const endpoint = `${await start(t, { default: shop })}/mcp`;
  const client = await connectClient(t, endpoint);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name, _meta }) => [name, _meta?.["sh.holon/fn"]]), [
    ["orderPlaced", { effect: "read", output: "object", confirm: false, now: true }],
    ["noted", { effect: "read", output: "value", confirm: false, now: true }],
    ["changes", { effect: "read", output: "object", confirm: false, now: true }],
    ["stores", { effect: "read", output: "object", confirm: false, task: true }],
  ]);
  assert.deepEqual(tools[0]!.inputSchema, { type: "object", properties: { store: { type: "string" }, since: { type: "string" } }, required: ["store"], additionalProperties: false });
  const { resources, extensions } = client.getServerCapabilities()!;
  assert.deepEqual([resources?.subscribe, extensions?.[EVENTS_EXTENSION_ID]], [true, {}]);

  const any = z.looseObject({});
  const { events } = await client.request({ method: "events/list" }, any) as unknown as ListEventsResult;
  assert.deepEqual(events.map(({ name, delivery }) => [name, delivery]), [["restarted", ["poll", "push", "webhook"]], ["orderPlaced", ["poll"]], ["noted", ["poll"]], ["changes", ["poll"]]]);
  const order = { type: "object", properties: { id: { type: "number" }, store: { type: "string" }, note: { type: "string" } }, required: ["id", "store"] };
  assert.deepEqual(events[1], {
    name: "orderPlaced",
    description: "Orders placed in a store, oldest first.",
    delivery: ["poll"],
    inputSchema: { type: "object", properties: { store: { type: "string" } }, required: ["store"], additionalProperties: false },
    payloadSchema: { ...order, $defs: { Order: order } },
  });

  const poll = async (cursor?: string, { name = "orderPlaced", store = "sf", ...params }: { name?: string; store?: string; arguments?: object; maxEvents?: number } = {}) => {
    const { events, ...rest } = await client.request({ method: "events/poll", params: { name, arguments: name === "orderPlaced" ? { store } : {}, cursor, ...params } }, any) as unknown as PollEventsResult;
    return [events.map(({ eventId, data }) => [eventId, data]), rest.cursor, rest.hasMore];
  };
  for (newest of [null, undefined, ""]) assert.deepEqual(await poll(), [[], "start", false]);
  rows.push({ id: 8, store: "sf" }, { id: 9, store: "la" }, { id: 10, store: "sf" }, { id: 11, store: "sf" });
  newest = 8;
  assert.deepEqual(await poll(), [[], "8", false]);
  assert.deepEqual(await poll("start"), [[["8", { id: 8, store: "sf" }], ["10", { id: 10, store: "sf" }]], "10", true]);
  assert.deepEqual(await poll("8", { maxEvents: 1 }), [[["10", { id: 10, store: "sf" }]], "10", true]);
  assert.deepEqual(await poll("11"), [[], "11", false]);
  const about = { id: "f", mimeType: "text/plain", size: 1, data: btoa("a") };
  assert.deepEqual(await poll(undefined, { name: "noted", arguments: { about } }), [[], "a", false]);
  await assert.rejects(poll(undefined, { name: "noted", arguments: { about: { ...about, data: "?" } } }), { code: -32024, message: /noted did nothing: / });
  assert.deepEqual(await poll("start", { name: "noted" }), [[["1", { id: 1 }], ["a", { id: "a" }]], "a", true]);
  assert.deepEqual((await client.callTool({ name: "orderPlaced", arguments: { store: "sf", since: "8" } })).structuredContent, { orders: [{ id: 10, store: "sf" }, { id: 11, store: "sf" }] });

  assert.deepEqual(await poll(undefined, { name: "changes" }), [[], "2", false]);
  assert.deepEqual(await poll("start", { name: "changes" }), [[["c1", { id: "c1", a: 1 }], ["2", { id: 2, b: 2 }]], "2", true]);
  for (const cursor of [undefined, "8"]) await assert.rejects(poll(cursor, { store: "closed" }), { code: -32024, message: /The store is closed\.$/ });
  rows.unshift({ id: Number.MAX_SAFE_INTEGER + 1, store: "sf" });
  await assert.rejects(poll("start"), { code: -32603, message: /orderPlaced failed\. The app's logs have the cause/ });
});
