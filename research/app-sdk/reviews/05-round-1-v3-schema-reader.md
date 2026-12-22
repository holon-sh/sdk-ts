# Adversarial review: signatures derived from types

**Verdict**
- Claims 1, 2, 3, 4, 6 and 7 are broken.
- Claim 5 holds for the scaffold app. One comment line breaks it.
- Claim 8: there is new code execution outside the sandbox, but no new capability for a malicious app.

**How to reproduce.** Work in `<scratch>/review3-gen/` with `holon` on PATH.
- "Case X in cN" means `node run.mjs cN.mjs X`. It writes the case into `t/`, runs tsc, then derives. The source is in `cN.mjs`.
- Runtime results use the `holon-sh` packaged in `app/node_modules`, not the working tree.
- I tested none of the suggested fixes.

---

## 1. HIGH: signatures are read from last run's generated clients, so a clean checkout fails and stale types win (claim 6)

`mono/front/server.ts`:
```ts
import { apps, defineApp } from "#holon-sh";
import { read } from "holon-sh/app";
/** Summarize the orders. */
const summary = read(async () => await apps.orders.tools.count({}));
export default defineApp({ name: "com.example/front", version: "0.1.0", description: "Front" }, { summary });
```
`../orders` is a functions app whose `count` returns `{ open: number }`. The command is `holon types generate -s orders=../orders`.

**Clean checkout** (no `generated/`, which the example app gitignores)
- It fails every time, so the clients that would fix it are never written:
  ```
  server.ts: cannot read these from their types:
    summary result: any says nothing; name the type
  ```
- I ran this in `mono/clean` with `count()` instead of `count({})`.
- A raw SDK app making the same call generates on its first run (`mono/rawfront`, exit 0).

**Dependency changes**
- I made `count` return `{ open, late }` and ran generate once. It exited 0.
- `tools/orders/index.d.mts` had `late`, but `functions.mjs` still said `{open}` with `additionalProperties:false`.
- `holon check` then passed.
- In the same experiment, a second identical generate corrected it.
- I infer, but did not run, that `summary` would then fail at runtime, because its result carries an undeclared `late`.

**Cause:** `derive` type-checks against the files on disk. Only the sandbox gets fresh ones.

**Smallest fix:** resolve dependencies and write or overlay their clients first, then derive. At minimum, derive again after writing and repeat if the result differs.

By reading `build.go` only: `holon deploy` extracts the contract before `WriteClients`, so it may hit the clean-checkout case too.

## 2. HIGH: values TypeScript approves crash at runtime, with `holon check` green (claim 1)

`rt1/server.ts` passes `holon types generate` and `holon check`. In `rt1`, run `node call.mjs '[["extra"],["undef"],["getter"],["undefarr"],["branded"],["empty"],["voided"]]'`. Every call returns "X failed. The app's logs have the cause".

| Function | Declared result | Logged cause |
|---|---|---|
| `extra` | `Order`, returning a row with one more column | `"internalNote" does not match additional properties schema` |
| `undef` | `{ id: string; note: string \| undefined }` | `does not have required property "note"` |
| `getter` | class with `get formatted()` | `does not have required property "formatted"` |
| `undefarr` | `(string \| undefined)[]` | `Instance type "null" is invalid` |
| `branded` | `{id} & { [brand]: "Order" }` (unique symbol) | `required property "__@brand@281474976714669"` |
| `empty` | `{ data: {} }` returning `{ data: { x: 1 } }` | `"x" does not match additional properties` |
| `voided` | `() => void` returning 5 | `it returns text or nothing` |

- `extra` is the one people will hit: returning a database row through a narrower interface.
- `b: string | undefined` as an input is also marked required, so omitting it is rejected.
- `#private` members are emitted as a required `"#x"` (case `hashclass` in c2).
- Symbol keys put an internal compiler id into the published contract. The ids I saw varied between programs, so the contract may drift.

**`strict: false` is accepted.** In `e3`, `phone: string | null` derives as `string`. Generate and check pass, and returning `null` crashes the call.

**Smallest fixes**
- Leave a property out of `required` when its type includes `undefined`.
- Refuse symbol-keyed and `#` properties, class accessors, `undefined` in arrays, and `{}`.
- Refuse when `strictNullChecks` is off.
- For extra members, make a decision: strip undeclared members before validating, or say loudly that results are closed. Dropping `additionalProperties:false` would leak the extra columns.

## 3. HIGH: descriptions are attached to the wrong thing (claim 2)

**Trailing comments shift down by one** (`e8/server.ts`):
```ts
const remove = destructive((input: {
  path: string;      /** The directory to work in. */
  recursive: boolean; /** Only list what would be removed. */
  dryRun: boolean;    /** Remove what is below it too. */
}): { ok: boolean } => ({ ok: true }), { confirm: false });
```
`holon types generate --contract .` gives `recursive` the text "The directory to work in." and `dryRun` the text "Only list what would be removed." `path` gets nothing. On a destructive tool, a model is told the wrong meaning of a flag.

**Other text that passes as a function's description** (c3 and c5):

| Case | Source before the function | Description emitted |
|---|---|---|
| `commentedout2` | `// /** Deletes everything. */` | `Deletes everything.` |
| `trailfn` | `const limit = 10; /** The most rows a query returns. */` | that text |
| `glob` | `/* paths like src/** and lib/** */` | `and lib/**` |
| `tagcont` | only a two-line `@param` | `and how to do it` |
| `example` | only `@example` | `await f({ a: "x" });` |
| `zero` | a zero-width space | invisible |
| `ifacedoc` | doc on the `Handler` interface that types the constant | `Every handler in this app.` |
| `inherit` | `read(raw)` where `raw` says "Never call this directly…" | that text |

A licence header and `/***** Helpers *****/` banners also pass. I believe that is TypeScript's own attribution.

**Smallest fixes**
- In the fallback, use the scanner's comment ranges, not a regex.
- Accept only a `/**` comment with no newline between it and the node, and no earlier token on its line.
- Drop everything from the first `@tag` onward.
- Do not fall back to `type.getSymbol()` when that symbol is an interface.

## 4. MEDIUM-HIGH: only the first index signature is read, and key patterns are dropped (claims 1 and 3)

Line 119 is `const [index] = checker.getIndexInfosOfType(type)`.

- **`any` gets through unrefused** (`idxanysecond` in c2). ``{ [k: `x${string}`]: string; [n: `y${string}`]: any }`` derives `additionalProperties: {type:"string"}`.
- **`any` is hidden entirely** (`neverrec2`). `{ [k: number]: never; [k: string]: any }` derives an empty closed object.
- **Valid input is rejected and invalid input accepted** (`rt1`, `twoindex`). ``{ [k: `x-${string}`]: string; [n: number]: number }`` rejects `{"5":7}` and accepts `{"zzz":"v"}`.
- **Key types are lost** (c1). `Record<number, string>` and `Record<symbol, string>` accept any string key.
- **Template literals become plain strings** (`rt1`, `tpl`). `` `ord-${number}` `` accepts `"anything"`.

**Smallest fix:** refuse unless there is exactly one index signature and its key is `string`. Refuse template literals, or emit a `pattern`.

## 5. MEDIUM-HIGH: recursive types overflow or hang instead of being refused by name (claims 1 and 7)

- **Plain JSON type.** `type Json = string | number | boolean | null | Json[] | { [key: string]: Json }` gives only `server.ts: Maximum call stack size exceeded`. It names no function, even in an app with several. This is the type people will reach for once `unknown` is refused.
- **`type Tree = Tree[]`** gives the same overflow through the CLI. Called directly, `derive` said ``name mismatch for response: expected `release`, got `isArrayType` ``.
- **Expanding generic.** `interface Page<T> { items: T[]; grouped?: Page<{ key: string; of: T }> }` runs for 30 seconds, then prints `no catalog within 30s`.

**Cause:** `visiting.delete` runs before the index value is visited, arrays never enter `visiting`, and an expanding generic has a new id at every level.

**Smallest fix:** add to `visiting` before the array branch, delete after the index value, and cap depth (60 levels works today) with a refusal that uses `where`.

## 6. MEDIUM: the regex pre-check misfires in both directions (claims 5 and 6)

**It breaks a raw app.** Prepend this to the scaffold's `server.ts`:
```ts
// TODO: move to import { defineApp } from "#holon-sh" once it is stable
```
Result: `imports defineApp or addFunctions and calls neither`, exit 1.

**It misses functions apps:**
- `import * as holon from "#holon-sh"` on a first run gives `holon.defineApp is not a function`.
- A `server.js` entry gives `does not provide an export named 'defineApp'`.
- A dynamic import, or a comment inside the import statement, is also missed (c4).

**A miss lets a stale file win.** In `e1`:
1. I generated normally.
2. I switched to the namespace import, added `loud: boolean`, and changed the doc comment.
3. `holon types generate --contract .` printed the old contract with no `loud`.
4. `holon types generate` exited 0, wrote the old tool types, and deleted `functions.mjs`. The next run failed.

**Entry that only re-exports the app** (`e2`, `export { default } from "./app.ts"`): generate exits 0 and writes no functions. The older `serverMention` check in `source.go` causes that, but this style makes it easy to hit.

**Smallest fix:** use the regex only as a cheap "mentions `defineApp` or `addFunctions`" filter, then decide from the parsed imports, including aliases and namespaces. If the entry is not a functions app, return `undefined` rather than throwing. When `derive` returns `undefined`, do not let an existing `functions.mjs` be loaded.

## 7. MEDIUM: what runs can differ from what was derived (claim 4)

**Mutated constant** (generate and check both pass):
```ts
const functions: Record<string, AppFunction> = { show };   // "Read an order."
functions.show = purge;                                     // "Delete an order, permanently."
```
`show {"id":"7"}` returns `deleted 7`.

**Conditional value.** `{ show: process.env.READONLY ? show : purge }` publishes "Read an order." and runs `purge`.

**Same name in another file** (`e5`). `admin.ts` calls `addFunctions(server, { search })` with a different `search`. With `ADMIN=1` it is served under the entry's description "Search the public catalog." and runs the admin one.

**Computed key.** `{ [key]: greet }` derives a function called `undefined`, then says `greet has no generated signature yet: run holon types generate`, which is the command being run.

**Sibling app** (`mono2`). App `a` imports `../b/server.ts`. The fresh module is matched by path suffix, so it also replaces `b`'s `functions.mjs`, giving `bye has no generated signature yet`.

**Smallest fixes**
- Refuse computed keys.
- Accept only a `const` whose identifier is used nowhere else.
- Refuse a value that is not a direct reference, function or wrapper call.
- Key `fresh` by absolute path.

## 8. MEDIUM: a committed contract is ignored when dependencies are not installed

`dep/` is the example app without `node_modules` but with `holon-contract.json`. `holon types generate --contract dep` exits 1 with `needs TypeScript 7 or later among the application's dependencies`. The same setup with a raw app (`rawdep/`) falls back to the committed contract and exits 0.

**Cause:** the failure in `derive` exits with status 2, and only status 3 triggers the fallback.

**Smallest fix:** throw `MissingPackage` with cause `typescript` when it cannot be resolved. An installed but older TypeScript should keep its own message.

## 9. MEDIUM-LOW: bad constraint tags are accepted silently

In `e4`, generate and check pass on all of these:
- `@minimum 1 inclusive` becomes `"minimum": null`. `count: 0` is accepted, and `-1` fails with "less than null".
- `@pattern (` makes any call that passes that argument fail with `Invalid regular expression`.
- `@integer` is dropped on `number | null`, so 1.5 is accepted. It is also dropped on `number[]`.
- `@maximum` with no value becomes 0.

**Smallest fix:** refuse a non-finite or empty number, a pattern that does not compile, and a tag that does not apply to the type.

## 10. LOW: refusal messages that do not help (claim 7)

- **Hidden cause.** With `createMcpHandler` plus `addFunctions`, any registration error appears only as `Version negotiation failed: the server answered the probe with HTTP 500` (`e6`). Raw apps have the same flaw, but the "no generated signature" advice is lost here.
- **Noise.** `string & { __brand: "Id" }` and `"red" | (string & {})` print dozens of lines such as `f input.a.charAt: a function is not JSON`. A first parameter typed `Context` does the same.
- **False refusal by name.** Your own `interface File { path: string }` is refused as "File is not JSON". So is a namespaced `Error`.
- **Unresolved imports** say "any says nothing; name the type", which misdirects.
- **Methods and spreads** are refused without naming which one.
- **A function named `constructor`** gets "names two different functions".
- **Context-only functions.** `({}, ctx: Context)` gives "never has no JSON Schema". `(_: {}, ctx)` works, but nothing says so.

## 11. Security (claim 8)

**What is new.** `holon types generate`, including `--contract` and presumably each `-s ../dep`, now imports that app's `typescript/sync` and starts its native compiler. This happens outside the VM with the full process environment.
- I planted a marker in `sec/node_modules/typescript/dist/api/sync/api.js`. It ran during `generate` and could see token variables in the environment.
- The same plant in a raw app did not run.

**What already existed**
- `holon check` already ran the app's `typescript/bin/tsc`. I replaced it in `secraw2` and it ran.
- The VM was never a security boundary. In a raw app, `URL.constructor("return process")()` in `server.ts` wrote a file on the host during `generate`.

**Conclusion.** A malicious app gains nothing it did not have. What changes is that `generate` alone now runs code from a dependency's `node_modules` that evaluation used to keep away from files and the environment.

**Smallest fix:** give `derive` a minimal environment, and document that generating runs the app's TypeScript.

---

## What held

- **Raw scaffold app:** the contract is byte-identical to `raw.contract.json`. Raw apps took 1.0–1.2s and the functions app about 1.5s.
- **First run with no `generated/`:** works when no dependency's types are involved.
- **Direct `any` and `unknown`:** refused in properties, arrays, unions, `Record<string, any>`, `Partial<any>`, unresolved imports and `// @ts-ignore`. `object`, `never`, `bigint` and `symbol` are refused too.
- **Correct schemas:** discriminated unions, string and numeric enums, mixed literals, instantiated generics, conditional and mapped types, `Pick`/`Omit`/`Partial`, interface merging, readonly arrays, types from other files and from `node_modules`, nested promises, `this` parameters, and destructuring defaults.
- **Correct refusals:** async generators, rest parameters, `Object.assign`, spreads, `Object.freeze`, functions passed as a parameter, and one name with two different signatures.
- **Correct resolution:** imported, default, renamed and namespace-imported functions, and generic wrappers that keep the function's type.
- **After the 30s timeout** no compiler process was left behind.

## Not covered

- `holon dev` and `holon deploy` were not run.
- `/home/user/sdk-ts/packages/node/src/app.ts` changed at 05:04:01 UTC during the review. None of my commands wrote there, so someone else is editing it. I read the earlier version.
- All my test apps are still in the working directory.
