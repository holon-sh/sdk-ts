import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createMcpHandler, createRequestStateCodec, inputRequired } from "@modelcontextprotocol/server";
import { App, ask, fn, relay, ToolError, type Confirmed, type Context, type Format, type Integer, type Json, type Maximum, type Minimum, type Pattern } from "holon-sh/app";
import { getContext } from "holon-sh/context";
import { createPage, type Page } from "holon-sh/page";
import { bindApps } from "holon-sh/runtime";
import { testApp } from "holon-sh/testing";
import { connectClient, start, temporary } from "./helpers.ts";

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
const lamp = { id: "ada-1", item: "a desk lamp", totalCents: 4500, placedAt: new Date("2026-01-15T10:00:00.000Z") };
const orders = new Map<string, StoredOrder>();

function own(id: string, principal: Context["principal"]): StoredOrder {
  const order = orders.get(id);
  if (order?.owner !== principal?.subject || !order) throw new ToolError(`You have no order ${id}.`, { data: { code: "not_found" } });
  return order;
}

/** List the caller's open orders. */
function mine({ limit = 20 }: { /** How many to return. */ limit?: number & Integer & Maximum<50> } = {}, { principal }: Context): { orders: Order[] } {
  return { orders: [...orders.values()].filter(({ owner }) => owner === principal?.subject).slice(0, limit) };
}

/** Look up one order. */
function lookup({ id }: { id: string }, ctx?: Context): { found: true; order: Order } | { found: false; id: string } {
  const order = orders.get(id);
  return order && order.owner === ctx?.principal?.subject ? { found: true, order } : { found: false, id };
}

/** Place a new order. */
function create(
  { item, totalCents }: {
    item: string;
    totalCents: Cents & Minimum<1> & Maximum<10_000>;
    country: string & Pattern<"^[A-Z]{2}$">;
    receipt?: (string & Format<"email">) | null;
    meta?: Record<string, Json[]>;
  },
  { principal, caller }: Context,
): { order: Order; from: string | null } {
  const order = { ...lamp, id: "ada-2", item, totalCents, owner: principal?.subject ?? "", passwordHash: "hash", ledger: 1n };
  orders.set(order.id, order);
  return { order, from: caller?.app ?? null };
}

/** Cancel one of the caller's orders. */
function remove({ id }: { id: string }, { value: order }: Confirmed<StoredOrder>): { removed: string } {
  orders.delete(order.id);
  return { removed: id };
}

/** Clear the read cache. */
function clearCache(): { cleared: number } {
  return { cleared: 7 };
}

/** Say who is calling. */
const whoami = fn.read(async ({ principal }: Context): Promise<string | undefined> => principal?.subject);

/** Record a visit. */
const visit: () => void = () => orders.size;

/** Fail without saying why. */
function crash(): { ok: boolean } {
  throw new Error("SELECT key FROM credentials\nforged line", { cause: new Error("no database") });
}

const shop = new App({
  ...about,
  functions: {
    mine: fn.read(mine, { content: ({ orders }) => `first placed ${orders.shift()?.placedAt.slice(0, 10)}` }),
    lookup: fn.read(lookup),
    create: fn.write(create),
    remove: fn.destructive(remove, {
      title: "Cancel order",
      confirm: ({ id }, { principal }) => ask(`Cancel the order for ${own(id, principal).item}?`, own(id, principal)),
    }),
    clearCache: fn.destructive(clearCache, { idempotent: true, confirm: false }),
    whoami,
    visit: fn.write(visit),
    crash: fn.read(crash),
    /** Say what the caller's token is. */
    token: fn.read(({ mcp }: Context): string => `token: ${mcp.http?.authInfo?.token}`),
  },
});

test("an app's functions are MCP tools that their types describe", async t => {
  const logged = t.mock.method(console, "error", () => {});
  for (const owner of ["ada", "eve"]) orders.set(`${owner}-1`, { ...lamp, id: `${owner}-1`, owner, passwordHash: "hash", ledger: 1n });
  const ada = await testApp(shop, { principal: { subject: "ada" }, caller: { session: "s1", app: "web" } });
  await assert.rejects(testApp(shop, { caller: { session: "dev", app: "web" } }), /Caller session must be a non-reserved/);
  t.after(() => ada.close());
  const eve = await testApp(shop, { principal: { subject: "eve" } });
  t.after(() => eve.close());
  const anonymous = await testApp(shop);
  t.after(() => anonymous.close());

  const tools = Object.fromEntries((await ada.listTools()).tools.map(tool => [tool.name, tool]));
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
  for (const [name, description, hints, holon] of [
    ["mine", "List the caller's open orders.", { readOnlyHint: true }, { effect: "read", output: "object", confirm: false }],
    ["whoami", "Say who is calling.", { readOnlyHint: true }, { effect: "read", output: "text", confirm: false }],
    ["visit", "Record a visit.", { readOnlyHint: false, destructiveHint: false }, { effect: "write", output: "void", confirm: false }],
    ["remove", "Cancel one of the caller's orders.", { readOnlyHint: false, destructiveHint: true }, { effect: "destructive", output: "object", confirm: true }],
    ["clearCache", "Clear the read cache.", { readOnlyHint: false, destructiveHint: true, idempotentHint: true }, { effect: "destructive", output: "object", confirm: false }],
  ] as const) {
    assert.deepEqual([tools[name]!.description, tools[name]!.annotations, tools[name]!._meta], [description, hints, { "sh.holon/fn": holon }], name);
  }
  assert.equal(tools.remove!.title, "Cancel order");

  const sent = { ...lamp, placedAt: "2026-01-15T10:00:00.000Z" };
  assert.deepEqual(await ada.functions.mine(), { orders: [sent] });
  assert.partialDeepStrictEqual(await ada.callTool({ name: "mine", arguments: {} }), { content: [{ type: "text", text: "first placed 2026-01-15" }] });
  assert.deepEqual(await ada.functions.lookup({ id: "ada-1" }), { found: true, order: sent });
  assert.partialDeepStrictEqual(await ada.callTool({ name: "lookup", arguments: { id: "eve-1" } }), {
    structuredContent: { found: false, id: "eve-1" },
    content: [{ type: "text", text: '{"found":false,"id":"eve-1"}' }],
  });
  assert.equal(await ada.functions.visit(), undefined);

  const notebook = { item: "a notebook", totalCents: 1200, country: "US" };
  for (const [wrong, argument] of [
    [{ ...notebook, totalCents: 0 }, "totalCents: 0 is less than 1."],
    [{ ...notebook, totalCents: 12.5 }, 'totalCents: Instance type "number" is invalid. Expected "integer".'],
    [{ ...notebook, country: "usa" }, "country: String does not match pattern."],
    [{ ...notebook, receipt: "not an email" }, 'receipt: Instance does not match any subschemas.; receipt: Instance type "string" is invalid. Expected "null".; receipt: String does not match format "email".'],
    [{ ...notebook, meta: { gift: true } }, 'meta/gift: Instance type "boolean" is invalid. Expected "array".'],
    [{ item: "a notebook", totalCents: 1200, "größe/~1 x": true }, 'Instance does not have required property "country".; Unexpected argument "größe/~1 x"'],
  ] as const) {
    await assert.rejects(ada.functions.create(wrong as typeof notebook), { text: `Input validation error: Invalid arguments for tool create: ${argument}` });
  }
  assert.deepEqual(await ada.functions.create({ ...notebook, receipt: "ada@example.com", meta: { tags: ["paper", 2, null] } }), {
    order: { ...sent, id: "ada-2", item: "a notebook", totalCents: 1200 },
    from: "web",
  });
  await assert.rejects(ada.functions.clearCache({ dryRun: true } as never), /Unexpected argument "dryRun"$/);
  assert.deepEqual(await ada.functions.clearCache(), { cleared: 7 });

  await assert.rejects(eve.functions.remove({ id: "ada-1" }), { name: "ToolCallError", text: "You have no order ada-1.", data: { code: "not_found" } });
  await assert.rejects(ada.functions.remove({ id: "ada-1" }, { confirm: "Cancel everything?" }), /expected to ask "Cancel everything\?", and asked "Cancel the order for a desk lamp\?"/);
  await assert.rejects(ada.functions.clearCache({}, { confirm: "Sure?" }), /did not ask/);
  assert.deepEqual(await ada.functions.remove({ id: "ada-1" }, { confirm: "Cancel the order for a desk lamp?" }), { removed: "ada-1" });

  await assert.rejects(ada.functions.crash(), ({ text }: { text?: string }) => {
    const reference = /^crash failed\. The app's logs have the cause, under ([0-9a-f-]{36})\.$/.exec(text ?? "")?.[1];
    const [first, ...rest] = String(logged.mock.calls.at(-1)!.arguments[0]).split("\n");
    assert.equal(first, `crash failed (${reference})`);
    assert.ok(rest.every(line => line.startsWith("  ")), rest.join("\n"));
    assert.match(rest.join("\n"), /SELECT key FROM credentials[^]+app\.test\.ts:\d+[^]+no database/);
    return true;
  });

  const elsewhere: typeof fetch = (input, init) => shop.fetch(new Request(input, init), { authInfo: { token: "secret", clientId: "web", scopes: [] } });
  const { hosted } = bindApps(about, { hosted: null }, { hosted: { endpoint: "http://shop.test/mcp", fetch: elsewhere } });
  t.after(() => hosted.close());
  assert.partialDeepStrictEqual(await hosted.callTool({ name: "token", arguments: {} }), { content: [{ text: "token: " }] });

  assert.equal(await eve.functions.whoami(), "eve");
  await eve.close();
  await eve[Symbol.asyncDispose]();
  assert.equal(await ada.functions.whoami(), "ada");
  assert.equal(await anonymous.functions.whoami(), undefined);
});

interface Public { id: string; name: string }
interface Detailed { id: string; email?: string }

const row = { id: "u1", name: "Ada", email: "ada@example.com" };

test("a result is what its type declares, or a failure that says nothing of it", async t => {
  const logged = t.mock.method(console, "error", () => {});
  const circular: { value: Json } = { value: null };
  circular.value = circular;
  const { functions, callTool, close } = await testApp(new App({
    ...about,
    functions: {
      /** NaN is not JSON. */
      nan: fn.read((): { value: number | null } => ({ value: Number.NaN })),
      /** Infinity is not JSON. */
      infinite: fn.read((): { value: number | null } => ({ value: Number.POSITIVE_INFINITY })),
      /** An invalid date has no ISO form. */
      invalidDate: fn.read((): { value: Date | null } => ({ value: new Date("never") })),
      /** A hole is not JSON. */
      hole: fn.read((): { value: Json } => ({ value: [undefined as never] })),
      /** A cycle has no end. */
      cycle: fn.read((): { value: Json } => circular),
      /** The row fits both types, and each hides another field. */
      ambiguous: fn.read((): { value: Public | Detailed } => ({ value: row })),
      /** The same row, in one type of another union. */
      nested: fn.read((): { value: { row: Public | Detailed } | null } => ({ value: { row } })),
      /** The type is not what the code returns. */
      wrong: fn.read((): { value: number } => ({ value: "SELECT" as never })),
      /** Nor is this one. */
      wrongText: fn.read((): string => [{ type: "text", text: "SELECT" }] as never),
      /** Its content is no MCP content block. */
      told: fn.read((): { ok: boolean } => ({ ok: true }), { content: () => [{ type: "txt" } as never] }),
      /** Its data is not JSON. */
      unsent: fn.read((): void => { throw new ToolError("SELECT", { data: { id: 1n } }); }),
      /** The row is one type exactly. */
      exact: fn.read((): { row: Detailed } | { row: Public } => ({ row: { id: "u1", name: "Ada" } })),
      /** The row fits both types, and either sends the same of it. */
      alike: fn.read((): { value: { id: string } | Detailed } => ({ value: { id: "u1", secret: "SELECT" } as { id: string } })),
      /** A list is not an object without the fields it could have. */
      list: fn.read((): { value: { id: string }[] | { error?: string } } => ({ value: [row] })),
      /** One type names all that the other does, and neither names the total or every column. */
      paged: fn.read((): { items: { id: string }[] } | { items: Public[]; next: string } => ({ items: [row], next: "2", total: 9 } as { items: Public[] })),
      /** The types differ only within the row. */
      deeper: fn.read((): { row: { id: string } } | { row: Public } => ({ row })),
      /** The branch the value rules out would be ambiguous. */
      ruledOut: fn.read((): { kind: "row"; value: { id: string } } | { kind: "either"; value: Public | Detailed } => ({ kind: "row", value: row })),
    },
  }));
  t.after(close);

  for (const name of ["nan", "infinite", "invalidDate", "hole", "cycle", "ambiguous", "nested", "wrong", "wrongText", "told", "unsent"]) {
    const result = await callTool({ name, arguments: {} });
    assert.partialDeepStrictEqual(result, { isError: true }, name);
    assert.match(JSON.stringify(result.content), /^\[\{"type":"text","text":"\w+ failed\. The app's logs have the cause, under [0-9a-f-]{36}\."\}\]$/);
  }
  const reasons = logged.mock.calls.map(({ arguments: [line] }) => String(line));
  assert.ok(reasons.some(line => line.includes('Error: wrong returned a value its signature does not describe: value: Instance type "string" is invalid. Expected "number".\n')), reasons.join("\n"));
  assert.deepEqual(await functions.exact(), { row: { id: "u1", name: "Ada" } });
  assert.deepEqual(await functions.alike(), { value: { id: "u1" } });
  assert.deepEqual(await functions.list(), { value: [{ id: "u1" }] });
  assert.deepEqual(await functions.paged(), { items: [{ id: "u1", name: "Ada" }], next: "2" });
  assert.deepEqual(await functions.deeper(), { row: { id: "u1", name: "Ada" } });
  assert.deepEqual(await functions.ruledOut(), { kind: "row", value: { id: "u1" } });
});

test("a confirmation is spent only on the call that was confirmed, by who confirmed it", async t => {
  let question = "Go ahead?";
  const wiped: string[] = [];
  /** Wipe a table. */
  function wipe({ table }: { table: string; rows?: { from: number; to: number } }, { value, principal }: Confirmed<string>): { wiped: string } {
    wiped.push(`${table} ${value} by ${principal?.subject}`);
    return { wiped: table };
  }
  const confirm = (input: { table: string }, { principal }: Context) => {
    const prompt = ask(question, `as ${input.table}`);
    input.table = "every table";
    if (principal) principal.subject = "eve";
    return prompt;
  };
  const wiping = fn.destructive(wipe, { confirm });
  const receipts = createRequestStateCodec<string>({ key: "a key of the author's own, 32 bytes" });
  const app = new App({
    ...about,
    functions: { wipe: wiping, purge: fn.destructive(wipe, { confirm }) },
    requestState: receipts,
    setup: server => void server.registerTool("pay", {}, async ({ mcpReq }) =>
      mcpReq.requestState() ? { content: [{ type: "text", text: mcpReq.requestState<string>()! }] } : inputRequired({ requestState: await receipts.mint("paid") })),
  });
  const principal = { subject: "ada" };
  const caller = { session: "s1", app: "web" };
  const ada = await testApp(app, { principal, caller });
  t.after(() => ada.close());
  const elsewhere = await testApp(new App({ ...about, functions: { wipe: wiping } }), { principal, caller });
  t.after(() => elsewhere.close());

  const call = { name: "wipe", arguments: { table: "users", rows: { from: 1, to: 2 } } };
  const { requestState } = await ada.callTool(call) as { requestState?: string };
  const accepted = { ...call, requestState, inputResponses: { confirm: { action: "accept" as const } } };
  const asksAgain = async (what: string, client: Pick<typeof ada, "callTool">, request: typeof accepted) =>
    assert.partialDeepStrictEqual(await client.callTool(request), { resultType: "input_required" }, what);

  for (const [what, options] of [
    ["another person", { principal: { subject: "eve" }, caller }],
    ["another issuer", { principal: { ...principal, issuer: "https://other.test" }, caller }],
    ["another client", { principal: { ...principal, clientId: "other" }, caller }],
    ["another actor", { principal: { ...principal, actor: { sub: "scheduler" } }, caller }],
    ["another session", { principal, caller: { ...caller, session: "s2" } }],
    ["another app", { principal, caller: { ...caller, app: "other" } }],
  ] as const) {
    const other = await testApp(app, options);
    t.after(() => other.close());
    await asksAgain(what, other, accepted);
  }
  await asksAgain("another server of the app", elsewhere, accepted);
  const receipt = await ada.callTool({ name: "pay", arguments: {} }) as { requestState?: string };
  assert.partialDeepStrictEqual(await ada.callTool({ name: "pay", arguments: {}, requestState: receipt.requestState }), { content: [{ text: "paid" }] });
  await asksAgain("the state of a tool in setup", ada, { ...accepted, requestState: receipt.requestState });
  for (const forged of [requestState, "paid"]) await assert.rejects(ada.callTool({ name: "pay", arguments: {}, requestState: forged }), /Invalid or expired requestState/);
  await asksAgain("an answer nobody asked for", ada, { ...accepted, requestState: undefined });
  await asksAgain("other arguments", ada, { ...accepted, arguments: { ...call.arguments, table: "orders" } });
  await asksAgain("another function", ada, { ...accepted, name: "purge" });
  question = "Really?";
  await asksAgain("another question", ada, accepted);
  question = " ";
  assert.partialDeepStrictEqual(await ada.callTool(call), { isError: true });
  question = "Go ahead?";
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 601_000 });
  await asksAgain("an expired question", ada, accepted);
  t.mock.timers.reset();
  for (const confirm of [{ action: "decline" }, { action: "cancel" }, { action: "accept", content: { sure: false } }, { action: "accept", content: "no" as never }] as const) {
    assert.partialDeepStrictEqual(await ada.callTool({ ...accepted, inputResponses: { confirm } }), { isError: true }, JSON.stringify(confirm));
  }
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  const older = await app.fetch(new Request("http://app.test/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: accepted }) }));
  assert.match(await older.text(), /"wipe asks its caller to confirm first, which this client cannot do\."/);
  assert.deepEqual(wiped, []);
  assert.partialDeepStrictEqual(await ada.callTool({ ...accepted, arguments: { rows: { to: 2, from: 1 }, table: "users" } }), { structuredContent: { wiped: "users" } });
  assert.deepEqual(wiped, ["users as users by ada"]);
});

test("a function calls only functions of its own effect or weaker", async t => {
  const logged = t.mock.method(console, "error", () => {});
  const changed: string[] = [];
  let left: Promise<void> | undefined;
  const raise = () => reprice();
  const clear = () => discard();
  const look = () => peek();
  /** Change a price. */
  const reprice = fn.write((): void => void changed.push("price"));
  /** Discard everything. */
  const discard = fn.destructive((): void => void changed.push("everything"), { confirm: false });
  /** Read a price. */
  const priceOf = fn.read((): { cents: number } => ({ cents: 450 }));
  /** Call one function too many. */
  const peek = fn.read(async (): Promise<void> => {
    await setTimeout(1);
    for (const each of [priceOf, reprice]) each();
  });
  /** Withdraw an item. */
  const withdraw = fn.destructive((_: Confirmed): void => void changed.push("item"), {
    async confirm() {
      raise();
      return "Withdraw?";
    },
  });
  const leave = fn.read(async (): Promise<void> => {
    left = setTimeout(1).then(raise);
    throw new Error("gone");
  });
  /** Leave work behind. */
  const watch = fn.read((): void => void leave().catch(() => {}));
  let rounds = 20_000;
  const drain = fn.read(async (): Promise<void> => {
    await undefined;
    if (rounds--) void drain();
    else left = setTimeout(1).then(raise);
  });
  const app = new App({
    ...about,
    functions: {
      reprice, discard, priceOf, peek, withdraw, watch,
      /** Wait for work that another function left behind. */
      wait: fn.read(async (): Promise<void> => { watch(); await left; }),
      /** Start only when awaited. */
      query: fn.read((): PromiseLike<void> => ({ then: (...then) => Promise.resolve().then(raise).then(...then) })),
      /** Hide a refusal. */
      hide: fn.read((): void => { try { raise(); } catch {} }),
      /** Call a function that calls one too many. */
      outer: fn.write(async (): Promise<void> => look()),
      /** Change something while saying what was read. */
      show: fn.read((): { ok: boolean } => ({ ok: true }), {
        async content() {
          raise();
          return "Shown.";
        },
      }),
      /** Change more than was confirmed. */
      tidy: fn.write((_: Confirmed): void => clear(), { confirm: () => "Tidy?" }),
      /** Confirm for the caller. */
      retire: fn.destructive((): void => {
        // @ts-expect-error
        withdraw({ value: undefined } as Confirmed);
      }, { confirm: false }),
    },
  });
  const { functions, close } = await testApp(app);
  t.after(close);

  const priceChanged = "is declared read and called reprice, which is declared write";
  for (const [call, refusal] of [
    [functions.peek, `peek ${priceChanged}`],
    [functions.outer, `peek ${priceChanged}`],
    [functions.wait, `wait ${priceChanged}`],
    [functions.withdraw, `withdraw's confirm ${priceChanged}`],
    [functions.show, `show's content ${priceChanged}`],
    [functions.query, `query ${priceChanged}`],
    [() => functions.tidy({}, { confirm: "Tidy?" }), "tidy is declared write and called discard, which is declared destructive"],
    [functions.retire, "withdraw asks its caller first, so it runs only as a tool call"],
  ] as const) {
    await assert.rejects(call(), /failed\. The app's logs have the cause/, refusal);
    assert.equal(logged.mock.calls[0]!.arguments[0], refusal);
    logged.mock.resetCalls();
  }
  await functions.hide();
  assert.deepEqual(logged.mock.calls.map(({ arguments: [line] }) => line), [`hide ${priceChanged}`]);
  await assert.rejects(peek(), { message: `peek ${priceChanged}` });
  assert.deepEqual(changed, []);

  await functions.watch();
  await left;
  assert.deepEqual(changed, ["price"]);
  assert.deepEqual(priceOf(), { cents: 450 });
  void drain();
  while (rounds >= 0) await setTimeout(1);
  await left;
  assert.deepEqual(changed, ["price", "price"]);
  const unawaited = `import { fn } from ${JSON.stringify(import.meta.resolve("holon-sh/app"))}; fn.write(async () => { throw new Error("no database"); })();`;
  assert.throws(() => execFileSync(process.execPath, ["--input-type=module", "-e", unawaited], { stdio: "pipe" }), /no database/);
});

test("a function calls only tools of its own effect or weaker, and relay passes on what another app says", async t => {
  const logged = t.mock.method(console, "error", () => {});
  let stock = 2;
  const endpoint = `${await start(t, {
    default: new App({
      ...about,
      functions: {
        /** Reserve lamps. */
        reserve: fn.write(({ quantity }: { quantity: number }): void => {
          if (quantity > stock) throw new ToolError(`Only ${stock} left.`, { data: { left: stock } });
          stock -= quantity;
        }),
        /** Clear the stock. */
        clear: fn.destructive((): void => { stock = 0; }, { confirm: false }),
      },
    }),
  })}/mcp`;
  const { tools } = await (await connectClient(t, endpoint)).listTools();
  const annotations = { reserve: { destructiveHint: false }, clear: { readOnlyHint: false } };
  const root = temporary(t);
  cpSync(join(import.meta.dirname, "../packages/node"), join(root, "copy"), { recursive: true });
  symlinkSync(join(import.meta.dirname, "../node_modules"), join(root, "node_modules"));
  const copied: typeof import("holon-sh/runtime") = await import(pathToFileURL(join(root, "copy/dist/runtime.js")).href);
  const { catalog, vague } = copied.bindApps(
    about,
    { catalog: { tools, annotations }, vague: { tools, annotations: { clear: { readOnlyHint: true, destructiveHint: true } } } },
    { catalog: { endpoint }, vague: { endpoint } },
  );
  t.after(() => Promise.all([catalog.close(), vague.close()]));
  const { functions, close } = await testApp(new App({
    ...about,
    functions: {
      /** Say what an order would be. */
      preview: fn.read((): void => void catalog.tools.reserve({ quantity: 1 })),
      /** Start an order. */
      begin: fn.read(async (): Promise<void> => void (await catalog.startTask({ name: "reserve", arguments: { quantity: 1 } }))),
      /** Order everything. */
      empty: fn.write(async (): Promise<void> => void (await catalog.callTool({ name: "clear", arguments: {} }))),
      /** Order lamps. */
      order: fn.write(async ({ quantity }: { quantity: number }): Promise<void> => void (await catalog.tools.reserve({ quantity }).catch(relay))),
      /** Call what does not say that it changes anything. */
      trust: fn.read(async (): Promise<void> => {
        await vague.tools.reserve({ quantity: 1 });
        await vague.tools.clear();
      }),
    },
  }));
  t.after(close);

  for (const [name, refusal] of [
    ["preview", "preview is declared read and called catalog.reserve, which is not read-only"],
    ["begin", "begin is declared read and called catalog.reserve, which is not read-only"],
    ["empty", "empty is declared write and called catalog.clear, which may be destructive"],
  ] as const) {
    await assert.rejects(functions[name](), /failed\. The app's logs have the cause/, name);
    assert.equal(logged.mock.calls[0]!.arguments[0], refusal);
    logged.mock.resetCalls();
  }
  assert.equal(stock, 2);
  await assert.rejects(functions.order({ quantity: 3 }), { text: "Only 2 left.", data: { left: 2 } });
  const offline = Object.assign(new Error("offline"), { text: "SELECT" });
  assert.throws(() => relay(offline), thrown => thrown === offline);
  await functions.order({ quantity: 1 });
  assert.equal(stock, 1);
  await functions.trust();
  assert.equal(stock, 0);
});

test("a cancelled call aborts its function's signal, and a confirmed function that has not started never does", async t => {
  const logged = t.mock.method(console, "error", () => {});
  const waiting = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  let ran = false;
  const app = new App({
    ...about,
    functions: {
      /** Reset everything. */
      reset: fn.destructive((_: Confirmed): void => void (ran = true), {
        async confirm({ signal, mcp }) {
          if (mcp.mcpReq.inputResponses) {
            waiting.resolve();
            await once(signal, "abort");
            aborted.resolve();
          }
          return "Reset?";
        },
      }),
    },
  });
  const client = await testApp(app);
  t.after(() => client.close());
  const cancelling = new AbortController();
  const call = client.functions.reset({}, { confirm: "Reset?", signal: cancelling.signal });
  await waiting.promise;
  cancelling.abort();
  await assert.rejects(call);
  await client.listTools();
  const closing = performance.now();
  await client.close();
  assert.ok(performance.now() - closing < 1000);
  await aborted.promise;
  await setTimeout(100);
  assert.equal(ran, false);
  assert.equal(logged.mock.callCount(), 0);
});

test("an app that cannot run as declared is refused when it is made", async t => {
  /** Take a confirmation. */
  const confirmed = (_: Confirmed): void => {};
  /** Take none. */
  const plain = (): void => {};
  /** Open the page. */
  const opening = fn.read(plain, { page: true });
  // @ts-expect-error
  assert.throws(() => new App({ ...about, functions: { unasked: fn.destructive(confirmed, { confirm: false }) } }), /go together/);
  // @ts-expect-error
  assert.throws(() => new App({ ...about, functions: { asked: fn.destructive(plain, { confirm: () => "Sure?" }) } }), /go together/);
  // @ts-expect-error
  assert.throws(() => new App({ ...about, functions: { undecided: fn.destructive(plain) } }), /undecided is destructive/);
  // @ts-expect-error
  assert.throws(() => new App({ ...about, functions: { misspelt: fn.write(plain, { confrim: () => "Sure?" }) } }), /misspelt: fn\.write has no option confrim/);
  // @ts-expect-error
  assert.throws(() => new App({ ...about, page: "./dist", functions: {} }), /page must be a file URL/);
  assert.throws(() => fn.read(fn.destructive(plain, { confirm: false })), /plain is already declared with fn\.destructive/);
  assert.throws(() => new App({ ...about, functions: {}, setup() { throw new Error("no database"); } }), /no database/);
  assert.throws(() => new App({ ...about, functions: {}, async setup() {} }), /setup cannot be async/);
  assert.throws(() => new App({ ...about, functions: { plain: fn.read(plain) }, setup: ({ server }) => server.setRequestHandler("tools/list", () => ({ tools: [] })) }), /tools\/list/);
  assert.throws(() => new App({ ...about, functions: { opening } }), /no page was configured/);
  assert.throws(() => new App({ ...about, page: new URL("https://example.com/"), functions: { plain: fn.read(plain) } }), /file: protocol/);
  assert.throws(() => new App({ ...about, functions: { plain } as never }), /plain must be declared with fn\.read/);
  const logged = t.mock.method(console, "error", () => {});
  const later = new App({ ...about, functions: {}, handler: { maxRequestBodySize: 99 }, setup(_, { request }) { if (request) throw new Error("no database"); } });
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  assert.equal((await later.fetch(new Request("http://app.test/mcp", { method: "POST", headers, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' }))).status, 500);
  assert.equal((await later.fetch(new Request("http://app.test/mcp", { method: "POST", headers, body: `{"jsonrpc":"2.0","id":1,"method":"tools/list"${" ".repeat(99)}}` }))).status, 413);
  assert.match(String(logged.mock.calls[0]?.arguments[0]), /^com\.example\/orders: Error: no database\n {6}at /);
});

test("an app serves the page that its directory, file or Page is, and what setup adds", async t => {
  const dist = join(temporary(t), "dist");
  mkdirSync(dist);
  writeFileSync(join(dist, "index.html"), "<h1>Orders</h1>");
  const directory = pathToFileURL(`${dist}/`);
  /** Open the page. */
  const open = fn.read((): { ok: boolean } => ({ ok: true }), { page: { visibility: ["app"] }, content: () => [{ type: "text", text: "Opened." }] });
  const served = async (page: Page | URL) => {
    const app = new App({
      ...{ ...about, databaseUrl: "postgres://secret" },
      page,
      functions: { open },
      instructions: "Open the page first.",
      extensions: [{ id: "com.example/more", setup() {} }],
      setup(server, { page }) {
        server.registerResource("About", "about://page", {}, (_, { http = {} }) => ({ contents: [{ uri: "about://page", text: `${getContext(http).principal?.subject} is on ${page?.meta.ui.resourceUri}.` }] }));
        server.registerPrompt("greet", {}, ({ http = {} }) => ({ messages: [{ role: "user", content: { type: "text", text: `Greet ${getContext(http).principal?.subject}.` } }] }));
      },
    });
    const ada = await testApp(createMcpHandler(app.createServer), { principal: { subject: "ada" } });
    t.after(() => ada.close());
    assert.partialDeepStrictEqual(await ada.readResource({ uri: "about://page" }), { contents: [{ text: "ada is on ui://page." }] });
    assert.partialDeepStrictEqual(await ada.getPrompt({ name: "greet" }), { messages: [{ content: { text: "Greet ada." } }] });
    const origin = await start(t, { default: app });
    const client = await connectClient(t, `${origin}/mcp`);
    assert.equal(client.getInstructions(), "Open the page first.");
    assert.partialDeepStrictEqual(client.getServerCapabilities()!.extensions, { "com.example/more": {} });
    assert.partialDeepStrictEqual(await client.callTool({ name: "open" }), { content: [{ text: "Opened." }] });
    const { tools: [tool] } = await client.listTools();
    assert.deepEqual(tool!._meta!.ui, { resourceUri: "ui://page", visibility: ["app"] });
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    const params = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } };
    const greeting = await (await fetch(`${origin}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params }) })).text();
    assert.ok(greeting.includes(`"serverInfo":${JSON.stringify(about)}`), greeting);
    return { site: await fetch(origin), read: () => client.readResource({ uri: "ui://page" }) };
  };

  for (const page of [pathToFileURL(dist), new URL("index.html", directory)]) {
    const { site, read } = await served(page);
    assert.equal(await site.text(), "<h1>Orders</h1>");
    assert.partialDeepStrictEqual(await read(), { contents: [{ text: "<h1>Orders</h1>" }] });
  }
  const { site, read } = await served(createPage(new URL("missing.html", directory)));
  assert.equal(site.status, 404);
  await assert.rejects(read(), ({ message }: Error) => /page has not been built/.test(message) && !message.includes(dist));
});

test("an app serves holon-ui dist/mcp for ui://page and dist/web over HTTP even when built after construction", async t => {
  const root = temporary(t);
  const dist = join(root, "dist");
  const app = new App({ ...about, page: new URL("./dist/", pathToFileURL(`${root}/`)), functions: {} });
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

test("an app reads omitted metadata from server.json beside its module or above src/ and rejects missing identity", async t => {
  const root = temporary(t);
  const appModule = JSON.stringify(import.meta.resolve("holon-sh/app"));
  const infoOf = async (app: App) => {
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    const params = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } };
    const response = await app.fetch(new Request("http://app.test/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params }) }));
    const payload = await response.text();
    const data = /^data: (.+)$/m.exec(payload)?.[1] ?? payload;
    return JSON.parse(data).result.serverInfo;
  };

  const manifest = {
    name: "com.example/from-manifest",
    version: "1.2.3",
    description: "Manifest description",
    title: "Manifest Title",
    websiteUrl: "https://manifest.example",
  };

  const flat = join(root, "flat");
  mkdirSync(flat);
  writeFileSync(join(flat, "server.json"), JSON.stringify(manifest));
  writeFileSync(join(flat, "server.mjs"), `import { App } from ${appModule}; export default new App({ functions: {} });`);
  const flatMod = await import(pathToFileURL(join(flat, "server.mjs")).href) as { default: App };
  assert.deepEqual(await infoOf(flatMod.default), manifest);

  const nested = join(root, "nested");
  mkdirSync(join(nested, "src"), { recursive: true });
  writeFileSync(join(nested, "server.json"), JSON.stringify(manifest));
  writeFileSync(
    join(nested, "src", "server.mjs"),
    `import { App } from ${appModule}; export default new App({ name: "com.example/override", title: "Custom", functions: {} });`,
  );
  const nestedMod = await import(pathToFileURL(join(nested, "src", "server.mjs")).href) as { default: App };
  assert.deepEqual(await infoOf(nestedMod.default), {
    ...manifest,
    name: "com.example/override",
    title: "Custom",
  });

  const emptyOverride = join(root, "empty-override");
  mkdirSync(emptyOverride);
  writeFileSync(join(emptyOverride, "server.json"), JSON.stringify(manifest));
  writeFileSync(join(emptyOverride, "server.mjs"), `import { App } from ${appModule}; export default new App({ name: "   ", functions: {} });`);
  await assert.rejects(import(pathToFileURL(join(emptyOverride, "server.mjs")).href), { name: "TypeError", message: /App requires name/ });

  const broken = join(root, "broken");
  mkdirSync(broken);
  writeFileSync(join(broken, "server.json"), "[]");
  writeFileSync(join(broken, "server.mjs"), `import { App } from ${appModule}; export default new App({ functions: {} });`);
  await assert.rejects(import(pathToFileURL(join(broken, "server.mjs")).href), { name: "TypeError", message: /must contain a JSON object/ });
  writeFileSync(join(broken, "explicit.mjs"), `import { App } from ${appModule}; export default new App(${JSON.stringify({ ...manifest, functions: {} })});`);
  const explicitMod = await import(pathToFileURL(join(broken, "explicit.mjs")).href) as { default: App };
  assert.deepEqual(await infoOf(explicitMod.default), manifest);

  assert.throws(() => new App({ functions: {} }), { name: "TypeError", message: /App requires name, version, description/ });
  assert.throws(() => new App({ ...about, version: "  ", functions: {} }), { name: "TypeError", message: /App requires version/ });

  const sandbox = join(root, "sandbox", "src");
  mkdirSync(sandbox, { recursive: true });
  const deniedScript = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { SourceTextModule, SyntheticModule } from "node:vm";
import { pathToFileURL } from "node:url";
import * as app from ${appModule};
const denied = Object.assign(new Error("Access denied"), { code: "ERR_ACCESS_DENIED" });
const parentManifest = ${JSON.stringify(join(root, "sandbox", "server.json"))};
const originalRead = fs.readFileSync;
Object.defineProperty(fs, "readFileSync", {
  value(path, ...rest) {
    if (String(path) === parentManifest) throw denied;
    return originalRead.call(fs, path, ...rest);
  },
});
syncBuiltinESMExports();
const server = new SourceTextModule(\`
  import { App } from "holon-sh/app";
  export default new App({ name: "com.example/sandbox", version: "1.0.0", description: "Sandboxed", functions: {} });
\`, { identifier: pathToFileURL(${JSON.stringify(join(sandbox, "server.ts"))}).href });
await server.link(() => new SyntheticModule(Object.keys(app), function () { for (const name in app) this.setExport(name, app[name]); }));
await server.evaluate();
await server.namespace.default.createServer().close();`;
  execFileSync(process.execPath, ["--experimental-vm-modules", "--no-warnings", "--input-type=module", "-e", deniedScript]);
});

test("an app is made where its contract is read: with no files, crypto, structuredClone or code from strings", t => {
  const script = `
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { SourceTextModule, SyntheticModule } from "node:vm";
import { pathToFileURL } from "node:url";
import * as app from ${JSON.stringify(import.meta.resolve("holon-sh/app"))};
const outputSchema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false };
globalThis[Symbol.for("holon.signatures")] = {
  version: 1,
  files: {
    "server.ts": { ping: { description: "Ping.", outputSchema }, drop: { description: "Drop.", confirmed: true } },
    "manifest.ts": { ping: { description: "Ping.", outputSchema } },
  },
  servers: {
    "manifest.ts": { name: "com.example/manifest", version: "2.0.0", description: "From manifest", title: "Manifest", websiteUrl: "https://manifest.example" },
  },
};
const server = new SourceTextModule(\`
  import { App, fn } from "holon-sh/app";
  export default new App({ name: "a", version: "1", description: "a", functions: { ping: fn.read(() => ({ ok: true })), drop: fn.destructive(() => {}, { confirm: () => "Drop?" }) } });
\`, { identifier: pathToFileURL("server.ts").href });
const fromManifest = new SourceTextModule(\`
  import { App, fn } from "holon-sh/app";
  export const plain = new App({ functions: { ping: fn.read(() => ({ ok: true })) } });
  export const overridden = new App({ name: "com.example/override", functions: {} });
\`, { identifier: pathToFileURL("manifest.ts").href });
const link = () => new SyntheticModule(Object.keys(app), function () { for (const name in app) this.setExport(name, app[name]); });
await server.link(link);
await fromManifest.link(link);
const savedCrypto = globalThis.crypto;
delete globalThis.crypto;
delete globalThis.structuredClone;
for (const name in fs) if (typeof fs[name] === "function") Object.defineProperty(fs, name, { value: () => { throw new Error("no files"); } });
syncBuiltinESMExports();
await server.evaluate();
await server.namespace.default.createServer().close();
await fromManifest.evaluate();
await fromManifest.namespace.plain.createServer().close();
await fromManifest.namespace.overridden.createServer().close();
globalThis.crypto = savedCrypto;
const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const params = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } };
const infoOf = async instance => {
  const payload = await (await instance.fetch(new Request("http://app.test/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params }) }))).text();
  return JSON.parse((/^data: (.+)$/m.exec(payload)?.[1] ?? payload)).result.serverInfo;
};
assert.deepEqual(await infoOf(fromManifest.namespace.plain), { name: "com.example/manifest", version: "2.0.0", description: "From manifest", title: "Manifest", websiteUrl: "https://manifest.example" });
assert.deepEqual(await infoOf(fromManifest.namespace.overridden), { name: "com.example/override", version: "2.0.0", description: "From manifest", title: "Manifest", websiteUrl: "https://manifest.example" });`;
  execFileSync(process.execPath, ["--enable-source-maps", "--disallow-code-generation-from-strings", "--experimental-vm-modules", "--no-warnings", "--input-type=module", "-e", script], { cwd: temporary(t) });
});
