import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Client, InMemoryTransport, type AuthInfo, type ClientCapabilities } from "@modelcontextprotocol/client";
import { CLIENT_CAPABILITIES_META_KEY, createMcpHandler, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { App, ask, context, getContext, newTaskId, ToolError, type Format, type Integer, type Json, type Maximum, type Minimum, type Pattern, type TaskId, type TaskState } from "holon-sh";
import { createPage } from "holon-sh/page";
import { bindApps } from "holon-sh/runtime";
import { testApp } from "holon-sh/testing";
import { app as wiping, state } from "./fixtures/wipe.ts";
import { connectClient, environment, openApp, start, temporary } from "./helpers.ts";

type Cents = number & Integer & Minimum<0>;

interface Order {
  /** Order identifier. */
  id: string;
  item: string;
  totalCents: Cents;
  placedAt: Date;
}

interface StoredOrder extends Order {
  owner: string;
  passwordHash: string;
  ledger: bigint;
}

const about = { name: "com.example/orders", version: "0.1.0", description: "Customer orders" };
const mcpHeaders = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const lamp = { id: "ada-1", item: "a desk lamp", totalCents: 4500, placedAt: new Date("2026-01-15T10:00:00.000Z") };
const orders = new Map<string, StoredOrder>();

function own(id: string): StoredOrder {
  const order = orders.get(id);
  if (order?.owner !== context().principal?.subject || !order) throw new ToolError(`You have no order ${id}.`, { data: { code: "not_found" } });
  return order;
}

const shop = new App(about);

/** List the caller's open orders. */
const mine = shop.fn.read(
  ({ limit = 20 }: { /** How many to return. */ limit?: number & Integer & Maximum<50> } = {}): { orders: Order[] } => ({
    orders: [...orders.values()].filter(({ owner }) => owner === context().principal?.subject).slice(0, limit),
  }),
  { content: ({ orders }) => `first placed ${orders.shift()?.placedAt.slice(0, 10)}` },
);

/** Look up one order. */
const lookup = shop.fn.read(({ id }: { id: string }): { found: true; order: Order } | { found: false; id: string } => {
  const order = orders.get(id);
  return order && order.owner === context().principal?.subject ? { found: true, order } : { found: false, id };
});

/** Place a new order. */
const create = shop.fn.write((
  { item, totalCents }: {
    item: string;
    totalCents: Cents & Minimum<1> & Maximum<10_000>;
    country: string & Pattern<"^[A-Z]{2}$">;
    receipt?: (string & Format<"email">) | null;
    meta?: Record<string, Json[]>;
  },
): { order: Order; from: string | null } => {
  const { principal, caller } = context();
  const order = { ...lamp, id: "ada-2", item, totalCents, owner: principal?.subject ?? "", passwordHash: "hash", ledger: 1n };
  orders.set(order.id, order);
  return { order, from: caller?.app ?? null };
});

/** Cancel one of the caller's orders. */
const remove = shop.fn(({ id }: { id: string }): { removed: string } => {
  orders.delete(own(id).id);
  return { removed: id };
}, {
  title: "Cancel order",
  confirm: ({ id }) => `Cancel the order for ${own(id).item}?`,
});

/** Clear the read cache. */
const clearCache = shop.fn.write((): { cleared: number } => ({ cleared: 7 }), { idempotent: true });

/** Say who is calling. */
const whoami = shop.fn.read(async (): Promise<string | undefined> => context().principal?.subject);

const recorded: () => void = () => orders.size;
/** Record a visit. */
const visit = shop.fn(recorded, { destructive: false });

/** Fail without saying why. */
const crash = shop.fn.read((): { ok: boolean } => {
  throw new Error("SELECT key FROM credentials\nforged line", { cause: new Error("no database", { cause: { code: "28P01" } }) });
});

/** Say what the caller's token is. */
const token = shop.fn.read((): string => `token: ${context().mcp.http?.authInfo?.token}`);

test("an app's functions are MCP tools that their types describe", async t => {
  const logged = t.mock.method(console, "error", () => {});
  for (const owner of ["ada", "eve"]) orders.set(`${owner}-1`, { ...lamp, id: `${owner}-1`, owner, passwordHash: "hash", ledger: 1n });
  const ada = await openApp(t, shop, { principal: { subject: "ada" }, caller: { session: "s1", app: "web" } });
  await assert.rejects(testApp(shop, { caller: { session: "dev", app: "web" } }), /Caller session must be a non-reserved/);
  const eve = await openApp(t, shop, { principal: { subject: "eve" } });
  const anonymous = await openApp(t, shop);

  const tools = Object.fromEntries((await ada.tools.list()).map(tool => [tool.name, tool]));
  const order = {
    type: "object",
    properties: {
      id: { description: "Order identifier.", type: "string" },
      item: { type: "string" },
      totalCents: { type: "integer", minimum: 0 },
      placedAt: { type: "string", format: "date-time" },
    },
    required: ["id", "item", "totalCents", "placedAt"],
  };
  assert.deepEqual(tools.mine!.inputSchema, {
    type: "object",
    properties: { limit: { description: "How many to return.", type: "integer", maximum: 50 } },
    additionalProperties: false,
  });
  assert.deepEqual(tools.mine!.outputSchema, {
    type: "object",
    properties: { orders: { type: "array", items: { $ref: "#/$defs/Order" } } },
    required: ["orders"],
    $defs: { Order: order },
  });
  assert.deepEqual(tools.create!.inputSchema.properties, {
    item: { type: "string" },
    totalCents: { type: "integer", minimum: 1, maximum: 10_000 },
    country: { type: "string", pattern: "^[A-Z]{2}$" },
    receipt: { anyOf: [{ type: "null" }, { type: "string", format: "email" }] },
    meta: { type: "object", properties: {}, additionalProperties: { type: "array", items: {} } },
  });
  for (const [name, description, hints] of [
    ["mine", "List the caller's open orders.", { readOnlyHint: true }],
    ["whoami", "Say who is calling.", { readOnlyHint: true }],
    ["visit", "Record a visit.", { readOnlyHint: false, destructiveHint: false }],
    ["remove", "Cancel one of the caller's orders.", { readOnlyHint: false, destructiveHint: true }],
    ["clearCache", "Clear the read cache.", { readOnlyHint: false, destructiveHint: true, idempotentHint: true }],
  ] as const) {
    assert.deepEqual([tools[name]!.description, tools[name]!.annotations, tools[name]!._meta], [description, hints, undefined], name);
  }
  assert.deepEqual(tools.visit!.outputSchema, { type: "object", properties: { result: { type: "null" } }, required: ["result"] });
  assert.equal(tools.remove!.title, "Cancel order");

  const sent = { ...lamp, placedAt: "2026-01-15T10:00:00.000Z" };
  assert.deepEqual(await ada.call(mine), { orders: [sent] });
  assert.partialDeepStrictEqual(await ada.tools.call({ name: "mine", arguments: {} }), { content: [{ type: "text", text: "first placed 2026-01-15" }] });
  assert.deepEqual(await ada.call(lookup, { id: "ada-1" }), { found: true, order: sent });
  assert.partialDeepStrictEqual(await ada.tools.call({ name: "lookup", arguments: { id: "eve-1" } }), {
    structuredContent: { found: false, id: "eve-1" },
    content: [{ type: "text", text: '{"found":false,"id":"eve-1"}' }],
  });
  assert.equal(await ada.call(visit), undefined);

  const notebook = { item: "a notebook", totalCents: 1200, country: "US" };
  for (const [wrong, argument] of [
    [{ ...notebook, totalCents: 0 }, "totalCents: 0 is less than 1."],
    [{ ...notebook, totalCents: 12.5 }, 'totalCents: Instance type "number" is invalid. Expected "integer".'],
    [{ ...notebook, country: "usa" }, "country: String does not match pattern."],
    [{ ...notebook, receipt: "not an email" }, 'receipt: Instance does not match any subschemas.; receipt: Instance type "string" is invalid. Expected "null".; receipt: String does not match format "email".'],
    [{ ...notebook, meta: { gift: true } }, 'meta/gift: Instance type "boolean" is invalid. Expected "array".'],
    [{ item: "a notebook", totalCents: 1200, "größe/~1 x": true }, 'Instance does not have required property "country".; Unexpected argument "größe/~1 x"'],
  ] as const) {
    await assert.rejects(ada.call(create, wrong as typeof notebook), { text: `Input validation error: Invalid arguments for tool create: ${argument}` });
  }
  assert.deepEqual(await ada.call(create, { ...notebook, receipt: "ada@example.com", meta: { tags: ["paper", 2, null] } }), {
    order: { ...sent, id: "ada-2", item: "a notebook", totalCents: 1200 },
    from: "web",
  });
  await assert.rejects(ada.call(clearCache, { dryRun: true } as never), /Unexpected argument "dryRun"$/);
  assert.deepEqual(await ada.call(clearCache), { cleared: 7 });

  await assert.rejects(eve.call(remove, { id: "ada-1" }), { name: "ToolCallError", text: "You have no order ada-1.", data: { code: "not_found" } });
  await assert.rejects(ada.call(remove, { id: "ada-1" }, { confirm: "Cancel everything?" }), /expected to ask "Cancel everything\?", and asked "Cancel the order for a desk lamp\?"/);
  await assert.rejects(ada.call(clearCache, {}, { confirm: "Sure?" }), /did not ask/);
  assert.deepEqual(await ada.call(remove, { id: "ada-1" }, { confirm: "Cancel the order for a desk lamp?" }), { removed: "ada-1" });

  await assert.rejects(ada.call(crash), ({ message }: Error) => {
    const reference = /^crash failed\. The app's logs have the cause, under ([0-9a-f-]{36})\.$/.exec(message)?.[1];
    const [first, ...rest] = String(logged.mock.calls.at(-1)!.arguments[0]).split("\n");
    assert.equal(first, `crash failed (${reference})`);
    assert.ok(rest.every(line => line.startsWith("  ")), rest.join("\n"));
    assert.match(rest.join("\n"), /SELECT key FROM credentials[^]+app\.test\.ts:\d+[^]+no database[^]+28P01/);
    return true;
  });

  const elsewhere: typeof fetch = (input, init) => shop.fetch(new Request(input, init), { authInfo: { token: "secret", clientId: "web", scopes: [] } });
  const { hosted } = bindApps(about, { hosted: null }, { hosted: { endpoint: "http://shop.test/mcp", fetch: elsewhere } });
  assert.partialDeepStrictEqual(await hosted.tools.call({ name: "token", arguments: {} }), { structuredContent: { result: "token: " }, content: [{ text: "token: " }] });

  assert.equal(await eve.call(whoami), "eve");
  await eve.close();
  await eve[Symbol.asyncDispose]();
  assert.equal(await ada.call(whoami), "ada");
  assert.equal(await anonymous.call(whoami), undefined);
});

interface Public { id: string; name: string }
interface Detailed { id: string; email?: string }

const row = { id: "u1", name: "Ada", email: "ada@example.com" };

const strange = new App(about);
const circular: Record<string, Json> = {};
circular.value = circular;

/** NaN is not JSON. */
const nan = strange.fn.read((): number | null => Number.NaN);
/** Infinity is not JSON. */
const infinite = strange.fn.read((): { value: number | null } => ({ value: Number.POSITIVE_INFINITY }));
/** An invalid date has no ISO form. */
const invalidDate = strange.fn.read((): { value: Date | null } => ({ value: new Date("never") }));
/** A hole is not JSON. */
const hole = strange.fn.read((): Json => [undefined as never]);
/** A cycle has no end. */
const cycle = strange.fn.read((): Json => circular);
/** The row fits both types, and each hides another field. */
const ambiguous = strange.fn.read((): (Public | Detailed)[] => [row]);
/** The same row, in one type of another union. */
const nested = strange.fn.read((): { value: { row: Public | Detailed } | null } => ({ value: { row } }));
/** The type is not what the code returns. */
const wrong = strange.fn.read((): { value: number } => ({ value: "SELECT" as never }));
/** Its content is no MCP content block. */
const told = strange.fn.read((): { ok: boolean } => ({ ok: true }), { content: () => [{ type: "txt" } as never] });
/** Its data is not JSON. */
const unsent = strange.fn.read((): void => { throw new ToolError("SELECT", { data: { id: 1n } }); });
/** The row is one type exactly. */
const exact = strange.fn.read((): { row: Detailed } | { row: Public } => ({ row: { id: "u1", name: "Ada" } }));
/** The row fits both types, and either sends the same of it. */
const alike = strange.fn.read((): { value: { id: string } | Detailed } => ({ value: { id: "u1", secret: "SELECT" } as { id: string } }));
/** A list is not an object without the fields it could have. */
const list = strange.fn.read((): { id: string }[] | { error?: string } => [row], { content: rows => JSON.stringify(rows) });
/** One type names all that the other does, and neither names the total or every column. */
const paged = strange.fn.read((): { items: { id: string }[] } | { items: Public[]; next: string } => ({ items: [row], next: "2", total: 9 } as { items: Public[] }));
/** The types differ only within the row. */
const deeper = strange.fn.read((): { row: { id: string } } | { row: Public } => ({ row }));
/** The branch the value rules out would be ambiguous. */
const ruledOut = strange.fn.read((): { kind: "row"; value: { id: string } } | { kind: "either"; value: Public | Detailed } => ({ kind: "row", value: row }));
/** A Date beside an object stays a Date. */
const when = strange.fn.read((): { at: Date | { label?: string } } => ({ at: new Date("2026-01-15T10:00:00.000Z") }));

test("a result is what its type declares, or a failure that says nothing of it", async t => {
  const logged = t.mock.method(console, "error", () => {});
  const { call, tools } = await openApp(t, strange);

  for (const failing of [nan, infinite, invalidDate, hole, cycle, ambiguous, nested, wrong, told, unsent]) {
    await assert.rejects(call(failing), { code: -32603, message: /^\w+ failed\. The app's logs have the cause, under [0-9a-f-]{36}\.$/ }, failing.name);
  }
  const reasons = logged.mock.calls.map(({ arguments: [line] }) => String(line));
  assert.ok(reasons.some(line => line.includes('Error: wrong returned a value its signature does not describe: value: Instance type "string" is invalid. Expected "number".\n')), reasons.join("\n"));
  assert.deepEqual(await call(exact), { row: { id: "u1", name: "Ada" } });
  assert.deepEqual(await call(alike), { value: { id: "u1" } });
  assert.deepEqual(await call(list), [{ id: "u1" }]);
  assert.partialDeepStrictEqual(await tools.call({ name: "list", arguments: {} }), { structuredContent: { result: [{ id: "u1" }] }, content: [{ text: '[{"id":"u1"}]' }] });
  assert.deepEqual(await call(paged), { items: [{ id: "u1", name: "Ada" }], next: "2" });
  assert.deepEqual(await call(deeper), { row: { id: "u1", name: "Ada" } });
  assert.deepEqual(await call(ruledOut), { kind: "row", value: { id: "u1" } });
  assert.deepEqual(await call(when), { at: "2026-01-15T10:00:00.000Z" });
});

test("a confirmation is spent only on the call that was confirmed, by who confirmed it", async t => {
  const principal = { subject: "ada" };
  const caller = { session: "s1", app: "web" };
  const ada = await openApp(t, wiping, { principal, caller });
  const again: typeof import("./fixtures/wipe.ts") = await import(`${import.meta.resolve("./fixtures/wipe.ts")}?again`);
  const elsewhere = await openApp(t, again.app, { principal, caller });

  const call = { name: "wipe", arguments: { table: "users", rows: { from: 1, to: 2 } } };
  const { requestState } = await ada.tools.call(call) as { requestState?: string };
  const accepted = { ...call, requestState, inputResponses: { confirm: { action: "accept" as const } } };
  const asksAgain = async (what: string, client: Pick<typeof ada, "tools">, request: typeof accepted) =>
    assert.partialDeepStrictEqual(await client.tools.call(request), { resultType: "input_required" }, what);

  for (const [what, options] of [
    ["another person", { principal: { subject: "eve" }, caller }],
    ["another issuer", { principal: { ...principal, issuer: "https://other.test" }, caller }],
    ["another client", { principal: { ...principal, clientId: "other" }, caller }],
    ["another actor", { principal: { ...principal, actor: { sub: "scheduler" } }, caller }],
    ["another session", { principal, caller: { ...caller, session: "s2" } }],
    ["another app", { principal, caller: { ...caller, app: "other" } }],
  ] as const) {
    await asksAgain(what, await openApp(t, wiping, options), accepted);
  }
  await asksAgain("another server of the app", elsewhere, accepted);
  const receipt = await ada.tools.call({ name: "pay", arguments: {} }) as { requestState?: string };
  assert.partialDeepStrictEqual(await ada.tools.call({ name: "pay", arguments: {}, requestState: receipt.requestState }), { content: [{ text: "paid" }] });
  await asksAgain("the state of a tool in setup", ada, { ...accepted, requestState: receipt.requestState });
  for (const forged of [requestState, "paid"]) await assert.rejects(ada.tools.call({ name: "pay", arguments: {}, requestState: forged }), /Invalid or expired requestState/);
  await asksAgain("an answer nobody asked for", ada, { ...accepted, requestState: undefined });
  await asksAgain("other arguments", ada, { ...accepted, arguments: { ...call.arguments, table: "orders" } });
  await asksAgain("another function", ada, { ...accepted, name: "purge" });
  state.question = "Really?";
  await asksAgain("another question", ada, accepted);
  assert.partialDeepStrictEqual(await ada.tools.call({ ...accepted, inputResponses: { confirm: { action: "decline" } } }), { isError: true }, "a refusal of the earlier question");
  for (const blank of [{ question: " " }, { question: "Go ahead?", typed: " " }]) {
    Object.assign(state, blank);
    await assert.rejects(ada.tools.call(call), { code: -32603 }, JSON.stringify(blank));
  }
  Object.assign(state, { question: "Go ahead?", typed: "users" });
  await asksAgain("a question that now wants text typed", ada, accepted);
  state.typed = undefined;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 601_000 });
  await asksAgain("an expired question", ada, accepted);
  t.mock.timers.reset();
  for (const confirm of [{ action: "decline" }, { action: "cancel" }, { action: "accept", content: { sure: false } }, { action: "accept", content: "no" as never }] as const) {
    assert.partialDeepStrictEqual(await ada.tools.call({ ...accepted, inputResponses: { confirm } }), { isError: true }, JSON.stringify(confirm));
  }
  const host = async (mode: "auto" | "legacy", capabilities: ClientCapabilities, extra: object = {}) => {
    const [near, far] = InMemoryTransport.createLinkedPair();
    serveStdio(wiping.createServer, { transport: far });
    const client = new Client({ name: "host", version: "1.0.0" }, { capabilities, versionNegotiation: { mode } });
    if (capabilities.elicitation) client.setRequestHandler("elicitation/create", () => ({ action: "accept", content: {} }));
    await client.connect(near);
    return client.callTool({ ...call, ...extra }, { allowInputRequired: true });
  };
  const asked = await host("auto", { elicitation: {} }) as { requestState?: string };
  const answered = { requestState: asked.requestState, inputResponses: accepted.inputResponses };
  const refused = (text: string) => ({ isError: true, content: [{ text }] });
  const cannot = refused("wipe asks its caller to confirm first, which this client cannot do.");
  for (const [what, mode, capabilities, extra, expected] of [
    ["an accept from a client that cannot be asked", "auto", {}, answered, { structuredContent: { wiped: "users" } }],
    ["content nobody asked for, from a client that cannot be asked", "auto", {}, { ...answered, inputResponses: { confirm: { action: "accept", content: { sure: true } } } }, refused("wipe was not confirmed, so it did nothing.")],
    ["no elicitation", "auto", {}, {}, cannot],
    ["elicitation by url only", "auto", { elicitation: { url: {} } }, {}, cannot],
    ["an older client whose call claims what its handshake did not", "legacy", {}, { _meta: { [CLIENT_CAPABILITIES_META_KEY]: { elicitation: {} } } }, cannot],
    ["an older client whose call denies what its handshake declared", "legacy", { elicitation: {} }, { _meta: { [CLIENT_CAPABILITIES_META_KEY]: {} } }, { structuredContent: { wiped: "users" } }],
  ] as const) assert.partialDeepStrictEqual(await host(mode, capabilities, extra), expected, what);
  assert.deepEqual(state.wiped.splice(0), ["users by undefined", "users by undefined"]);
  assert.partialDeepStrictEqual(await ada.tools.call({ ...accepted, arguments: { rows: { to: 2, from: 1 }, table: "users" } }), { structuredContent: { wiped: "users" } });
  assert.deepEqual(state.wiped, ["users by ada"]);
});

const vault = new App(about);
let asking: string | null = "Unlock the vault?";
let unlocked = 0;
/** Unlock the vault. */
const unlock = vault.fn.write((): void => void unlocked++, { confirm: () => asking && ask(asking, { typed: "unlock" }) });
/** Forget what to ask. */
const forget = vault.fn.write((): void => void unlocked++, { confirm: (() => {}) as never });

test("a caller accepts by typing the text asked for, and is asked nothing when confirm returns null", async t => {
  t.mock.method(console, "error", () => {});
  const { call, tools } = await openApp(t, vault);
  const asked = await tools.call({ name: "unlock", arguments: {} }) as { requestState?: string };
  assert.partialDeepStrictEqual(asked, {
    inputRequests: { confirm: { params: { message: "Unlock the vault?", requestedSchema: { properties: { confirmation: { type: "string", title: "Type unlock to confirm" } }, required: ["confirmation"] } } } },
  });
  for (const typed of [undefined, "Unlock"]) await assert.rejects(call(unlock, {}, { confirm: "Unlock the vault?", typed }), /unlock was not confirmed, so it did nothing\. Type unlock to confirm\.$/);
  await assert.rejects(call(forget), /failed\. The app's logs have the cause/);
  assert.equal(unlocked, 0);
  await call(unlock, {}, { confirm: "Unlock the vault?", typed: "unlock" });
  asking = null;
  for (const action of ["decline", "cancel"] as const) {
    assert.partialDeepStrictEqual(await tools.call({ name: "unlock", arguments: {}, requestState: asked.requestState, inputResponses: { confirm: { action } } }), { isError: true }, action);
  }
  assert.equal(unlocked, 1);
  await call(unlock);
  assert.equal(unlocked, 2);
});

const shelf = new App(about);
const changed: string[] = [];
let left: Promise<void> | undefined;
let rounds = 20_000;
const raise = () => reprice();
const throwAway = () => discard();
const look = () => peek();

/** Change a price. */
const reprice = shelf.fn.write((): void => void changed.push("price"));
/** Discard everything. */
const discard = shelf.fn.write((): void => void changed.push("everything"));
/** Read a price. */
const priceOf = shelf.fn.read((): { cents: number } => ({ cents: 450 }));
/** Call one function too many. */
const peek = shelf.fn.read(async (): Promise<void> => {
  await setTimeout(1);
  for (const each of [priceOf, reprice]) each();
});
/** Withdraw an item. */
const withdraw = shelf.fn.write((): void => void changed.push("item"), {
  async confirm() {
    raise();
    return "Withdraw?";
  },
});
/** Go before the work is done. */
const leave = shelf.fn.read(async (): Promise<void> => {
  left = setTimeout(1).then(raise);
  throw new Error("gone");
});
/** Leave work behind. */
const watch = shelf.fn.read((): void => void leave().catch(() => {}));
/** Call itself until there is nothing left. */
const drain: () => Promise<void> = shelf.fn.read(async (): Promise<void> => {
  await undefined;
  if (rounds--) void drain();
  else left = setTimeout(1).then(raise);
});
/** Wait for work that another function left behind. */
const wait = shelf.fn.read(async (): Promise<void> => { watch(); await left; });
/** Start only when awaited. */
const query = shelf.fn.read((): PromiseLike<void> => ({ then: (...then) => Promise.resolve().then(raise).then(...then) }));
/** Hide a refusal. */
const hide = shelf.fn.read((): void => { try { raise(); } catch {} });
/** Call a function that calls one too many. */
const outer = shelf.fn.write(async (): Promise<void> => look());
/** Change something while saying what was read. */
const show = shelf.fn.read((): { ok: boolean } => ({ ok: true }), {
  async content() {
    raise();
    return "Shown.";
  },
});
/** Change more than was confirmed. */
const tidy = shelf.fn.write((): void => throwAway(), { destructive: false, confirm: () => "Tidy?" });
/** Confirm for the caller. */
const retire = shelf.fn.write((): void => {
  // @ts-expect-error
  withdraw();
});

test("a function calls only functions of its own effect or weaker", async t => {
  const logged = t.mock.method(console, "error", () => {});
  const { call } = await openApp(t, shelf);

  const priceChanged = "is declared read and called reprice, which may be destructive";
  for (const [refused, refusal] of [
    [() => call(peek), `peek ${priceChanged}`],
    [() => call(outer), `peek ${priceChanged}`],
    [() => call(wait), `wait ${priceChanged}`],
    [() => call(withdraw), `withdraw's confirm ${priceChanged}`],
    [() => call(show), `show's content ${priceChanged}`],
    [() => call(query), `query ${priceChanged}`],
    [() => call(tidy, {}, { confirm: "Tidy?" }), "tidy is declared destructive: false and called discard, which may be destructive"],
    [() => call(retire), "withdraw asks its caller first, so it runs only as a tool call"],
  ] as const) {
    await assert.rejects(refused(), /failed\. The app's logs have the cause/, refusal);
    assert.equal(logged.mock.calls[0]!.arguments[0], refusal);
    logged.mock.resetCalls();
  }
  await call(hide);
  assert.deepEqual(logged.mock.calls.map(({ arguments: [line] }) => line), [`hide ${priceChanged}`]);
  await assert.rejects(peek(), { message: `peek ${priceChanged}` });
  assert.deepEqual(changed, []);

  await call(watch);
  await left;
  assert.deepEqual(changed, ["price"]);
  assert.deepEqual(priceOf(), { cents: 450 });
  void drain();
  while (rounds >= 0) await setTimeout(1);
  await left;
  assert.deepEqual(changed, ["price", "price"]);
  const unawaited = `import { App } from ${JSON.stringify(import.meta.resolve("holon-sh"))};
globalThis[Symbol.for("holon.signatures")] = { version: 1, files: { "[eval1]": { go: { description: "Go." } } } };
new App(${JSON.stringify(about)}).fn.write(async () => { throw new Error("no database"); })();`;
  assert.throws(() => execFileSync(process.execPath, ["--input-type=module", "-e", unawaited], { stdio: "pipe" }), /no database/);
});

let stock = 2;
const stockroom = new App(about);
/** Reserve lamps. */
const reserve = stockroom.fn.write(({ quantity }: { quantity: number }): void => {
  if (quantity > stock) throw new ToolError(`Only ${stock} left.`, { data: { left: stock } });
  stock -= quantity;
}, { destructive: false });
/** Clear the stock. */
const clear = stockroom.fn.write((): void => { stock = 0; });
interface Job { job_id: TaskId; state: TaskState }
const job = (): Job => ({ job_id: newTaskId("app_shop"), state: { status: "working" } });
/** Look at a job. */
const findJob = stockroom.fn.read((_: { job_id: TaskId }): Job | null => null);
/** Export stock asynchronously. */
const exportStock = stockroom.task(stockroom.fn.write(job, { destructive: false }), { get: findJob });

const stocked = (["reserve", "clear", "exportStock", "scanStock"] as const).map(name => ({ name, inputSchema: { type: "object" } }));
const bind = ({ bindApps }: typeof import("holon-sh/runtime"), endpoint: string) => bindApps(
  about,
  {
    catalog: {
      tools: stocked,
      tasks: { exportStock: true, scanStock: true },
      annotations: {
        reserve: { readOnlyHint: false, destructiveHint: false },
        clear: { readOnlyHint: false },
        exportStock: { readOnlyHint: false, destructiveHint: false },
        scanStock: { readOnlyHint: true },
      },
    },
    vague: { tools: stocked, annotations: { clear: { readOnlyHint: true, destructiveHint: true }, exportStock: { idempotentHint: true } } },
  },
  { catalog: { endpoint }, vague: { endpoint } },
);
let apps: ReturnType<typeof bind>;
/** The server, which knows no such task, is asked. */
const reached = (asked: Promise<void>): Promise<void> => assert.rejects(asked, { code: -32602 });
const counter = new App(about);
/** Say what an order would be. */
const preview = counter.fn.read(async (): Promise<void> => void (await apps.catalog.tools.call({ name: "reserve", arguments: { quantity: 1 } })));
/** Start an order. */
const begin = counter.fn.read(async (): Promise<void> => void (await apps.catalog.tasks.start({ name: "reserve", arguments: { quantity: 1 } })));
/** Stop a write task from a read. */
const stopFromRead = counter.fn.read(async (): Promise<void> => apps.catalog.exportStock.task(`exportStock:${Date.now()}:exp-1`).cancel());
/** Answer a write task from a read. */
const answerFromRead = counter.fn.read(async (): Promise<void> => apps.catalog.tasks.update(`exportStock:${Date.now()}:exp-1`, {}));
/** Stop a write task via a read-task handle (foreign prefix still checked). */
const stopForeignTask = counter.fn.read(async (): Promise<void> => apps.catalog.scanStock.task(`exportStock:${Date.now()}:exp-1`).cancel());
/** Stop a write task by the id of a read task (never downgrades). */
const stopDowngradedTask = counter.fn.read(async (): Promise<void> => apps.catalog.exportStock.task(`scanStock:${Date.now()}:scan-1`).cancel());
/** Stop a read task by an id that Holon did not make, though it looks like one (reaches the server). */
const stopOpaqueTask = counter.fn.read(async (): Promise<void> => reached(apps.catalog.scanStock.task("job:123:1").cancel()));
/** Stop a task whose annotations omit readOnly/destructive hints (stays destructive). */
const stopAmbiguousTask = counter.fn.write(async (): Promise<void> => apps.vague.tasks.cancel(`exportStock:${Date.now()}:exp-1`), { destructive: false });
/** Stop a read task from a read (allowed). */
const stopReadTask = counter.fn.read(async (): Promise<void> => reached(apps.catalog.scanStock.task(`scanStock:${Date.now()}:scan-1`).cancel()));
/** Stop a non-destructive write task from a non-destructive write (allowed). */
const stopWriteTask = counter.fn.write(async (): Promise<void> => reached(apps.catalog.exportStock.task(`exportStock:${Date.now()}:exp-1`).cancel()), { destructive: false });
/** Stop a destructive task from a non-destructive write (refused). */
const stopDestructiveTask = counter.fn.write(async (): Promise<void> => apps.catalog.tasks.cancel(`clear:${Date.now()}:1`), { destructive: false });
/** Order everything. */
const empty = counter.fn.write(async (): Promise<void> => void (await apps.catalog.clear()), { destructive: false });
/** Order lamps. */
const order = counter.fn.write(async ({ quantity }: { quantity: number }): Promise<void> => void (await apps.catalog.reserve({ quantity })), { destructive: false });
/** Say why each way to order is refused. */
const refusals = counter.fn.read(async (): Promise<{ heard: string[] }> => {
  const heard: string[] = [];
  const hear = ({ message }: Error) => { heard.push(message); };
  await apps.catalog.tools.call({ name: "reserve", arguments: { quantity: 1 } }).catch(hear);
  await apps.catalog.tasks.start({ name: "reserve", arguments: { quantity: 1 } }).catch(hear);
  await apps.catalog.reserve({ quantity: 1 }).catch(hear);
  return { heard };
});
/** Call what does not say that it changes anything. */
const trust = counter.fn.read(async (): Promise<void> => {
  await apps.vague.reserve({ quantity: 1 });
  await apps.vague.clear();
});

test("a function calls only tools and task cancellations of its own effect or weaker", async t => {
  const logged = t.mock.method(console, "error", () => {});
  void [reserve, clear, exportStock];
  const endpoint = `${await start(t, { default: stockroom })}/mcp`;
  const root = temporary(t);
  cpSync(join(import.meta.dirname, "../packages/node"), join(root, "copy"), { recursive: true });
  symlinkSync(join(import.meta.dirname, "../node_modules"), join(root, "node_modules"));
  apps = bind(await import(pathToFileURL(join(root, "copy/dist/runtime.js")).href), endpoint);
  const { call } = await openApp(t, counter);

  for (const [refused, refusal] of [
    [preview, "preview is declared read and called catalog.reserve, which is not read-only"],
    [begin, "begin is declared read and called catalog.reserve, which is not read-only"],
    [stopFromRead, "stopFromRead is declared read and called catalog.exportStock, which is not read-only"],
    [answerFromRead, "answerFromRead is declared read and called catalog.exportStock, which is not read-only"],
    [stopForeignTask, "stopForeignTask is declared read and called catalog.exportStock, which is not read-only"],
    [stopDowngradedTask, "stopDowngradedTask is declared read and called catalog.exportStock, which is not read-only"],
    [stopAmbiguousTask, "stopAmbiguousTask is declared destructive: false and called vague.exportStock, which may be destructive"],
    [stopDestructiveTask, "stopDestructiveTask is declared destructive: false and called catalog.clear, which may be destructive"],
    [empty, "empty is declared destructive: false and called catalog.clear, which may be destructive"],
  ] as const) {
    await assert.rejects(call(refused), /failed\. The app's logs have the cause/, refused.name);
    assert.equal(logged.mock.calls[0]!.arguments[0], refusal);
    logged.mock.resetCalls();
  }
  const why = "refusals is declared read and called catalog.reserve, which is not read-only";
  assert.deepEqual(await call(refusals), { heard: [why, why, why] });
  // Cancelling a read task from a read, and a non-destructive write task from a non-destructive write, both reach the server!
  await call(stopReadTask);
  await call(stopOpaqueTask);
  await call(stopWriteTask);
  assert.equal(stock, 2);
  await call(order, { quantity: 1 });
  assert.equal(stock, 1);
  await call(trust);
  assert.equal(stock, 0);
});

const waiting = Promise.withResolvers<void>();
const aborted = Promise.withResolvers<void>();
let ran = false;
const cancelled = new App(about);
/** Reset everything. */
const reset = cancelled.fn.write((): void => void (ran = true), {
  async confirm() {
    const { signal, mcp } = context();
    if (mcp.mcpReq.inputResponses) {
      waiting.resolve();
      await once(signal, "abort");
      aborted.resolve();
    }
    return "Reset?";
  },
});

test("a cancelled call aborts its function's signal, and a confirmed function that has not started never does", async t => {
  const logged = t.mock.method(console, "error", () => {});
  const client = await openApp(t, cancelled);
  const cancelling = new AbortController();
  const call = client.call(reset, {}, { confirm: "Reset?", signal: cancelling.signal });
  await waiting.promise;
  cancelling.abort();
  await assert.rejects(call);
  await client.tools.list();
  const closing = performance.now();
  await client.close();
  assert.ok(performance.now() - closing < 1000);
  await aborted.promise;
  await setTimeout(100);
  assert.equal(ran, false);
  assert.equal(logged.mock.callCount(), 0);
});

test("an app that cannot run is refused when it is made", async t => {
  // @ts-expect-error
  assert.throws(() => new App({ ...about, page: "./dist" }), /page must be a file URL/);
  assert.throws(() => new App({ ...about, page: new URL("https://example.com/") }), /file: protocol/);
  assert.throws(() => new App({ ...about, setup() { throw new Error("no database"); } }), /no database/);
  assert.throws(() => new App({ ...about, async setup() {} }), /setup cannot be async/);
  assert.throws(() => new App(about).createServer(), /has no functions/);
  await new App({ ...about, extensions: [{ id: "com.example/more", setup() {} }] }).createServer().close();
  const logged = t.mock.method(console, "error", () => {});
  const later = new App({ ...about, handler: { maxRequestBodySize: 99 }, setup(_, { request }) { if (request) throw new Error("no database"); } });
  assert.equal((await later.fetch(new Request("http://app.test/mcp", { method: "POST", headers: mcpHeaders, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' }))).status, 500);
  assert.equal((await later.fetch(new Request("http://app.test/mcp", { method: "POST", headers: mcpHeaders, body: `{"jsonrpc":"2.0","id":1,"method":"tools/list"${" ".repeat(99)}}` }))).status, 413);
  assert.match(String(logged.mock.calls[0]?.arguments[0]), /^com\.example\/orders: Error: no database\n {6}at /);
});

const web = new URL("./fixtures/web", import.meta.url);
const site = new App({
  ...{ ...about, databaseUrl: "postgres://secret" },
  page: web,
  instructions: "Open the page first.",
  extensions: [{ id: "com.example/more", setup() {} }],
  setup(server, { page }) {
    server.registerResource("About", "about://page", {}, (_, { http = {} }) => ({ contents: [{ uri: "about://page", text: `${getContext(http).principal?.subject} is on ${page?.meta.ui.resourceUri}.` }] }));
    server.registerPrompt("greet", {}, ({ http = {} }) => ({ messages: [{ role: "user", content: { type: "text", text: `Greet ${getContext(http).principal?.claims.name}.` } }] }));
  },
});
/** Open the page. */
const open = site.fn.read((): { ok: boolean } => ({ ok: true }), { page: { visibility: ["app"] }, content: () => [{ type: "text", text: "Opened." }] });

test("an app serves the page that its directory, file or Page is, and what setup adds", async t => {
  const { url } = await openApp(t, createMcpHandler(site.createServer), { principal: { subject: "ada", claims: { name: "Ada" } } });
  const ada = await connectClient(t, url);
  assert.partialDeepStrictEqual(await ada.readResource({ uri: "about://page" }), { contents: [{ text: "ada is on ui://page." }] });
  assert.partialDeepStrictEqual(await ada.getPrompt({ name: "greet" }), { messages: [{ content: { text: "Greet Ada." } }] });
  const served = async (app: App) => {
    const origin = await start(t, { default: app });
    const client = await connectClient(t, `${origin}/mcp`);
    return { origin, client, home: await fetch(origin), read: () => client.readResource({ uri: "ui://page" }) };
  };

  const { origin, client, ...directory } = await served(site);
  assert.equal(client.getInstructions(), "Open the page first.");
  assert.deepEqual(client.getServerCapabilities()!.extensions, { "io.modelcontextprotocol/ui": {}, "com.example/more": {} });
  assert.partialDeepStrictEqual(await client.callTool({ name: open.name }), { content: [{ text: "Opened." }] });
  const { tools: [tool] } = await client.listTools();
  assert.deepEqual(tool!._meta!.ui, { resourceUri: "ui://page", visibility: ["app"] });
  const params = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } };
  const greeting = await (await fetch(`${origin}/mcp`, { method: "POST", headers: mcpHeaders, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params }) })).text();
  assert.ok(greeting.includes(`"serverInfo":${JSON.stringify(about)}`), greeting);
  for (const { home, read } of [directory, await served(new App({ ...about, page: new URL(`${web}/index.html`) }))]) {
    assert.equal(await home.text(), "<p>fixture</p>");
    assert.partialDeepStrictEqual(await read(), { contents: [{ mimeType: "text/html;profile=mcp-app", text: "<p>fixture</p>" }] });
  }
  const { home, read } = await served(new App({ ...about, page: createPage(web) }));
  assert.equal(home.status, 404);
  assert.partialDeepStrictEqual(await read(), { contents: [{ text: "<p>fixture</p>" }] });
});

test("an app serves holon-ui dist/mcp for ui://page and dist/web over HTTP even when built after construction", async t => {
  const root = temporary(t);
  const dist = join(root, "dist");
  const app = new App({ ...about, page: new URL("./dist/", pathToFileURL(`${root}/`)) });
  const origin = await start(t, { default: app });
  const client = await connectClient(t, `${origin}/mcp`);

  assert.equal((await fetch(origin)).status, 404);
  await assert.rejects(client.readResource({ uri: "ui://page" }), ({ message }: Error) => /page has not been built/.test(message) && !message.includes(root));

  mkdirSync(join(dist, "mcp"), { recursive: true });
  mkdirSync(join(dist, "web"), { recursive: true });
  writeFileSync(join(dist, "mcp", "index.html"), "<h1>MCP</h1>");
  writeFileSync(join(dist, "web", "index.html"), "<h1>Web</h1>");
  writeFileSync(join(dist, "web", "app.js"), "console.log('web');");
  writeFileSync(join(dist, "sibling.txt"), "outside web");

  assert.partialDeepStrictEqual(await client.readResource({ uri: "ui://page" }), { contents: [{ text: "<h1>MCP</h1>" }] });
  assert.equal(await (await fetch(origin)).text(), "<h1>Web</h1>");
  assert.equal(await (await fetch(`${origin}/app.js`)).text(), "console.log('web');");
  assert.equal((await fetch(`${origin}/sibling.txt`)).status, 404);
});

test("an app reads its one HTML file, not the index.html beside it, when the file's URL has a query or fragment", async t => {
  const root = temporary(t);
  writeFileSync(join(root, "index.html"), "<h1>Index</h1>");
  writeFileSync(join(root, "page.html"), "<h1>Page</h1>");
  for (const name of ["page.html?v=1", "page.html#top"]) {
    const app = new App({ ...about, page: new URL(name, pathToFileURL(`${root}/`)) });
    const client = await connectClient(t, `${await start(t, { default: app })}/mcp`);
    assert.partialDeepStrictEqual(await client.readResource({ uri: "ui://page" }), { contents: [{ text: "<h1>Page</h1>" }] }, name);
  }
});

test("ui://page?<query> proxies to HOLON_PAGE_SOCKET behind MCP auth and middleware without affecting resources/list or bare ui://page", async t => {
  const root = temporary(t);
  mkdirSync(join(root, "dist", "mcp"), { recursive: true });
  writeFileSync(join(root, "dist", "mcp", "index.html"), "<h1>Dev Shell</h1>");

  const socketDir = mkdtempSync("/tmp/hp-");
  const socketPath = join(socketDir, "p.sock");
  const requests: { url: string | undefined; host: string | undefined }[] = [];
  let holdStarted = Promise.withResolvers<void>();
  let holdClosed = Promise.withResolvers<void>();
  const devServer = createServer((req, res) => {
    requests.push({ url: req.url, host: req.headers.host });
    if (req.url === "/view?at=hold") {
      holdStarted.resolve();
      req.on("close", () => holdClosed.resolve());
      return;
    }
    if (req.url === "/view?at=slow") {
      void setTimeout(120).then(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ at: 2, ready: true }));
        }
      });
      return;
    }
    if (req.url === "/view?fail=502") {
      res.writeHead(502, { "content-type": "text/plain" });
      res.end(`upstream failed on ${socketPath}`);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ url: req.url, host: req.headers.host }));
  });
  devServer.listen(socketPath);
  await once(devServer, "listening");
  t.after(async () => {
    devServer.closeAllConnections();
    await new Promise<void>(resolve => devServer.close(() => resolve()));
    rmSync(socketDir, { recursive: true, force: true });
  });

  const app = new App({
    ...about,
    page: new URL("./dist/", pathToFileURL(`${root}/`)),
  });
  const origin = await start(t, { default: app });
  const client = await connectClient(t, `${origin}/mcp`);

  environment(t, { HOLON_PAGE_DEV_URL: "http://unix", HOLON_PAGE_SOCKET: socketPath });

  // resources/list and resources/templates/list stay clean with only ui://page.
  assert.deepEqual((await client.listResources()).resources, [{ uri: "ui://page", name: "Page", mimeType: "text/html;profile=mcp-app" }]);
  assert.deepEqual((await client.listResourceTemplates()).resourceTemplates, []);

  // Bare ui://page continues reading dist/mcp/index.html from disk and never hits the socket.
  assert.partialDeepStrictEqual(await client.readResource({ uri: "ui://page" }), {
    contents: [{ uri: "ui://page", mimeType: "text/html;profile=mcp-app", text: "<h1>Dev Shell</h1>" }],
  });
  assert.equal(requests.length, 0);

  // ui://page?at=, ui://page?send=..., empty query, spaces, and CRLF query encoding.
  for (const [requestedUri, expectedPath] of [
    ["ui://page?at=", "/view?at="],
    ["ui://page?", "/view"],
    ["ui://page?send=hello world", "/view?send=hello+world"],
    ["ui://page?send=hi\r\nHost: evil.com", "/view?send=hi%0D%0AHost%3A+evil.com"],
  ] as const) {
    const result = await client.readResource({ uri: requestedUri });
    assert.partialDeepStrictEqual(result, {
      cacheScope: "private",
      ttlMs: 0,
      contents: [{ uri: requestedUri, mimeType: "application/json", text: JSON.stringify({ url: expectedPath, host: "page" }) }],
    }, requestedUri);
  }

  // Delayed long-poll succeeds without a short timeout, and client abort cancels the Unix-socket request (both modern MCP client and legacy HTTP).
  assert.partialDeepStrictEqual(await client.readResource({ uri: "ui://page?at=slow" }), {
    contents: [{ uri: "ui://page?at=slow", mimeType: "application/json", text: JSON.stringify({ at: 2, ready: true }) }],
  });
  holdStarted = Promise.withResolvers<void>();
  holdClosed = Promise.withResolvers<void>();
  const modernCancel = new AbortController();
  const modernPending = client.readResource({ uri: "ui://page?at=hold" }, { signal: modernCancel.signal });
  await holdStarted.promise;
  modernCancel.abort();
  await assert.rejects(modernPending);
  await holdClosed.promise;

  holdStarted = Promise.withResolvers<void>();
  holdClosed = Promise.withResolvers<void>();
  const legacyCancel = new AbortController();
  const legacyPending = fetch(`${origin}/mcp`, {
    method: "POST",
    headers: mcpHeaders,
    signal: legacyCancel.signal,
    body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "resources/read", params: { uri: "ui://page?at=hold" } }),
  });
  await holdStarted.promise;
  legacyCancel.abort();
  await assert.rejects(legacyPending, { name: "AbortError" });
  await holdClosed.promise;

  // Large >64 KiB _meta payload and JSON-RPC batch request work without HTTP body peeking or Mcp-Method header.
  const parseSseMessages = (body: string) =>
    body.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice("data: ".length)) as { id: number; result?: { contents?: { uri: string; mimeType?: string; text?: string }[] } });

  const largeMetaRes = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: mcpHeaders,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 11,
      method: "resources/read",
      params: { uri: "ui://page?at=big", _meta: { pad: "x".repeat(70_000) } },
    }),
  });
  assert.equal(largeMetaRes.status, 200);
  const [largeMetaMsg] = parseSseMessages(await largeMetaRes.text());
  assert.deepEqual(largeMetaMsg?.result?.contents, [{ uri: "ui://page?at=big", mimeType: "application/json", text: JSON.stringify({ url: "/view?at=big", host: "page" }) }]);

  const batchRes = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: mcpHeaders,
    body: JSON.stringify([
      { jsonrpc: "2.0", id: 12, method: "resources/read", params: { uri: "ui://page" } },
      { jsonrpc: "2.0", id: 13, method: "resources/read", params: { uri: "ui://page?at=batch" } },
    ]),
  });
  assert.equal(batchRes.status, 200);
  const batchById = new Map(parseSseMessages(await batchRes.text()).map(msg => [msg.id, msg.result?.contents]));
  assert.partialDeepStrictEqual(batchById.get(12), [{ uri: "ui://page", mimeType: "text/html;profile=mcp-app", text: "<h1>Dev Shell</h1>" }]);
  assert.deepEqual(batchById.get(13), [{ uri: "ui://page?at=batch", mimeType: "application/json", text: JSON.stringify({ url: "/view?at=batch", host: "page" }) }]);

  // Non-2xx status returns clean -32603 without leaking upstream body or socket path.
  await assert.rejects(
    client.readResource({ uri: "ui://page?fail=502" }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as { code?: number }).code, -32603);
      assert.equal(error.message, "The development page server returned HTTP 502.");
      assert.ok(!error.message.includes(socketPath));
      return true;
    },
  );

  // Auth enforcement: both HTTP-level auth and MCP middleware auth run before the Unix socket is contacted.
  const guarded = new App({
    ...about,
    page: new URL("./dist/", pathToFileURL(`${root}/`)),
    setup(server) {
      server.server.use("resources/read", (request, ctx, next) => {
        if (!getContext(ctx.http ?? {}).principal) throw new ProtocolError(ProtocolErrorCode.InvalidRequest, "Sign in first.");
        return next(request, ctx);
      });
    },
  });
  const httpGuarded = {
    fetch: async (req: Request, options?: { authInfo?: AuthInfo }) => {
      if (req.headers.get("x-test-token") !== "allow") return new Response("Unauthorized", { status: 401 });
      return guarded.fetch(req, options);
    },
  };
  const guardedOrigin = await start(t, { default: httpGuarded });
  const beforeAuthCount = requests.length;
  const httpDenied = await fetch(`${guardedOrigin}/mcp`, {
    method: "POST",
    headers: mcpHeaders,
    body: JSON.stringify({ jsonrpc: "2.0", id: 20, method: "resources/read", params: { uri: "ui://page?at=auth" } }),
  });
  assert.equal(httpDenied.status, 401);
  assert.equal(requests.length, beforeAuthCount);

  const anon = await openApp(t, guarded);
  const anonClient = await connectClient(t, anon.url);
  await assert.rejects(anonClient.readResource({ uri: "ui://page?at=auth" }), { code: -32600, message: "Sign in first." });
  assert.equal(requests.length, beforeAuthCount);

  const signedIn = await openApp(t, guarded, { principal: { subject: "ada" } });
  const signedInClient = await connectClient(t, signedIn.url);
  assert.partialDeepStrictEqual(await signedInClient.readResource({ uri: "ui://page?at=auth" }), {
    contents: [{ uri: "ui://page?at=auth", mimeType: "application/json", text: JSON.stringify({ url: "/view?at=auth", host: "page" }) }],
  });
  assert.equal(requests.length, beforeAuthCount + 1);

  // App without a page configured does not expose ui://page?<query> even when env vars are set.
  const noPage = new App({ ...about, setup(server) { server.registerResource("About", "about://x", {}, () => ({ contents: [{ uri: "about://x", text: "ok" }] })); } });
  const noPageClient = await connectClient(t, `${await start(t, { default: noPage })}/mcp`);
  const beforeNoPage = requests.length;
  await assert.rejects(noPageClient.readResource({ uri: "ui://page?at=0" }), { code: -32602 });
  assert.equal(requests.length, beforeNoPage);

  // Dead/missing socket returns clean -32603 without leaking socket path.
  const deadSocket = join(socketDir, "missing.sock");
  process.env = { ...process.env, HOLON_PAGE_DEV_URL: "http://unix", HOLON_PAGE_SOCKET: deadSocket };
  await assert.rejects(
    client.readResource({ uri: "ui://page?at=dead" }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as { code?: number }).code, -32603);
      assert.equal(error.message, "The development page server is unavailable.");
      assert.ok(!error.message.includes(deadSocket));
      return true;
    },
  );

  // Unset HOLON_PAGE_DEV_URL disables ui://page?<query> while keeping bare ui://page working.
  const beforeUnset = requests.length;
  const withoutDevUrl: NodeJS.ProcessEnv = { ...process.env, HOLON_PAGE_SOCKET: socketPath };
  delete withoutDevUrl.HOLON_PAGE_DEV_URL;
  process.env = withoutDevUrl;
  await assert.rejects(client.readResource({ uri: "ui://page?at=off" }), { code: -32602 });
  assert.equal(requests.length, beforeUnset);
  assert.partialDeepStrictEqual(await client.readResource({ uri: "ui://page" }), {
    contents: [{ uri: "ui://page", mimeType: "text/html;profile=mcp-app", text: "<h1>Dev Shell</h1>" }],
  });

  // Unset HOLON_PAGE_SOCKET also disables ui://page?<query>.
  const withoutSocket: NodeJS.ProcessEnv = { ...process.env, HOLON_PAGE_DEV_URL: "http://unix" };
  delete withoutSocket.HOLON_PAGE_SOCKET;
  process.env = withoutSocket;
  await assert.rejects(client.readResource({ uri: "ui://page?at=off" }), { code: -32602 });
  assert.equal(requests.length, beforeUnset);
});

test("an app reads omitted metadata from the nearest server.json and rejects missing identity", async t => {
  const root = temporary(t);
  const manifest = { name: "com.example/from-manifest", version: "1.2.3", description: "Manifest description", title: "Manifest Title", websiteUrl: "https://manifest.example" };
  const made = async (directory: string, options = "", written: unknown = manifest) => {
    mkdirSync(join(root, directory), { recursive: true });
    writeFileSync(join(root, directory.split("/")[0]!, "server.json"), JSON.stringify(written));
    const module = join(root, directory, "server.mjs");
    writeFileSync(module, `import { App } from ${JSON.stringify(import.meta.resolve("holon-sh"))}; export default new App({ ${options} setup() {} });`);
    const { default: app } = (await import(pathToFileURL(module).href)) as { default: App };
    const client = await connectClient(t, `${await start(t, { default: app })}/mcp`);
    return client.getServerVersion();
  };
  assert.deepEqual(await made("beside"), manifest);
  assert.deepEqual(await made("above/src/tools", 'name: "com.example/override", title: "Custom",'), { ...manifest, name: "com.example/override", title: "Custom" });
  await assert.rejects(made("blank", 'name: "   ",'), { name: "TypeError", message: /App requires name/ });
  await assert.rejects(made("broken", "", []), { name: "TypeError", message: /must contain a JSON object/ });
  assert.throws(() => new App(), { name: "TypeError", message: /App requires name, version, description/ });
});

test("an app is made where its contract is read: with no files, crypto, structuredClone or code from strings", t => {
  const script = `
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import util from "node:util";
import { SourceTextModule, SyntheticModule } from "node:vm";
import { pathToFileURL } from "node:url";
import * as holon from ${JSON.stringify(import.meta.resolve("holon-sh"))};
const outputSchema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false };
const rowSchema = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };
const signatures = {
  ping: { description: "Ping.", outputSchema },
  pong: { description: "Pong.", outputSchema },
  drop: { description: "Drop." },
  findJob: { description: "Find job.", inputSchema: { type: "object", properties: { id: { type: "string", "x-holon-task-id": true } }, required: ["id"] }, outputSchema },
  runJob: { description: "Run job.", outputSchema },
  rang: { description: "Rang.", event: true, outputSchema: rowSchema },
};
const about = { name: "a", version: "1", description: "a" };
globalThis[Symbol.for("holon.signatures")] = { version: 1, files: { "server.ts": signatures, "unplaced.ts": { ...signatures } }, servers: { "server.ts": about, "unplaced.ts": about } };
delete globalThis.crypto;
delete globalThis.structuredClone;
for (const name in fs) if (typeof fs[name] === "function") Object.defineProperty(fs, name, { value: () => { throw new Error("no files"); } });
syncBuiltinESMExports();
async function evaluate(file) {
  const server = new SourceTextModule(\`
    import { App } from "holon-sh";
    const app = new App();
    export default app;
    export const ping = app.fn.read(() => ({ ok: true })), pong = app.fn.read(() => ({ ok: true }));
    export const drop = app.fn.write(() => {}, { confirm: () => "Drop?" });
    export const findJob = app.fn.read(() => null);
    export const runJob = app.task(app.fn.write(() => ({ ok: true })), { get: findJob });
    export const rang = app.event({ now: () => null, poll: () => [] });
  \`, { identifier: pathToFileURL(file).href });
  await server.link(() => new SyntheticModule(Object.keys(holon), function () { for (const name in holon) this.setExport(name, holon[name]); }));
  await server.evaluate();
  await server.namespace.default.createServer().close();
  assert.deepEqual(["ping", "pong", "drop", "findJob", "runJob", "rang"].map(name => server.namespace[name].name), ["ping", "pong", "drop", "findJob", "runJob", "rang"]);
}
await evaluate("server.ts");
const { getCallSites } = util;
util.getCallSites = (...args) => getCallSites(...args).slice(1).map(({ scriptName }) => ({ scriptName }));
syncBuiltinESMExports();
await evaluate("unplaced.ts");`;
  execFileSync(process.execPath, ["--enable-source-maps", "--disallow-code-generation-from-strings", "--experimental-vm-modules", "--no-warnings", "--input-type=module", "-e", script], { cwd: temporary(t) });
});
