import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { setImmediate, setTimeout as pause } from "node:timers/promises";
import { App, ToolError } from "holon-sh";
import { bindApps, createApps, type AppClient, type EndpointBinding, type Untyped } from "holon-sh/runtime";
import { connectClient, environment, openApp, start } from "./helpers.ts";

const shop = new App({ name: "com.example/shop", version: "1.0.0", description: "Orders" });
const placed: string[] = [];
let trouble: Error | undefined;
let reads = 0;
let clearing = false;

/** List the orders of a store. */
const orders = shop.fn.read(({ store }: { store: string }): { ids: string[] } => {
  reads++;
  if (trouble) throw trouble;
  return { ids: placed.filter(id => id.startsWith(store)) };
});

/** Count the orders. */
const total = shop.fn.read((): string => String(placed.length));

/** Place an order. */
const place = shop.fn.write(async ({ id }: { id: string }): Promise<void> => {
  placed.push(id);
  if (id === "sf-lost") throw new Error("no database");
});

/** Clear the orders with a query, which runs when it is awaited, as those of some database clients do. */
const clear = shop.fn.write((): PromiseLike<void> => ({
  then: (done, failed) => {
    clearing = true;
    return pause(20).then(() => { placed.length = 0; }).then(done, failed);
  },
}));

// An app of its own, because a notice of an earlier test's change can come late.
const tally = new App({ name: "com.example/tally", version: "1.0.0", description: "Counts" });
const marks: string[] = [];

/** Add a mark. */
const mark = tally.fn.write(async ({ by }: { by: string }): Promise<void> => void marks.push(by));

/** Count the marks, and add some while counting, later, and while saying how many. */
const recount = tally.fn.read(async (): Promise<{ count: number }> => {
  await mark({ by: "read" });
  void pause(1).then(() => mark({ by: "later" }));
  return { count: marks.length };
}, {
  async content({ count }) {
    await mark({ by: "content" });
    return `${count} marks`;
  },
});

const contract = {
  tools: [
    { name: "orders", inputSchema: { type: "object" }, outputSchema: { type: "object", properties: { ids: { type: "array" } }, required: ["ids"] } },
    { name: "total", inputSchema: { type: "object" } },
    { name: "place", inputSchema: { type: "object" } },
    { name: "mark", inputSchema: { type: "object" } },
    { name: "recount", inputSchema: { type: "object" }, outputSchema: { type: "object", properties: { count: { type: "number" } } } },
  ],
  returns: { total: "value", place: "void", mark: "void" },
  reads: { orders: true, total: true, recount: true },
} as const;
interface Shop extends Omit<Untyped, "inputs" | "outputs"> {
  inputs: { orders: { store: string }; total: {}; place: { id: string }; mark: { by: string }; recount: {} };
  outputs: { orders: { ids: string[] }; total: { result: string }; recount: { count: number } };
  returns: { total: "value"; place: "void"; mark: "void" };
  reads: { orders: true; total: true; recount: true };
}
const identity = { name: "page", version: "1" };

function fresh(t: TestContext) {
  placed.length = 0;
  trouble = undefined;
  reads = 0;
  const stop = new AbortController();
  t.after(() => stop.abort());
  return stop;
}

const bound = (shop: EndpointBinding) => bindApps(identity, { shop: contract }, { shop }).shop as unknown as AppClient<Shop>;

/** A client in the same process as the app, and what it asked for. */
function inProcess(fetch: typeof globalThis.fetch = (input, init) => shop.fetch(new Request(input, init))) {
  const asked: string[] = [];
  const client = bound({ endpoint: "http://shop.localhost/mcp", fetch: (input, init) => {
    if (init?.method === "POST") asked.push(String(new Headers(init.headers).get("mcp-method")));
    return fetch(input, init);
  } });
  return { client, asked };
}

/** Loops over a watch, and keeps what it picks from each answer. */
async function keep<T>(answers: AsyncIterable<T>, seen: unknown[], pick: (answer: T) => unknown = answer => answer) {
  for await (const answer of answers) seen.push(pick(answer));
}

async function until(done: () => boolean, what: string) {
  for (const began = performance.now(); !done(); await setImmediate()) assert.ok(performance.now() - began < 5000, what);
}

test("a loop over a watched read gets each answer that changed, and all watches of a client share one stream", { timeout: 20_000 }, async t => {
  const stop = fresh(t);
  const listens: string[] = [];
  const origin = await start(t, { default: { fetch: (request, options) => {
    if (request.headers.get("mcp-method") === "subscriptions/listen") listens.push(request.url);
    return shop.fetch(request, options);
  } } });
  const client = bound({ endpoint: `${origin}/mcp` });
  assert.ok(!("watch" in client.place));
  const seen: Record<string, unknown[]> = { sf: [], la: [], total: [] };
  const watches = [
    keep(client.orders.watch({ store: "sf" }, stop), seen.sf!, ({ ids }) => ids),
    keep(client.orders.watch({ store: "la" }, stop), seen.la!, ({ ids }) => ids),
    keep(client.total.watch({}, stop), seen.total!),
  ];
  await until(() => Object.values(seen).every(({ length }) => length === 1), "first answers");
  await client.place({ id: "sf-1" });
  await until(() => seen.total!.length === 2 && seen.sf!.length === 2, "a write");
  await assert.rejects(client.place({ id: "sf-lost" }), { code: -32603 });
  await until(() => seen.total!.length === 3 && seen.sf!.length === 3, "a write that failed after it changed something");
  await pause(300);
  placed.push("la-1");
  shop.changed();
  await until(() => seen.total!.length === 4 && seen.la!.length === 2, "changed()");
  assert.deepEqual(seen, { sf: [[], ["sf-1"], ["sf-1", "sf-lost"]], la: [[], ["la-1"]], total: ["0", "1", "2", "3"] });
  assert.equal(listens.length, 1);
  stop.abort();
  await Promise.all(watches);
  for await (const _ of client.orders.watch({ store: "sf" }, { signal: AbortSignal.abort() })) assert.fail();
});

test("an app sends the first notice of a change at once, the last always, and one in a quarter of a second", { timeout: 20_000 }, async t => {
  fresh(t);
  await pause(300);
  const client = await connectClient(t, `${await start(t, { default: shop })}/mcp`);
  const notices: number[] = [];
  client.setNotificationHandler("notifications/resources/updated", ({ params }) => { assert.deepEqual(params.uri, "holon://changes"); notices.push(performance.now()); });
  await client.listen({ resourceSubscriptions: ["holon://changes"] });
  assert.deepEqual((await client.listResources()).resources, []);
  const began = performance.now();
  while (performance.now() - began < 600) {
    place({ id: "sf-1" });
    await pause(5);
  }
  const last = performance.now();
  await pause(400);
  assert.ok(notices[0]! - began < 100, "the first at once");
  assert.ok(notices.at(-1)! > last - 5, "the last always");
  assert.ok(notices.length >= 3 && notices.length <= 5, `${notices.length} notices`);
  await client.callTool({ name: "orders", arguments: { store: "sf" } });
  await pause(300);
  assert.ok(notices.length <= 5, "a read tells nobody");

  const before = notices.length;
  const cleared = client.callTool({ name: "clear", arguments: {} });
  await until(() => clearing, "a query that began");
  assert.equal(notices.length, before, "a query that has not ended");
  await cleared;
  assert.equal(placed.length, 0);
  await until(() => notices.length === before + 1, "a query that ended");

  placed.push("sf-1");
  const unsent = clear();
  await pause(50);
  assert.equal(placed.length, 1, "a query that nothing awaits");
  await unsent;
  assert.equal(placed.length, 0);
});

test("a read that writes does not wake its own watch", { timeout: 20_000 }, async t => {
  const { signal } = fresh(t);
  const { client } = inProcess((input, init) => tally.fetch(new Request(input, init)));
  const watched = client.recount.watch({}, { signal })[Symbol.asyncIterator]();
  assert.deepEqual((await watched.next()).value, { count: 1 });
  const next = watched.next();
  await pause(600);
  assert.deepEqual(marks.toSorted(), ["content", "later", "read"]);
  await client.mark({ by: "caller" });
  assert.deepEqual((await next).value, { count: 5 });
});

test("a refusal ends a watch and a failure does not, also before the first answer", { timeout: 20_000 }, async t => {
  t.mock.method(console, "error", () => {});
  const stop = fresh(t);
  const { client } = inProcess();
  trouble = new Error("no database");
  const seen: unknown[] = [];
  const watch = keep(client.orders.watch({ store: "sf" }, stop), seen, ({ ids }) => ids);
  await until(() => reads === 1, "a first read that fails");
  trouble = undefined;
  await until(() => seen.length === 1, "the first answer");
  trouble = new Error("no database");
  shop.changed();
  const before = reads;
  await until(() => reads === before + 2, "a second try");
  trouble = undefined;
  placed.push("sf-1");
  await until(() => seen.length === 2, "the answer after the failure");
  trouble = new ToolError("You left this store.", { data: { code: "forbidden" } });
  shop.changed();
  await assert.rejects(watch, { name: "ToolCallError", data: { code: "forbidden" } });

  trouble = undefined;
  await assert.rejects((async () => { for await (const _ of client.orders.watch({ store: "sf" })) throw new RangeError("cannot draw this"); })(), RangeError);
  const left = reads;
  shop.changed();
  await pause(300);
  assert.equal(reads, left, "nothing reads for a loop that was left");
  const { client: refused } = inProcess(async () => new Response(null, { status: 403 }));
  await assert.rejects(keep(refused.orders.watch({ store: "sf" }, stop), seen), { status: 403 });
});

test("a watch reads again after each reconnect and once a minute, and goes on while its app is away", { timeout: 20_000 }, async t => {
  const stop = fresh(t);
  let away = false;
  const leaving = new AbortController();
  const { client, asked } = inProcess(async (input, init) => {
    if (away) throw new TypeError("fetch failed");
    return shop.fetch(new Request(input, { ...init, signal: leaving.signal.aborted ? null : leaving.signal }));
  });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const seen: unknown[] = [];
  void keep(client.orders.watch({ store: "sf" }, stop), seen, ({ ids }) => ids);
  await until(() => seen.length === 1, "the first answer");

  placed.push("sf-1");
  await setImmediate();
  t.mock.timers.tick(59_999);
  for (let turn = 0; turn < 50; turn++) await setImmediate();
  assert.equal(seen.length, 1);
  t.mock.timers.tick(1);
  await until(() => seen.length === 2, "the answer after a minute");

  away = true;
  leaving.abort();
  for (let turn = 0; turn < 50; turn++) await setImmediate();
  placed.push("sf-2");
  t.mock.timers.tick(500);
  for (let turn = 0; turn < 50; turn++) await setImmediate();
  away = false;
  const listens = asked.filter(method => method === "subscriptions/listen").length;
  for (let waited = 0; seen.length < 3 && waited < 10; waited++) {
    t.mock.timers.tick(500);
    for (let turn = 0; turn < 50; turn++) await setImmediate();
  }
  assert.deepEqual(seen, [[], ["sf-1"], ["sf-1", "sf-2"]]);
  assert.equal(asked.filter(method => method === "subscriptions/listen").length, listens + 1);
});

const board = new App({ name: "com.example/board", version: "1.0.0", description: "A board" });
const { shop: dependency, withSubject } = createApps({ name: "board", version: "1" }, { shop: contract });
const shown: string[] = [];
let opened: Promise<void>[] = [];

/** Open the board. */
const open = board.fn.read(async (): Promise<void> => {
  opened = [
    assert.rejects(keep(dependency.total.watch(), shown, count => `caller ${count}`), /after its request has ended without withSubject/),
    keep(withSubject().shop.total.watch({}, { signal: AbortSignal.timeout(2000) }), shown, count => `app ${count}`),
  ];
  await until(() => shown.length === 2, "the first answers");
});

test("in an app a watch ends with the request it was made for, and one for the app itself goes on", { timeout: 20_000 }, async t => {
  fresh(t);
  const served = await openApp(t, shop);
  environment(t, { SHOP_MCP_URL: served.url });
  const client = await openApp(t, board, { principal: { subject: "ada" } });
  await client.call(open);
  await opened[0];
  assert.deepEqual(shown.toSorted(), ["app 0", "caller 0"]);
  place({ id: "sf-1" });
  await until(() => shown.length === 3, "a change");
  assert.equal(shown[2], "app 1");
  await opened[1];
});
