import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { App, ask, fn, type Confirmed, type Context, type Json as HolonJson } from "holon-sh/app";
import { deriveAll } from "holon-sh/signatures";
import { testApp, type TestApp } from "holon-sh/testing";
import { temporary } from "./helpers.ts";

async function expectToolError(client: TestApp<any>, name: string, args: Record<string, unknown>, match: RegExp, deny?: RegExp): Promise<void> {
  const res = await client.callTool({ name, arguments: args });
  assert.equal(res.resultType, "complete");
  if (res.resultType === "complete") {
    assert.equal(res.isError, true, `${name} must fail closed`);
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";
    assert.match(text, match);
    if (deny) assert.doesNotMatch(text, deny);
  }
}

// 1. Zero-arg wire rejection, declaredOnly projection, own __proto__, and relocated SDK Json $defs key.

interface PublicUser { id: string; name: string }
interface DetailedUser { id: string; email?: string; ssn?: string }
interface ShortBranch { id: string; displayName: string }
interface LongBranch { id: string; role: string; flags: number }
interface Json { tag: string }

/** Wipe expired entries. */
function wipeAll(): { wiped: number } { return { wiped: 1 }; }
/** Return NaN on nullable number field. */
function returnNaN(): { score: number | null } { return { score: Number.NaN }; }
/** Return Infinity on nullable number field. */
function returnInfinity(): { score: number | null } { return { score: Number.POSITIVE_INFINITY }; }
/** Return invalid Date on nullable Date field. */
function returnInvalidDate(): { at: Date | null } { return { at: new Date("not-a-date") }; }
/** Return a DB row matching an ambiguous union with extra PII fields. */
function returnAmbiguousPii(): { user: PublicUser | DetailedUser } {
  return { user: { id: "u1", name: "Ada", email: "ada@private.test", ssn: "123-45-6789" } as PublicUser };
}
/** Return a row matching both branches of an undiscriminated union. */
function returnBranchFlip(): { user: ShortBranch | LongBranch } {
  return { user: { id: "u1", displayName: "Ada", role: "admin", flags: 7 } as ShortBranch };
}
/** Honestly return exact PublicUser without extra fields. */
function returnExactPublic(): { user: PublicUser | DetailedUser } { return { user: { id: "u1", name: "Ada" } }; }
/** Return both a user-defined Json interface and SDK free-form Json carrying an own __proto__ key. */
function returnProtoAndLocalJson(): { local: Json; free: HolonJson } {
  return {
    local: { tag: "safe", secret: "stripped" } as Json,
    free: JSON.parse('{"a":1,"__proto__":{"kept":true}}') as HolonJson,
  };
}

const projectionApp = new App({
  name: "com.example/projection",
  version: "0.1.0",
  description: "Wire and output projection security tests",
  functions: {
    wipeAll: fn.destructive(wipeAll, { confirm: false }),
    returnNaN: fn.read(returnNaN),
    returnInfinity: fn.read(returnInfinity),
    returnInvalidDate: fn.read(returnInvalidDate),
    returnAmbiguousPii: fn.read(returnAmbiguousPii),
    returnBranchFlip: fn.read(returnBranchFlip),
    returnExactPublic: fn.read(returnExactPublic),
    returnProtoAndLocalJson: fn.read(returnProtoAndLocalJson),
  },
});

test("zero-arg wire rejection, declaredOnly fail-closed projection, and own __proto__ with relocated Json $defs", async t => {
  const client = await testApp(projectionApp);
  t.after(() => client[Symbol.asyncDispose]());

  await expectToolError(client, "wipeAll", { onlyExpired: true, dryRun: true }, /Unexpected argument/, /False boolean schema/);
  for (const name of ["returnNaN", "returnInfinity", "returnInvalidDate", "returnAmbiguousPii", "returnBranchFlip"] as const) {
    await expectToolError(client, name, {}, /failed\. The app's logs have the cause/, /123-45-6789|ada@private\.test|admin/);
  }
  assert.deepEqual(await client.functions.returnExactPublic(), { user: { id: "u1", name: "Ada" } });

  const res = await client.callTool({ name: "returnProtoAndLocalJson", arguments: {} });
  assert.equal(res.resultType, "complete");
  if (res.resultType === "complete") {
    assert.equal(res.isError, undefined);
    const out = res.structuredContent as { local: Record<string, unknown>; free: Record<string, unknown> };
    assert.deepEqual(out.local, { tag: "safe" });
    assert.equal("secret" in out.local, false);
    assert.equal(out.free.a, 1);
    assert.equal(Object.hasOwn(out.free, "__proto__"), true);
    assert.deepEqual(out.free["__proto__"], { kept: true });
  }
});

// 2. Confirmation seal binding (caller.session, caller.app, raw wire args), token withholding, and plain-TS confirm arg cloning.

const purgedCutoffs: string[] = [];
const seenTagsInHandler: string[][] = [];
const CutoffSchema = z.strictObject({
  cutoff: z.iso.date().transform(s => new Date(`${s}T00:00:00.000Z`)),
});

/** Purge records before a cutoff date. */
const purgeBefore = fn.destructive({
  input: CutoffSchema,
  confirm: ({ cutoff }) => ask(`Purge records before ${cutoff.toISOString().slice(0, 10)}?`, cutoff.toISOString().slice(0, 10)),
  run(_input, { value: isoDate }: Confirmed<string>): { purgedBefore: string } {
    purgedCutoffs.push(isoDate);
    return { purgedBefore: isoDate };
  },
});

/** Delete tags with confirmation. */
const deleteTags = fn.destructive(
  ({ tags }: { /** Tags to delete. */ tags: string[] }, _ctx: Confirmed): { deleted: string[] } => {
    seenTagsInHandler.push([...tags]);
    return { deleted: tags };
  },
  {
    confirm: ({ tags }) => {
      tags.push("MUTATED_BY_CONFIRM");
      return ask("Delete these tags?");
    },
  },
);

/** Check authInfo.token withholding. */
function inspectToken(ctx: Context): { token: string } { return { token: ctx.mcp.http?.authInfo?.token ?? "" }; }

const confirmSecurityApp = new App({
  name: "com.example/confirm-security",
  version: "0.1.0",
  description: "Confirmation security tests",
  functions: { purgeBefore, deleteTags, inspectToken: fn.read(inspectToken) },
});

test("confirmation seal binds caller.session/app and raw wire args, isolates plain confirm args, and withholds token", async t => {
  purgedCutoffs.length = 0;
  seenTagsInHandler.length = 0;
  const victim = await testApp(confirmSecurityApp, { principal: { subject: "ada" }, caller: { session: "sess-victim", app: "web" } });
  t.after(() => victim[Symbol.asyncDispose]());
  const attackerSession = await victim.as({ subject: "ada" }, { caller: { session: "sess-attacker", app: "web" } });
  const attackerApp = await victim.as({ subject: "ada" }, { caller: { session: "sess-victim", app: "evil-app" } });

  const round1 = await victim.callTool({ name: "purgeBefore", arguments: { cutoff: "2020-01-01" } });
  assert.equal(round1.resultType, "input_required");
  const state = round1.requestState;
  assert.ok(state);

  // Reject replays across different caller.session, caller.app, or changed raw wire argument before Zod .transform().
  for (const [caller, cutoff, label] of [
    [attackerSession, "2020-01-01", "cross-session"],
    [attackerApp, "2020-01-01", "cross-app"],
    [victim, "2099-12-31", "changed-wire-arg"],
  ] as [TestApp<any>, string, string][]) {
    assert.equal(
      (await caller.callTool({
        name: "purgeBefore",
        arguments: { cutoff },
        requestState: state,
        inputResponses: { confirm: { action: "accept" } },
      })).resultType,
      "input_required",
      `${label} replay must be rejected`,
    );
  }
  assert.deepEqual(purgedCutoffs, []);

  // Legitimate round 2 with contentless `{ action: "accept" }` succeeds.
  const round2 = await victim.callTool({
    name: "purgeBefore",
    arguments: { cutoff: "2020-01-01" },
    requestState: state,
    inputResponses: { confirm: { action: "accept" } },
  });
  assert.equal(round2.resultType, "complete");
  if (round2.resultType === "complete") assert.deepEqual(round2.structuredContent, { purgedBefore: "2020-01-01" });
  assert.deepEqual(purgedCutoffs, ["2020-01-01"]);

  // Confirm callback receives cloned args on plain TS functions, and authInfo.token is withheld.
  assert.deepEqual(await victim.functions.deleteTags({ tags: ["a", "b"] }, { confirm: "Delete these tags?" }), { deleted: ["a", "b"] });
  assert.deepEqual(seenTagsInHandler, [["a", "b"]]);
  assert.deepEqual(await victim.functions.inspectToken(), { token: "" });
});

// 3. Runtime brand checks on Confirmed<T>, bare functions, and option validation.

test("runtime brand check rejects direct calls to confirmed functions, bare functions, and invalid options", () => {
  /** Direct-call target. */
  const removeFn = fn.destructive(
    ({ id }: { id: string }, { value }: Confirmed<string>): { removed: string } => ({ removed: `${id}:${value}` }),
    { confirm: ({ id }) => ask(`Remove ${id}?`, id) },
  );
  const fakeCtx = { principal: null, caller: null, origin: null, signal: new AbortController().signal, mcp: {} };
  for (const badCtx of [fakeCtx, { ...fakeCtx, value: "forged" }]) {
    assert.throws(() => (removeFn as unknown as (a: unknown, b: unknown) => unknown)({ id: "1" }, badCtx), /cannot be called directly without confirmation/);
  }

  function bareHelper(): { ok: boolean } { return { ok: true }; }
  const AppCtor = App;
  assert.throws(
    () => new AppCtor({ name: "bad", version: "0.1.0", description: "bad", functions: { bareHelper: bareHelper as never } }),
    /must be declared with fn\.read, fn\.write, or fn\.destructive/,
  );
  assert.throws(() => fn.read(bareHelper, { unknownOpt: true } as never), /does not accept option "unknownOpt"/);
  assert.throws(() => fn.destructive(bareHelper, { confirm: undefined } as never), /confirm must be a function or false/);
  assert.throws(
    () => fn.write({ input: z.strictObject({ id: z.string() }), clone: (x: unknown) => x, run: (x: unknown) => x } as never),
    /clone is only allowed with a confirm callback/,
  );
});

// 4. Multiple new App(...) call sites in one file (@sites) and child .as().close() isolation.

/** First version of ping. */
function pingV1(): { v: number } { return { v: 1 }; }
/** Second version of ping with an argument. */
function pingV2({ tag }: { /** Tag label. */ tag: string }): { v: number; tag: string } { return { v: 2, tag }; }

const sameFileApp1 = new App({ name: "com.example/site-1", version: "0.1.0", description: "Site 1", functions: { ping: fn.read(pingV1) } });
const sameFileApp2 = new App({ name: "com.example/site-2", version: "0.1.0", description: "Site 2", functions: { ping: fn.read(pingV2) } });

test("multiple new App() instances in the same file resolve independent @sites and child .as().close() preserves parent", async t => {
  const client1 = await testApp(sameFileApp1, { principal: { subject: "ada" }, caller: { session: "s1", app: "web" } });
  t.after(() => client1[Symbol.asyncDispose]());
  const client2 = await testApp(sameFileApp2);
  t.after(() => client2[Symbol.asyncDispose]());

  const child = await client1.as({ subject: "eve" });
  assert.deepEqual(await child.functions.ping(), { v: 1 });
  await child.close();
  assert.deepEqual(await client1.functions.ping(), { v: 1 });
  assert.deepEqual(await client2.functions.ping({ tag: "beta" }), { v: 2, tag: "beta" });
});

// 5. Frozen `.holon/signatures.json` boot without TypeScript, lazy crypto, and VM sandbox `Symbol.for("holon.signatures")`.

test("App boots from frozen .holon/signatures.json without TypeScript and never invokes crypto during construction", async t => {
  const dir = temporary(t);
  const appUrl = new URL("../packages/node/dist/app.js", import.meta.url).href;
  const appTypes = new URL("../packages/node/dist/app.d.ts", import.meta.url).href;
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "frozen-app", private: true, type: "module" }));
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "es2024", lib: ["es2024"], module: "nodenext", strict: true, noEmit: true, allowImportingTsExtensions: true,
        paths: { "holon-sh/app": [appTypes] },
      },
      include: ["*.ts"],
    }),
  );
  writeFileSync(
    join(dir, "server.ts"),
    `import { App, ask, fn, type Confirmed } from "holon-sh/app";
/** Echo text. */
function echo({ text }: { /** Input text. */ text: string }): { echoed: string } { return { echoed: text }; }
/** Delete item. */
function del({ id }: { /** Item id. */ id: string }, _ctx: Confirmed): { deleted: string } { return { deleted: id }; }
export default new App({ name: "com.example/frozen", version: "0.1.0", description: "Frozen", functions: { echo: fn.read(echo), del: fn.destructive(del, { confirm: ({ id }) => ask(\`Delete \${id}?\`) }) } });\n`,
  );

  symlinkSync(join(import.meta.dirname, "..", "node_modules"), join(dir, "node_modules"));
  const bundle = deriveAll(dir);
  rmSync(join(dir, "node_modules"));
  assert.equal(bundle.version, 1);
  assert.ok(bundle.files["server.ts"]);
  mkdirSync(join(dir, ".holon"), { recursive: true });
  writeFileSync(join(dir, ".holon", "signatures.json"), JSON.stringify(bundle, null, 2));

  // Rewrite import to dist/app.js so production boot runs with no node_modules or TypeScript in temp dir.
  writeFileSync(
    join(dir, "server.ts"),
    `import { App, ask, fn } from ${JSON.stringify(appUrl)};
function echo({ text }) { return { echoed: text }; }
function del({ id }) { return { deleted: id }; }
export default new App({ name: "com.example/frozen", version: "0.1.0", description: "Frozen", functions: { echo: fn.read(echo), del: fn.destructive(del, { confirm: ({ id }) => ask(\`Delete \${id}?\`) }) } });\n`,
  );

  const origRandomValues = crypto.getRandomValues.bind(crypto);
  let cryptoCalls = 0;
  crypto.getRandomValues = ((arr: Parameters<typeof crypto.getRandomValues>[0]) => (cryptoCalls++, origRandomValues(arr))) as typeof crypto.getRandomValues;
  try {
    const mod = (await import(pathToFileURL(join(dir, "server.ts")).href)) as { default: App<any> };
    assert.equal(cryptoCalls, 0, "new App() must not invoke crypto.getRandomValues");
    const client = await testApp(mod.default);
    t.after(() => client[Symbol.asyncDispose]());
    assert.deepEqual((await client.listTools()).tools.map(x => x.name).sort(), ["del", "echo"]);
    assert.equal(cryptoCalls, 0, "tools/list must not invoke crypto.getRandomValues");
    const echoed = await client.callTool({ name: "echo", arguments: { text: "hello" } });
    assert.equal(echoed.resultType, "complete");
    if (echoed.resultType === "complete") assert.deepEqual(echoed.structuredContent, { echoed: "hello" });
    assert.equal(cryptoCalls, 0, "unconfirmed tool call must not invoke crypto.getRandomValues");
    assert.equal((await client.callTool({ name: "del", arguments: { id: "x" } })).resultType, "input_required");
    assert.equal(cryptoCalls, 1, "first confirmed call initializes HMAC key lazily");
  } finally {
    crypto.getRandomValues = origRandomValues;
  }
});

test("Symbol.for('holon.signatures') resolves package-relative POSIX keys inside vm.SourceTextModule without touching disk", () => {
  const appModuleUrl = new URL("../packages/node/dist/app.js", import.meta.url).href;
  const script = `
import assert from "node:assert/strict";
import vm from "node:vm";
import * as appMod from ${JSON.stringify(appModuleUrl)};
globalThis[Symbol.for("holon.signatures")] = {
  version: 1,
  files: { "server.ts": { ping: { description: "Virtual ping.", noInput: true, outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false } } } },
};
const mod = new vm.SourceTextModule(\`
import { App, fn } from "holon-sh/app";
export default new App({ name: "com.example/vm-sandbox", version: "0.1.0", description: "VM sandbox", functions: { ping: fn.read(() => ({ ok: true })) } });
\`, { identifier: "file:///nonexistent-sandbox-root/server.ts" });
await mod.link(async spec => {
  assert.equal(spec, "holon-sh/app");
  return new vm.SyntheticModule(Object.keys(appMod), function () { for (const [k, v] of Object.entries(appMod)) this.setExport(k, v); });
});
await mod.evaluate();
const server = mod.namespace.default.createServer();
await server.close();
await mod.namespace.default.close();
console.log("VM_OK");
`;
  const out = execFileSync(process.execPath, ["--experimental-vm-modules", "--input-type=module", "-e", script], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  assert.match(out, /VM_OK/);
});

// 6. Confirmed Standard Schema isolation: clone(input) hook, fail-closed on non-cloneable outputs, and native structuredClone.

class PrivateCutoff {
  readonly #iso: string;
  readonly tags: string[];
  constructor(iso: string, tags: string[]) { this.#iso = iso; this.tags = tags; }
  label(): string { return `cutoff:${this.#iso}`; }
  clone(): PrivateCutoff { return new PrivateCutoff(this.#iso, [...this.tags]); }
}

let refSeq = 0;
const PrivateCutoffWithRefSchema = z
  .strictObject({ cutoff: z.iso.date(), tags: z.array(z.string()), ref: z.string().optional() })
  .transform(({ cutoff, tags, ref }) => ({ cutoff: new PrivateCutoff(cutoff, [...tags]), ref: ref ?? `REF-${++refSeq}` }));

const GetterTagsSchema = z.strictObject({ tags: z.array(z.string()) }).transform(({ tags }) => {
  const backed = [...tags];
  return { get tags() { return backed; } };
});

const StickyRegexSchema = z.strictObject({ text: z.string(), offset: z.number().int().min(0) }).transform(({ text, offset }) => {
  const pattern = /[a-z]+/y;
  pattern.lastIndex = offset;
  return { text, pattern };
});

let sharedRefSeq = 0;
const SharedDateMapSchema = z
  .strictObject({ cutoff: z.iso.date(), items: z.array(z.string()), ref: z.string().optional() })
  .transform(({ cutoff, items, ref }) => {
    const at = new Date(`${cutoff}T00:00:00.000Z`);
    return { at, batches: new Map([[at, [...items]]]), ref: ref ?? `SREF-${++sharedRefSeq}` };
  });

test("confirmed Standard Schema supports clone(input) for #private classes and sticky regex, fails closed without clone, and uses native structuredClone for plain/shared-Date data", async t => {
  refSeq = 0;
  sharedRefSeq = 0;
  let handlerSawInstance = false;
  let unclonedRan = false;

  /** Archive with explicit clone hook for #private class + generated ref. */
  const archiveCutoff = fn.destructive({
    input: PrivateCutoffWithRefSchema,
    clone: ({ cutoff, ref }) => ({ cutoff: cutoff.clone(), ref }),
    confirm: ({ cutoff, ref }) => {
      const label = cutoff.label();
      cutoff.tags.push("MUTATED_IN_CONFIRM");
      return ask(`Archive before ${label}?`, { label, ref });
    },
    run({ cutoff, ref }, { value }: Confirmed<{ label: string; ref: string }>): { label: string; tags: string[]; ref: string; refMatch: boolean } {
      handlerSawInstance = cutoff instanceof PrivateCutoff;
      return { label: cutoff.label(), tags: cutoff.tags, ref, refMatch: value.ref === ref && value.label === cutoff.label() };
    },
  });

  /** Class instance transform without clone fails closed before run executes. */
  const unclonedClass = fn.destructive({
    input: PrivateCutoffWithRefSchema,
    confirm: ({ cutoff }) => ask(`Delete ${cutoff.label()}?`),
    run(_input, _ctx: Confirmed): { ok: boolean } { unclonedRan = true; return { ok: true }; },
  });

  /** Getter-backed transform without clone fails closed before run executes. */
  const unclonedGetter = fn.destructive({
    input: GetterTagsSchema,
    confirm: input => ask(`Delete ${input.tags.length} tags?`),
    run(_input, _ctx: Confirmed): { ok: boolean } { unclonedRan = true; return { ok: true }; },
  });

  /** Sticky RegExp with nonzero lastIndex fails closed without clone. */
  const unclonedRegex = fn.destructive({
    input: StickyRegexSchema,
    confirm: ({ text, pattern }) => ask(`Match ${pattern.exec(text)?.[0] ?? "none"}?`),
    run(_input, _ctx: Confirmed): { ok: boolean } { unclonedRan = true; return { ok: true }; },
  });

  /** Sticky RegExp with clone preserving nonzero lastIndex. */
  const clonedRegex = fn.destructive({
    input: StickyRegexSchema,
    clone: ({ text, pattern }) => {
      const copy = new RegExp(pattern.source, pattern.flags);
      copy.lastIndex = pattern.lastIndex;
      return { text, pattern: copy };
    },
    confirm: ({ text, pattern }) => ask(`Match ${pattern.exec(text)?.[0] ?? "none"}?`),
    run({ text, pattern }, _ctx: Confirmed): { matched: string | null } {
      return { matched: pattern.exec(text)?.[0] ?? null };
    },
  });

  /** Shared Date map key + generated default works automatically via native structuredClone. */
  const scheduleBatch = fn.destructive({
    input: SharedDateMapSchema,
    confirm: ({ at, batches, ref }) => {
      const list = batches.get(at);
      assert.ok(list, "shared Date identity must survive structuredClone");
      list.push("MUTATED_IN_CONFIRM");
      return ask(`Schedule ${list.length - 1} items on ${at.toISOString().slice(0, 10)}?`, ref);
    },
    run({ at, batches, ref }, { value: confirmedRef }: Confirmed<string>): { count: number; ref: string; refMatch: boolean } {
      return { count: batches.get(at)?.length ?? 0, ref, refMatch: confirmedRef === ref };
    },
  });

  const client = await testApp(
    new App({
      name: "com.example/schema-transforms",
      version: "0.1.0",
      description: "Standard Schema transform isolation tests",
      functions: { archiveCutoff, unclonedClass, unclonedGetter, unclonedRegex, clonedRegex, scheduleBatch },
    }),
    { principal: { subject: "ada" } },
  );
  t.after(() => client[Symbol.asyncDispose]());

  assert.deepEqual(
    await client.functions.archiveCutoff({ cutoff: "2026-03-01", tags: ["logs"] }, { confirm: "Archive before cutoff:2026-03-01?" }),
    { label: "cutoff:2026-03-01", tags: ["logs"], ref: "REF-2", refMatch: true },
  );
  assert.equal(handlerSawInstance, true);
  assert.equal(refSeq, 2);

  for (const [name, args] of [
    ["unclonedClass", { cutoff: "2026-03-01", tags: ["logs"] }],
    ["unclonedGetter", { tags: ["a", "b"] }],
    ["unclonedRegex", { text: "abcXYZ", offset: 3 }],
  ] as const) {
    await expectToolError(client, name, args, /failed\. The app's logs have the cause/);
  }
  assert.equal(unclonedRan, false);

  assert.deepEqual(await client.functions.clonedRegex({ text: "123abc", offset: 3 }, { confirm: "Match abc?" }), { matched: "abc" });
  assert.deepEqual(
    await client.functions.scheduleBatch({ cutoff: "2026-04-01", items: ["a", "b"] }, { confirm: "Schedule 2 items on 2026-04-01?" }),
    { count: 2, ref: "SREF-2", refMatch: true },
  );
  assert.equal(sharedRefSeq, 2);
});
