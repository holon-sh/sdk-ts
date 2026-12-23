import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  App,
  ask,
  fn,
  ToolError,
  type Confirmed,
  type Context,
  type Format,
  type Integer,
  type Json,
  type Maximum,
  type MaxLength,
  type Minimum,
  type Pattern,
} from "holon-sh/app";
import { createPage } from "holon-sh/page";
import { load } from "holon-sh/serve";
import { testApp } from "holon-sh/testing";
import * as healthFunctions from "./fixtures/app-health.ts";
import { connectClient, serve as serveMcp, temporary } from "./helpers.ts";

type Cents = number & Integer & Minimum<0>;
type OrderAmount = Cents & Minimum<1> & Maximum<10_000_000>;
type CountryCode = string & Pattern<"^[A-Z]{2}$">;
type Email = string & Format<"email">;

interface Order {
  /** Order identifier. */ id: string;
  /** Item description. */ item: string;
  /** Total price in cents. */ totalCents: Cents;
  /** Country code. */ country: CountryCode;
  /** Placement timestamp. */ placedAt: Date;
}
interface StoredOrder extends Order {
  owner: string;
  passwordHash: string;
  internalCostCents: number;
}

const seed = (id: string, owner: string, item: string, totalCents: number, country: string, iso: string): StoredOrder => ({
  id, owner, item, totalCents, country, placedAt: new Date(iso), passwordHash: `bcrypt$${owner}`, internalCostCents: 1200,
});

const rows = new Map<string, StoredOrder>([
  ["ada-1", seed("ada-1", "ada", "a desk lamp", 4500, "US", "2026-01-15T10:00:00.000Z")],
  ["eve-1", seed("eve-1", "eve", "a chair", 9900, "CA", "2026-01-16T12:00:00.000Z")],
]);
let lookups = 0;
let seq = 1;
const getOrder = (id: string) => (lookups++, rows.get(id));

function own(id: string, principal: Context["principal"]): StoredOrder {
  const order = getOrder(id);
  if (!order || order.owner !== principal?.subject) throw new ToolError(`You have no order ${id}.`, { data: { code: "not_found" } });
  return order;
}

/** Greet someone by name. */
function greet({ name }: { /** Who to greet. */ name: string & MaxLength<80> }): { result: string } {
  return { result: `Hello, ${name}!` };
}

/** List the caller's own orders, optionally filtered by maximum price. */
function mine(
  {
    limit = 20,
    maxCents = null,
  }: {
    /** Maximum orders to return. */ limit?: number & Integer & Minimum<1> & Maximum<100>;
    /** Optional price ceiling in cents. */ maxCents?: Cents | null;
  } = {},
  { principal }: Context,
): { orders: Order[] } {
  const all = principal ? [...rows.values()].filter(o => o.owner === principal.subject) : [];
  return { orders: (maxCents === null ? all : all.filter(o => o.totalCents <= maxCents)).slice(0, limit) };
}

/** Look up one order by id, returning a discriminated union. */
function lookup({ id }: { /** The order's id. */ id: string }, { principal }: Context): { found: true; order: Order } | { found: false; id: string } {
  const row = getOrder(id);
  return row && row.owner === principal?.subject ? { found: true, order: row } : { found: false, id };
}

/** Place a new order. */
function create(
  {
    item,
    totalCents,
    country,
    receiptEmail,
    meta,
  }: {
    /** Item description. */ item: string & MaxLength<120>;
    /** Total price in cents. */ totalCents: OrderAmount;
    /** Two-letter shipping country. */ country: CountryCode;
    /** Optional receipt address. */ receiptEmail?: Email;
    /** Optional free-form JSON metadata. */ meta?: Record<string, Json>;
  },
  { principal }: Context,
): { order: Order; receiptEmail: string | null; metaKeys: number } {
  if (!principal) throw new ToolError("Sign in to place an order.");
  const order = seed(`ord-${++seq}`, principal.subject, item, totalCents, country, "2026-02-01T00:00:00.000Z");
  rows.set(order.id, order);
  return { order, receiptEmail: receiptEmail ?? null, metaKeys: meta ? Object.keys(meta).length : 0 };
}

const DeliveryWindow = z
  .strictObject({
    id: z.string().describe("The order's id."),
    from: z.iso.date().describe("Earliest delivery date."),
    to: z.iso.date().describe("Latest delivery date."),
  })
  .refine(w => w.from <= w.to, "from must be on or before to");

/** Schedule or update an order's delivery window. */
const schedule = fn.write({
  idempotent: true,
  input: DeliveryWindow,
  run({ id, from, to }, { principal }): { id: string; from: string; to: string } {
    return { id: own(id, principal).id, from, to };
  },
});

/** Cancel and remove one of the caller's orders. */
async function remove({ id }: { /** The order's id. */ id: string }, { value: order }: Confirmed<StoredOrder>): Promise<{ removed: string; item: string }> {
  void id;
  rows.delete(order.id);
  return { removed: order.id, item: order.item };
}

/** Clear the in-memory read cache. */
function clearCache(): { cleared: number } { return { cleared: 7 }; }
/** Return plain text status. */
function statusText(): string { return "ready"; }
/** Record an internal metric with no output. */
function noopWrite(): void { return; }
/** Trigger an unhandled internal failure. */
function crashInternal(): { ok: boolean } { throw new Error("SELECT secret_key FROM credentials WHERE tenant = 42"); }

const ordersApp = new App({
  name: "com.example/orders",
  version: "0.1.0",
  description: "Customer orders service",
  instructions: "Use orders tools to inspect and manage customer orders.",
  functions: {
    ...healthFunctions,
    greet: fn.read(greet),
    mine: fn.read(mine, {
      content: ({ orders: list }) => `${list.length} open orders${list[0] ? ` (first: ${list[0].placedAt.slice(0, 10)})` : ""}`,
    }),
    lookup: fn.read(lookup),
    create: fn.write(create),
    schedule,
    remove: fn.destructive(remove, {
      title: "Cancel order",
      confirm: ({ id }, { principal }) => {
        const order = own(id, principal);
        return ask(`Cancel the order for ${order.item}? This cannot be undone.`, order);
      },
    }),
    clearCache: fn.destructive(clearCache, { idempotent: true, confirm: false }),
    statusText: fn.read(statusText),
    noopWrite: fn.write(noopWrite),
    crashInternal: fn.read(crashInternal),
  },
});

test("App SDK works end-to-end over HTTP + MCP with constraints, $defs, Confirmed<T>, Zod escape hatch, and _meta", async t => {
  const ada = await testApp(ordersApp, { principal: { subject: "ada" }, caller: { session: "sess-1", app: "web-checkout" } });
  t.after(() => ada[Symbol.asyncDispose]());
  const eve = await ada.as({ subject: "eve" });
  t.after(() => eve[Symbol.asyncDispose]());

  // Tool catalog: schemas, accumulated bounds, $defs, annotations, and sh.holon/fn metadata.
  const { tools } = await ada.listTools();
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]));
  assert.deepEqual(byName.ping!.inputSchema, { type: "object", properties: {}, additionalProperties: false });
  assert.deepEqual((byName.create!.inputSchema as { properties: Record<string, unknown> }).properties.totalCents, {
    description: "Total price in cents.",
    type: "integer",
    minimum: 1,
    maximum: 10_000_000,
  });
  assert.deepEqual((byName.mine!.inputSchema as { properties: Record<string, unknown> }).properties.maxCents, {
    description: "Optional price ceiling in cents.",
    anyOf: [{ type: "null" }, { type: "integer", minimum: 0 }],
  });
  assert.ok("$defs" in (byName.mine!.outputSchema as Record<string, unknown>));
  assert.ok("$defs" in (byName.create!.inputSchema as Record<string, unknown>));

  for (const [name, expected] of [
    ["greet", { effect: "read", output: "object", confirm: false }],
    ["statusText", { effect: "read", output: "text", confirm: false }],
    ["noopWrite", { effect: "write", output: "void", confirm: false }],
    ["remove", { effect: "destructive", output: "object", confirm: true }],
    ["clearCache", { effect: "destructive", output: "object", confirm: false }],
  ] as const) {
    assert.deepEqual(byName[name]!._meta?.["sh.holon/fn"], expected);
  }
  assert.equal(byName.greet!.annotations?.readOnlyHint, true);
  assert.equal(byName.create!.annotations?.destructiveHint, false);
  assert.equal(byName.remove!.annotations?.destructiveHint, true);
  assert.equal(byName.clearCache!.annotations?.idempotentHint, true);
  assert.equal(byName.schedule!.annotations?.idempotentHint, true);

  // Multi-file namespace spread (`...healthFunctions`) + `.as()` preserving `caller`.
  assert.deepEqual(await ada.functions.ping(), { ok: true, from: "web-checkout" });
  assert.deepEqual(await eve.functions.ping(), { ok: true, from: "web-checkout" });
  const anonNoCaller = await ada.as(null, { caller: null });
  t.after(() => anonNoCaller.close());
  assert.deepEqual(await anonNoCaller.functions.ping(), { ok: true, from: null });

  // Constrained literals, defaulted 0-arg call, Date -> ISO string, undeclared field stripping, custom content.
  assert.deepEqual(await ada.functions.greet({ name: "Ada" }), { result: "Hello, Ada!" });
  const { orders } = await ada.functions.mine();
  assert.equal(orders.length, 1);
  const cents: number = orders[0]!.totalCents;
  const placedAt: string = orders[0]!.placedAt;
  assert.equal(cents, 4500);
  assert.equal(placedAt, "2026-01-15T10:00:00.000Z");
  for (const secret of ["passwordHash", "internalCostCents", "owner"]) assert.equal(secret in orders[0]!, false);

  const mineRaw = await ada.callTool({ name: "mine", arguments: {} });
  assert.equal(mineRaw.resultType, "complete");
  if (mineRaw.resultType === "complete") {
    assert.deepEqual(mineRaw.content, [{ type: "text", text: "1 open orders (first: 2026-01-15)" }]);
  }

  // Discriminated union output, text return, and void return.
  const found = await ada.functions.lookup({ id: "ada-1" });
  assert.equal(found.found, true);
  if (found.found) {
    assert.equal(found.order.item, "a desk lamp");
    assert.equal("passwordHash" in found.order, false);
  }
  assert.deepEqual(await ada.functions.lookup({ id: "eve-1" }), { found: false, id: "eve-1" });
  assert.equal(await ada.functions.statusText(), "ready");
  assert.equal(await ada.functions.noopWrite(), undefined);

  // Wire constraint enforcement and free-form Json metadata.
  for (const [bad, pattern] of [
    [{ item: "book", totalCents: 0, country: "US" }, /totalCents/],
    [{ item: "book", totalCents: 12.5, country: "US" }, /totalCents/],
    [{ item: "book", totalCents: 100, country: "usa" }, /country/],
    [{ item: "book", totalCents: 100, country: "US", receiptEmail: "not-an-email" }, /email/i],
  ] as const) {
    await assert.rejects(ada.functions.create(bad as never), pattern);
  }
  const created = await ada.functions.create({
    item: "notebook",
    totalCents: 1200,
    country: "US",
    receiptEmail: "ada@example.com",
    meta: { gift: true, tags: ["stationery", 2], nested: { ok: null } },
  });
  assert.deepEqual({ totalCents: created.order.totalCents, email: created.receiptEmail, metaKeys: created.metaKeys }, { totalCents: 1200, email: "ada@example.com", metaKeys: 3 });

  // Standard Schema / Zod escape hatch with cross-field refinement.
  await assert.rejects(ada.functions.schedule({ id: "ada-1", from: "2026-05-10", to: "2026-05-05" }), /from must be on or before to/);
  assert.deepEqual(await ada.functions.schedule({ id: "ada-1", from: "2026-05-05", to: "2026-05-10" }), { id: "ada-1", from: "2026-05-05", to: "2026-05-10" });

  // Confirmed destructive remove: ownership before prompt, exact prompt matching, 1 lookup per HTTP round (0 in handler).
  await assert.rejects(eve.functions.remove({ id: "ada-1" }), /You have no order ada-1\./);
  await assert.rejects(
    ada.functions.remove({ id: "ada-1" }, { confirm: "Wrong question?" }),
    /was expected to ask "Wrong question\?", and asked "Cancel the order for a desk lamp\? This cannot be undone\."/,
  );
  await assert.rejects(ada.functions.greet({ name: "Ada" }, { confirm: "Should not ask" }), /ran without asking/);
  lookups = 0;
  assert.deepEqual(
    await ada.functions.remove({ id: "ada-1" }, { confirm: "Cancel the order for a desk lamp? This cannot be undone." }),
    { removed: "ada-1", item: "a desk lamp" },
  );
  assert.equal(lookups, 2);

  // Explicitly unconfirmed destructive function and internal error redaction.
  assert.deepEqual(await ada.functions.clearCache(), { cleared: 7 });
  const crashedRes = await ada.callTool({ name: "crashInternal", arguments: {} });
  assert.equal(crashedRes.resultType, "complete");
  if (crashedRes.resultType === "complete") {
    assert.equal(crashedRes.isError, true);
    const msg = crashedRes.content[0]?.type === "text" ? crashedRes.content[0].text : "";
    assert.doesNotMatch(msg, /SELECT secret_key/);
    assert.match(msg, /crashInternal failed\. The app's logs have the cause, under [0-9a-f-]{36}\./);
  }
});

test("fn.register coexists cleanly with raw McpServer tools and supports confirmation", async t => {
  /** Purge a staging key after confirmation. */
  const purgeKey = fn.destructive(
    ({ key }: { /** Key to purge. */ key: string }, _ctx: Confirmed): { purged: string } => ({ purged: key }),
    { confirm: ({ key }) => ask(`Purge staging key ${key}?`) },
  );
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "com.example/mixed", version: "0.1.0", description: "Mixed server" });
    fn.register(server, { purgeKey });
    server.registerTool(
      "raw_echo",
      { description: "Raw MCP tool.", inputSchema: z.strictObject({ text: z.string() }) },
      ({ text }) => ({ content: [{ type: "text", text }] }),
    );
    return server;
  });

  const client = await testApp(handler, { principal: { subject: "ada" } });
  t.after(() => client[Symbol.asyncDispose]());
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), ["purgeKey", "raw_echo"]);

  const res = await client.callTool({ name: "purgeKey", arguments: { key: "k1" } }, { elicit: () => ({ action: "accept" }) });
  assert.equal(res.resultType, "complete");
  if (res.resultType === "complete") assert.deepEqual(res.structuredContent, { purged: "k1" });

  const rawRes = await client.callTool({ name: "raw_echo", arguments: { text: "hi" } });
  assert.equal(rawRes.resultType, "complete");
  if (rawRes.resultType === "complete") assert.deepEqual(rawRes.content, [{ type: "text", text: "hi" }]);
});

test("App handles directory URL, HTML file URL, Page object, missing page build error, and holon-serve load()", async t => {
  const dir = temporary(t);
  const distDir = join(dir, "dist");
  mkdirSync(distDir, { recursive: true });
  const htmlPath = join(distDir, "index.html");
  writeFileSync(htmlPath, "<h1>Orders UI</h1>");
  const distUrl = pathToFileURL(`${distDir}/`);

  /** Open the UI. */
  const open = fn.read((): { ok: boolean } => ({ ok: true }), { page: true });

  const dirApp = new App({
    name: "com.example/page-dir",
    version: "0.1.0",
    description: "Directory page app",
    page: distUrl,
    setup(server) {
      server.registerResource(
        "Info",
        "data://info",
        { mimeType: "application/json" },
        async () => ({ contents: [{ uri: "data://info", mimeType: "application/json", text: JSON.stringify({ version: 2 }) }] }),
      );
    },
    functions: { open },
  });
  assert.equal(dirApp.frontend?.href, distUrl.href);

  const { endpoint } = await serveMcp(t, () => dirApp.createServer());
  const host = await connectClient(t, endpoint, { name: "host" });
  assert.deepEqual(host.getServerCapabilities()?.extensions, { "io.modelcontextprotocol/ui": {} });
  const { tools: [openTool] } = await host.listTools();
  assert.deepEqual((openTool!._meta as { ui: { resourceUri: string } }).ui, { resourceUri: "ui://page" });
  assert.equal(((await host.readResource({ uri: "ui://page" })).contents[0] as { text: string }).text, "<h1>Orders UI</h1>");

  const pageClient = await testApp(dirApp);
  t.after(() => pageClient[Symbol.asyncDispose]());
  assert.equal(await pageClient.read("ui://page"), "<h1>Orders UI</h1>");
  assert.deepEqual(await pageClient.read("data://info"), { version: 2 });

  const fileApp = new App({ name: "com.example/page-file", version: "0.1.0", description: "File page app", page: pathToFileURL(htmlPath), functions: { open } });
  assert.equal(fileApp.frontend?.href, distUrl.href);

  const missingApp = new App({
    name: "com.example/page-missing",
    version: "0.1.0",
    description: "Missing page app",
    page: createPage(pathToFileURL(join(dir, "unbuilt", "index.html"))),
    functions: { open },
  });
  assert.equal(missingApp.frontend, undefined);
  const missingHost = await connectClient(t, (await serveMcp(t, () => missingApp.createServer())).endpoint, { name: "host" });
  await assert.rejects(missingHost.readResource({ uri: "ui://page" }), err => {
    const msg = (err as Error).message;
    assert.match(msg, /The app's page has not been built\./);
    assert.doesNotMatch(msg, /ENOENT|unbuilt/);
    return true;
  });

  // `load()` in holon-sh/serve picks up `app.default.frontend` without a separate `export const frontend`.
  const entry = join(dir, "entry.mjs");
  const appModuleUrl = new URL("../packages/node/dist/app.js", import.meta.url).href;
  writeFileSync(
    entry,
    `import { App, fn } from ${JSON.stringify(appModuleUrl)};
globalThis[Symbol.for("holon.signatures")] = { [new URL(import.meta.url).pathname]: { ping: { description: "Ping.", noInput: true, outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false } } } };
export default new App({ name: "com.example/loaded", version: "0.1.0", description: "Loaded app", page: new URL("./dist/", import.meta.url), functions: { ping: fn.read(() => ({ ok: true })) } });\n`,
  );
  const loaded = await load(entry);
  assert.equal(loaded.frontend?.href, distUrl.href);
  await loaded.default.close?.();
});

test("direct calls on Standard Schema tools validate and transform, MCP stays single-pass, and optional ctx works", async t => {
  let validateCount = 0;
  const DateInput = z.strictObject({
    date: z.iso.date().transform(s => (validateCount++, new Date(`${s}T00:00:00.000Z`))),
  });
  /** Parse date via sync Standard Schema. */
  const parseDate = fn.read({ input: DateInput, run({ date }): { iso: string } { return { iso: date.toISOString() }; } });

  const asyncSchema = {
    "~standard": {
      version: 1 as const,
      vendor: "test",
      types: undefined as unknown as { input: { n: string }; output: { n: number } },
      async validate(value: unknown) {
        const n = (value as { n?: unknown })?.n;
        return typeof n === "string" && /^\d+$/.test(n) ? { value: { n: Number(n) } } : { issues: [{ message: "n must be digits" }] };
      },
    },
  };
  const parseAsync = fn.read({ input: asyncSchema, run({ n }): { doubled: number } { return { doubled: n * 2 }; } });

  /** Greet with optional Context so it can also run locally. */
  function greetOptional({ name }: { /** Name. */ name: string }, ctx?: Context): { greeting: string; sub: string | null } {
    return { greeting: `Hi ${name}`, sub: ctx?.principal?.subject ?? null };
  }

  const fakeCtx: Context = { principal: null, caller: null, origin: null, signal: new AbortController().signal, mcp: {} as Context["mcp"] };
  assert.deepEqual(await parseDate({ date: "2026-06-15" }, fakeCtx), { iso: "2026-06-15T00:00:00.000Z" });
  await assert.rejects(parseDate({ date: "bad-date" }, fakeCtx), err => err instanceof ToolError);
  assert.deepEqual(await parseAsync({ n: "21" }, fakeCtx), { doubled: 42 });
  await assert.rejects(parseAsync({ n: "nope" }, fakeCtx), err => err instanceof ToolError && /n must be digits/.test(err.message));
  assert.deepEqual(greetOptional({ name: "Ada" }), { greeting: "Hi Ada", sub: null });

  const client = await testApp(
    new App({
      name: "com.example/direct-and-opt",
      version: "0.1.0",
      description: "Direct call and optional context tests",
      functions: { parseDate, greetOptional: fn.read(greetOptional) },
    }),
    { principal: { subject: "ada" } },
  );
  t.after(() => client[Symbol.asyncDispose]());

  validateCount = 0;
  assert.deepEqual(await client.functions.parseDate({ date: "2026-07-01" }), { iso: "2026-07-01T00:00:00.000Z" });
  assert.equal(validateCount, 1);
  assert.deepEqual(await client.functions.greetOptional({ name: "Ada" }), { greeting: "Hi Ada", sub: "ada" });
});
