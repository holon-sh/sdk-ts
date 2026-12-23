import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { derive, deriveAll, MissingTypeScript } from "holon-sh/signatures";
import { temporary } from "./helpers.ts";

const repoNodeModules = join(import.meta.dirname, "..", "node_modules");
const STRICT_TSCONFIG = {
  compilerOptions: { target: "es2024", lib: ["es2024"], module: "nodenext", strict: true, noEmit: true, allowImportingTsExtensions: true },
  include: ["**/*.ts"],
};

function setupProject(t: TestContext, files: Record<string, string>, { linkNodeModules = true } = {}): string {
  const dir = temporary(t);
  if (linkNodeModules) symlinkSync(repoNodeModules, join(dir, "node_modules"));
  const all: Record<string, string> = {
    "package.json": JSON.stringify({ name: "sig-test", private: true, type: "module" }),
    "tsconfig.json": JSON.stringify(STRICT_TSCONFIG),
    ...files,
  };
  for (const [rel, content] of Object.entries(all)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

test("derive accumulates map-keyed constraints and refuses unsatisfiable or invalid bounds", t => {
  const goodDir = setupProject(t, {
    "server.ts": `
import { App, fn, type Format, type Integer, type Maximum, type MaxItems, type MaxLength, type Minimum, type MinItems, type MinLength, type Pattern } from "holon-sh/app";
type Cents = number & Integer & Minimum<0>;
type TightCents = Cents & Minimum<10> & Maximum<500> & Maximum<200>;
type Tag = string & MinLength<2> & MaxLength<20> & Pattern<"^[a-z]+$">;
/** Create item. */
function create({ amount, tags, email, nullableCents, priceMap }: {
  /** Amount. */ amount: TightCents;
  /** Tags. */ tags: Tag[] & MinItems<1> & MaxItems<5>;
  /** Email. */ email: string & Format<"email">;
  /** Nullable cents. */ nullableCents: Cents | null;
  /** Price map. */ priceMap: Record<string, Cents>;
}): { ok: boolean } { void [amount, tags, email, nullableCents, priceMap]; return { ok: true }; }
export default new App({ name: "c", version: "1", description: "c", functions: { create: fn.write(create) } });`,
  });

  const props = (derive(join(goodDir, "server.ts")).create!.inputSchema as { properties: Record<string, unknown> }).properties;
  assert.deepEqual(props.amount, { description: "Amount.", type: "integer", minimum: 10, maximum: 200 });
  assert.deepEqual(props.tags, { description: "Tags.", type: "array", items: { type: "string", minLength: 2, maxLength: 20, pattern: "^[a-z]+$" }, minItems: 1, maxItems: 5 });
  assert.deepEqual(props.email, { description: "Email.", type: "string", format: "email" });
  assert.deepEqual(props.nullableCents, { description: "Nullable cents.", anyOf: [{ type: "null" }, { type: "integer", minimum: 0 }] });
  assert.deepEqual(props.priceMap, { description: "Price map.", type: "object", properties: {}, additionalProperties: { type: "integer", minimum: 0 } });

  const badDir = setupProject(t, {
    "bad.ts": `
import { App, fn, type Format, type Integer, type Maximum, type MaxItems, type MaxLength, type Minimum, type MinItems, type MinLength, type Pattern } from "holon-sh/app";
/** Bad bounds. */
function bad(x: {
  a: number & Minimum<10> & Maximum<5>;
  b: number & Integer & Minimum<1.2> & Maximum<1.8>;
  c: string & MinLength<5> & MaxLength<2>;
  d: string[] & MinItems<4> & MaxItems<1>;
  e: (1.5 | 2.5) & Integer;
  f: string & Pattern<"[invalid">;
  g: string & MinLength<-1>;
  h: string & Format<"email"> & Format<"uuid">;
}): { ok: boolean } { void x; return { ok: true }; }
export default new App({ name: "b", version: "1", description: "b", functions: { bad: fn.read(bad) } });`,
  });

  assert.throws(() => derive(join(badDir, "bad.ts")), err => {
    const msg = (err as Error).message;
    for (const pat of [
      /bad input\.a:.*minimum \(10\) exceeds maximum \(5\)/,
      /bad input\.b:.*no integer between 1\.2 and 1\.8/,
      /bad input\.c:.*minLength \(5\) exceeds maxLength \(2\)/,
      /bad input\.d:.*minItems \(4\) exceeds maxItems \(1\)/,
      /bad input\.e:.*does not satisfy Integer/,
      /bad input\.f:.*not a valid ECMA-262 regular expression/,
      /bad input\.g:.*non-negative integer/,
      /bad input\.h:.*conflicting string formats/,
    ]) assert.match(msg, pat);
    return true;
  });
});

test("derive refuses private/protected class fields, missing written return types (even aliased), 3+ params, bad param 2, Context in input, enum, mutable bindings, and reserved names", t => {
  const dir = setupProject(t, {
    "bad.ts": `
import { App, ask, fn, type Confirmed, type Context } from "holon-sh/app";
class SecretUser { id = "1"; private passwordHash = "secret"; protected internalKey = "key"; constructor(private ctorSecret: string) {} }
enum Status { Open = "open" }
/** Class leak. */ function classLeak(): { user: SecretUser } { return { user: new SecretUser("x") }; }
/** Missing return type aliased. */ function rawNoRet({ id }: { id: string }, _ctx: Confirmed) { return { id, ssn: "000" }; }
const wrappedNoRet = fn.destructive(rawNoRet, { confirm: ({ id }) => ask(\`Del \${id}?\`) });
const reboundNoRet = wrappedNoRet;
/** Three params. */ function threeParams(a: { x: string }, b: Context, c: number): { ok: boolean } { void [a, b, c]; return { ok: true }; }
/** Bad second param. */ function badSecond({ q }: { q: string }, opts: { limit: number }): { ok: boolean } { void [q, opts]; return { ok: true }; }
/** Context as input param. */ function ctxAsInput(ctx: Context, other: Context): { ok: boolean } { void [ctx, other]; return { ok: true }; }
/** Spoofed caller property. */ function spoofCaller({ caller }: { caller: Context["caller"] }): { ok: boolean } { void caller; return { ok: true }; }
/** Enum param. */ function enumParam({ s }: { s: Status }): { ok: boolean } { void s; return { ok: true }; }
/** Reassigned function decl. */ function reassigned(): string { return "safe"; }
reassigned = () => "evil";
let mutableLet = fn.read((): string => "safe");
let { peek } = { peek: fn.read((): string => "safe") };
/** Ok. */ function okFn(): { ok: boolean } { return { ok: true }; }
/** Any output. */ function anyOut(): { x: any } { return { x: 1 }; }
/** Unknown input. */ function unknownIn({ x }: { x: unknown }): { ok: boolean } { void x; return { ok: true }; }
export default new App({
  name: "bad", version: "0.1.0", description: "bad",
  functions: {
    classLeak: fn.read(classLeak), reboundNoRet: (reboundNoRet),
    threeParams: fn.read(threeParams as never), badSecond: fn.read(badSecond as never), ctxAsInput: fn.read(ctxAsInput as never),
    spoofCaller: fn.read(spoofCaller), enumParam: fn.read(enumParam), reassigned: fn.read(reassigned),
    mutableLet, peek, then: fn.read(okFn), toJSON: fn.read(okFn), constructor: fn.read(okFn),
    anyOut: fn.read(anyOut), unknownIn: fn.read(unknownIn),
  },
});`,
  });

  assert.throws(() => derive(join(dir, "bad.ts")), err => {
    const msg = (err as Error).message;
    for (const pat of [
      /classLeak result\.user\.passwordHash: private or protected/,
      /classLeak result\.user\.internalKey: private or protected/,
      /classLeak result\.user\.ctorSecret: private or protected/,
      /reboundNoRet result: write an explicit return type/,
      /threeParams: takes at most two parameters/,
      /badSecond: second parameter must be Context or Confirmed/,
      /ctxAsInput: Context, Confirmed, Principal, or Caller cannot be the input parameter/,
      /spoofCaller input\.caller: Holon identity\/context cannot be an input argument/,
      /enumParam input\.s: TypeScript enum is not supported/,
      /reassigned: function declaration is reassigned/,
      /mutableLet: declared with let\/var/,
      /peek: declared with let\/var/,
      /then: "then" is a reserved JavaScript name/,
      /toJSON: "toJSON" is a reserved JavaScript name/,
      /constructor: "constructor" is a reserved JavaScript name/,
      /anyOut result\.x: any says nothing/,
      /unknownIn input\.x: unknown says nothing/,
    ]) assert.match(msg, pat);
    return true;
  });
});

test("derive accepts solution-style tsconfig (with JSONC comments), Readonly<Context>, ?: never unions, branded primitives, recursive Json, and deriveAll", t => {
  const dir = setupProject(t, {
    "tsconfig.json": `// Solution-style root tsconfig\n{ "files": [], "references": [ { "path": "./tsconfig.app.json" }, ], }`,
    "tsconfig.app.json": JSON.stringify({ ...STRICT_TSCONFIG, include: ["src/**/*.ts"] }),
    "src/server.ts": `
import { App, fn, type Context, type Json } from "holon-sh/app";
type OrderId = string & { readonly __brand: "OrderId" };
type Score = number & { readonly __brand: "Score" };
type Discriminated = { kind: "ok"; id: OrderId; score: Score; error?: never } | { kind: "err"; error: string; id?: never; score?: never };
/** Readonly context check. */
function who(ctx: Readonly<Context>): { sub: string | null } { return { sub: ctx.principal?.subject ?? null }; }
/** Return branded string. */
function makeId(): OrderId { return "ord-1" as OrderId; }
/** Discriminated never union and recursive Json. */
function inspect({ payload = null }: { /** Free-form JSON. */ payload?: Json } = {}): Discriminated {
  void payload;
  return { kind: "ok", id: "ord-1" as OrderId, score: 10 as Score };
}
export default new App({ name: "sol", version: "0.1.0", description: "Solution", functions: { who: fn.read(who), makeId: fn.read(makeId), inspect: fn.read(inspect) } });`,
  });

  const bundle = deriveAll(dir);
  assert.equal(bundle.version, 1);
  const sigs = bundle.files["src/server.ts"]!;
  assert.equal(sigs.who!.noInput, true);
  assert.equal(sigs.makeId!.text, true);
  assert.ok(sigs.inspect!.inputSchema?.$defs && "Json" in (sigs.inspect!.inputSchema.$defs as Record<string, unknown>));
  const branches = sigs.inspect!.outputSchema!.anyOf as Array<{ properties: Record<string, unknown>; required: string[] }>;
  assert.equal(branches.length, 2);
  const okBranch = branches.find(b => b.required.includes("id"))!;
  assert.deepEqual(Object.keys(okBranch.properties).sort(), ["id", "kind", "score"]);
  assert.deepEqual(okBranch.properties.score, { type: "number" });
});

test("derive materializes missing options.clients (#holon-sh) temporarily and cleans up only what it created", t => {
  const dir = setupProject(t, {
    "package.json": JSON.stringify({ name: "checkout", private: true, type: "module", imports: { "#holon-sh": "./generated/holon-sh/index.js" } }),
    "existing.d.ts": "export type Existing = { keep: true };\n",
    "server.ts": `
import { App, fn } from "holon-sh/app";
import type { OrderSummary } from "#holon-sh";
/** Summarize an order. */
function summarize({ order }: { /** Upstream order. */ order: OrderSummary }): { summary: OrderSummary } { return { summary: order }; }
export default new App({ name: "com.example/checkout", version: "0.1.0", description: "Checkout", functions: { summarize: fn.read(summarize) } });`,
  });

  assert.equal(existsSync(join(dir, "generated")), false);
  const sigs = derive(join(dir, "server.ts"), {
    clients: {
      "generated/holon-sh/index.d.ts": "export interface OrderSummary { id: string; totalCents: number; }\n",
      "existing.d.ts": "// MUST NOT OVERWRITE EXISTING FILE",
    },
  });
  assert.ok(sigs.summarize?.outputSchema?.$defs && "OrderSummary" in (sigs.summarize.outputSchema.$defs as Record<string, unknown>));
  assert.equal(existsSync(join(dir, "generated")), false);
  assert.equal(readFileSync(join(dir, "existing.d.ts"), "utf8"), "export type Existing = { keep: true };\n");
});

test("derive allows type-only exports in namespace spreads while refusing non-fn helpers and export let", t => {
  const goodDir = setupProject(t, {
    "tools/health.ts": `
import { fn, type Context } from "holon-sh/app";
export interface HealthView { ok: boolean; from: string | null }
export type HealthTag = "ok";
/** Health check. */
export const ping = fn.read(({ caller }: Context): HealthView => ({ ok: true, from: caller?.app ?? null }));`,
    "server.ts": `import { App } from "holon-sh/app";\nimport * as health from "./tools/health.ts";\nexport default new App({ name: "ns", version: "0.1.0", description: "ns", functions: { ...health } });`,
  });
  const goodSigs = derive(join(goodDir, "server.ts"));
  assert.equal(goodSigs.ping?.noInput, true);
  assert.equal(goodSigs.ping?.description, "Health check.");

  const badDir = setupProject(t, {
    "tools/mixed.ts": `
import { fn } from "holon-sh/app";
export function helperNotATool(): string { return "nope"; }
/** Mutable exported tool. */
export let swapped = fn.read((): { ok: boolean } => ({ ok: true }));`,
    "server.ts": `import { App } from "holon-sh/app";\nimport * as mixed from "./tools/mixed.ts";\nexport default new App({ name: "ns-bad", version: "0.1.0", description: "ns-bad", functions: { ...mixed } });`,
  });
  assert.throws(() => derive(join(badDir, "server.ts")), err => {
    const msg = (err as Error).message;
    assert.match(msg, /helperNotATool: exported from namespace without fn\.read, fn\.write, or fn\.destructive/);
    assert.match(msg, /swapped: declared with let\/var/);
    return true;
  });
});

test("derive allocates distinct $defs keys without overwriting colliding names or SDK Json in either traversal order", t => {
  const dir = setupProject(t, {
    "server.ts": `
import { App, fn, type Json as HolonJson } from "holon-sh/app";
interface Item<T> { value: T }
interface Item_2 { flag: boolean }
interface Json { tag: string }
interface NestedJson { tag: string; extra: HolonJson }
/** Order A. */ function itemsA(x: { a: Item<string>; b: Item<number>; c: Item_2 }): { ok: boolean } { void x; return { ok: true }; }
/** Order B. */ function itemsB(x: { c: Item_2; a: Item<string>; b: Item<number> }): { ok: boolean } { void x; return { ok: true }; }
/** Json A. */ function jsonA(x: { local: Json; free: HolonJson }): { ok: boolean } { void x; return { ok: true }; }
/** Json B. */ function jsonB(x: { free: HolonJson; local: Json }): { ok: boolean } { void x; return { ok: true }; }
/** Nested. */ function jsonNested(x: { nested: NestedJson }): { ok: boolean } { void x; return { ok: true }; }
export default new App({ name: "defs", version: "0.1.0", description: "defs", functions: { itemsA: fn.read(itemsA), itemsB: fn.read(itemsB), jsonA: fn.read(jsonA), jsonB: fn.read(jsonB), jsonNested: fn.read(jsonNested) } });`,
  });

  const sigs = derive(join(dir, "server.ts"));
  const resolveRef = (schema: Record<string, any>, propName: string) => {
    const ref: string = schema.properties[propName].$ref;
    assert.ok(ref?.startsWith("#/$defs/"));
    const key = ref.slice("#/$defs/".length);
    return { key, def: schema.$defs[key] };
  };

  for (const fnName of ["itemsA", "itemsB"] as const) {
    const schema = sigs[fnName]!.inputSchema as Record<string, any>;
    const [a, b, c] = ["a", "b", "c"].map(p => resolveRef(schema, p));
    assert.equal(new Set([a!.key, b!.key, c!.key]).size, 3);
    assert.deepEqual(a!.def.properties.value, { type: "string" });
    assert.deepEqual(b!.def.properties.value, { type: "number" });
    assert.deepEqual(c!.def.properties.flag, { type: "boolean" });
  }
  for (const fnName of ["jsonA", "jsonB"] as const) {
    const schema = sigs[fnName]!.inputSchema as Record<string, any>;
    const local = resolveRef(schema, "local");
    const free = resolveRef(schema, "free");
    assert.notEqual(local.key, free.key);
    assert.deepEqual(local.def.properties.tag, { type: "string" });
    assert.ok(free.def.anyOf.some((b: any) => b.type === "array" && b.items?.$ref === `#/$defs/${free.key}`));
  }
  const nestedSchema = sigs.jsonNested!.inputSchema as Record<string, any>;
  const innerRef: string = resolveRef(nestedSchema, "nested").def.properties.extra.$ref;
  assert.ok(Array.isArray(nestedSchema.$defs[innerRef.slice("#/$defs/".length)].anyOf));
});

test("deriveAll skips non-strict unrelated projects in a solution tsconfig while still rejecting non-strict app projects", t => {
  const nonStrict = { compilerOptions: { target: "es2024", module: "nodenext", strict: false, strictNullChecks: false, noEmit: true } };
  const appSrc = `import { App, fn } from "holon-sh/app";\n/** Ping. */ function ping(): { ok: boolean } { return { ok: true }; }\nexport default new App({ name: "srv", version: "0.1.0", description: "srv", functions: { ping: fn.read(ping) } });`;

  const okDir = setupProject(t, {
    "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./tsconfig.web.json" }, { path: "./tsconfig.server.json" }] }),
    "tsconfig.web.json": JSON.stringify({ ...nonStrict, include: ["web/**/*.ts"] }),
    "tsconfig.server.json": JSON.stringify({ ...STRICT_TSCONFIG, include: ["server/**/*.ts"] }),
    "web/app.ts": `export const greeting = "hello frontend";\n`,
    "server/index.ts": appSrc,
  });
  const bundle = deriveAll(okDir);
  assert.deepEqual(Object.keys(bundle.files), ["server/index.ts"]);
  assert.equal(bundle.files["server/index.ts"]!.ping?.noInput, true);

  const badDir = setupProject(t, {
    "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./tsconfig.server.json" }] }),
    "tsconfig.server.json": JSON.stringify({ ...nonStrict, include: ["server.ts"] }),
    "server.ts": appSrc,
  });
  assert.throws(() => deriveAll(badDir), /strict or strictNullChecks is required/);
});

test("derive accepts optional Context and Confirmed parameters while still rejecting required undefined inputs", t => {
  const goodDir = setupProject(t, {
    "server.ts": `
import { z } from "zod";
import { App, ask, fn, type Confirmed, type Context } from "holon-sh/app";
const In = z.strictObject({ id: z.string() });
/** Single optional Context. */ function singleOptCtx(ctx?: Context): { has: boolean } { return { has: Boolean(ctx) }; }
/** Single optional Confirmed. */ function singleOptConf(ctx?: Confirmed): { has: boolean } { return { has: Boolean(ctx) }; }
/** Two-param optional Context. */ function twoOptCtx({ name }: { name: string }, ctx?: Context): { name: string; sub: string | null } { return { name, sub: ctx?.principal?.subject ?? null }; }
/** Two-param optional Confirmed. */ function twoOptConf({ id }: { id: string }, ctx?: Confirmed<string>): { id: string; val: string } { return { id, val: ctx?.value ?? "" }; }
/** Schema optional Context. */ const schemaOptCtx = fn.read({ input: In, run({ id }, ctx?: Context): { id: string; has: boolean } { return { id, has: Boolean(ctx) }; } });
/** Schema optional Confirmed. */ const schemaOptConf = fn.destructive({ input: In, confirm: ({ id }) => ask(\`Del \${id}?\`, id), run({ id }, ctx?: Confirmed<string>): { id: string; val: string } { return { id, val: ctx?.value ?? "" }; } });
export default new App({
  name: "opt-ctx", version: "0.1.0", description: "opt",
  functions: {
    singleOptCtx: fn.read(singleOptCtx),
    singleOptConf: fn.destructive(singleOptConf, { confirm: () => ask("Sure?") }),
    twoOptCtx: fn.read(twoOptCtx),
    twoOptConf: fn.destructive(twoOptConf, { confirm: ({ id }) => ask(\`Del \${id}?\`, id) }),
    schemaOptCtx, schemaOptConf,
  },
});`,
  });

  const sigs = derive(join(goodDir, "server.ts"));
  assert.equal(sigs.singleOptCtx?.noInput, true);
  assert.equal(sigs.singleOptCtx?.confirmed, undefined);
  assert.equal(sigs.singleOptConf?.noInput, true);
  assert.equal(sigs.singleOptConf?.confirmed, true);
  assert.equal(sigs.twoOptCtx?.noInput, undefined);
  assert.equal(sigs.twoOptCtx?.confirmed, undefined);
  assert.equal(sigs.twoOptConf?.confirmed, true);
  assert.equal(sigs.schemaOptCtx?.customInput, true);
  assert.equal(sigs.schemaOptCtx?.confirmed, undefined);
  assert.equal(sigs.schemaOptConf?.customInput, true);
  assert.equal(sigs.schemaOptConf?.confirmed, true);

  const badDir = setupProject(t, {
    "bad.ts": `import { App, fn } from "holon-sh/app";\n/** Req undef. */ function reqUndef(input: { id: string } | undefined): { ok: boolean } { void input; return { ok: true }; }\nexport default new App({ name: "bad", version: "0.1.0", description: "bad", functions: { reqUndef: fn.read(reqUndef) } });`,
  });
  assert.throws(() => derive(join(badDir, "bad.ts")), /undefined is not JSON/);
});

test("derive throws MissingTypeScript when TypeScript 7.1+ is unavailable", t => {
  const dir = setupProject(t, { "server.ts": "export {};\n" }, { linkNodeModules: false });
  assert.throws(() => derive(join(dir, "server.ts")), MissingTypeScript);
});
