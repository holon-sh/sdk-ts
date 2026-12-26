import { test } from "node:test";
import assert from "node:assert/strict";
import { App, ToolError, type Context, type Cursor } from "holon-sh/app";
import { connectClient, start } from "./helpers.ts";

interface Order { id: number; store: string; note?: string }

const about = { name: "com.example/shop", version: "1.0.0", description: "Orders" };
const shop = new App(about);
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
const noted = shop.fn.read(({ since }: { /** The last note read. */ since?: Cursor } = {}): { id: string | number }[] => (since ? [] : [{ id: 1 }, { id: "a" }]), { now: () => "a" });

/** List the stores. */
const stores = shop.fn.read((_ctx: Context): { stores: string[] } => ({ stores: ["sf"] }), { task: true });

const NOW = "sh.holon/now";

test("an event source is a read with now, which a call can ask for its position instead of its rows", { timeout: 10_000 }, async t => {
  t.mock.method(console, "error", () => {});
  const client = await connectClient(t, `${await start(t, { default: shop })}/mcp`);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name, _meta }) => [name, _meta?.["sh.holon/fn"]]), [
    ["orderPlaced", { effect: "read", output: "object", confirm: false, now: true }],
    ["noted", { effect: "read", output: "value", confirm: false, now: true }],
    ["stores", { effect: "read", output: "object", confirm: false, task: true }],
  ]);
  assert.deepEqual(tools[0]!.inputSchema, { type: "object", properties: { store: { type: "string" }, since: { type: "string", description: "The id of the last row the caller has" } }, required: ["store"], additionalProperties: false });
  assert.equal(client.getServerCapabilities()?.resources?.subscribe, true);

  const ask = (name: string, args: Record<string, unknown>, _meta?: Record<string, unknown>) => client.callTool({ name, arguments: args, _meta });
  const position = async (store = "sf") => {
    const { content, structuredContent, _meta, isError } = await ask("orderPlaced", { store }, { [NOW]: true });
    assert.deepEqual([content, structuredContent, isError], [[], { orders: [] }, undefined]);
    return _meta?.[NOW];
  };
  assert.deepEqual(await position(), { position: null });
  rows.push({ id: 8, store: "sf" }, { id: 9, store: "la" }, { id: 10, store: "sf" }, { id: 11, store: "sf" });
  newest = 8;
  assert.deepEqual(await position(), { position: "8" });
  newest = "8-a";
  assert.deepEqual(await position(), { position: "8-a" });
  assert.deepEqual((await ask("orderPlaced", { store: "sf", since: "8" })).structuredContent, { orders: [{ id: 10, store: "sf" }, { id: 11, store: "sf" }] });

  assert.deepEqual((await ask("noted", {}, { [NOW]: true }))._meta?.[NOW], { position: "a" });
  assert.deepEqual((await ask("noted", {})).structuredContent, { result: [{ id: 1 }, { id: "a" }] });
  assert.deepEqual(tools[1]!.inputSchema.properties, { since: { type: "string", description: "The last note read." } });

  const refused = await ask("orderPlaced", { store: "closed" }, { [NOW]: true });
  assert.deepEqual([refused.isError, refused.content, refused._meta?.["sh.holon/failed"]], [true, [{ type: "text", text: "The store is closed." }], undefined]);
  for (newest of [undefined, "", 1.5, {}]) {
    const failed = await ask("orderPlaced", { store: "sf" }, { [NOW]: true });
    assert.deepEqual([failed.isError, failed._meta?.["sh.holon/failed"]], [true, true]);
  }
  const plain = await ask("stores", {}, { [NOW]: true });
  assert.deepEqual([plain.isError, plain.content], [true, [{ type: "text", text: "stores is not an event source, so it did nothing." }]]);
  rows.unshift({ id: Number.MAX_SAFE_INTEGER + 1, store: "sf" });
  assert.equal((await ask("orderPlaced", { store: "sf" }))._meta?.["sh.holon/failed"], true);
});
