**Verdict.** For small tools with a few plain fields, the functions style is shorter than the raw SDK, and its confirm, error redaction and `testApp` are real gains. It is not shippable, because `holon dev` never runs the generator, sends the container a `#holon-sh` with no `defineApp`, and deletes the locally generated `functions.mjs`. The second strongest reason is that inferred return types publish whatever a row holds, `passwordHash` included, with every check green.

**What I reviewed.** I ran cli `a78cbf0` and sdk-ts `18559e9` as installed in `app/`. Both working trees were being edited while I worked. At my last look the uncommitted sdk-ts already removed `scopeChallenge`, refused unknown `defineApp` options, and made guarded functions throw on direct calls. Findings those edits close are marked [fixed in WIP]. The "nothing the control plane can change" rule I judged against also stands in the holon-sh/cli memory note.

## Findings, most important first

**1. `holon dev` cannot run a `defineApp` or `addFunctions` app.**
- **Code:** dev never calls the runner for a path app. `prepareContracts` (`pkg/installation/build.go`, about 662-690) gives the consumer either an empty server or `Served`, the running app's catalog. `extractSources` skips anything already served.
- **Platform:** the catalog is built from server info, capabilities and lists only (`/home/user/holon/internal/api/app_details.go:101`, `app_features.go:295`), so `Functions` is always empty.
- **Ran:** a test in a copy of the CLI, using its own fake control plane and a canned catalog.
  - The first send had only `server.ts`.
  - Later sends had an `index.mjs` without `defineApp`.
  - `functions.mjs`, present before the start, was gone from disk afterwards.
- **Result:** starting with such an `index.mjs` gives `SyntaxError: '#holon-sh' does not provide an export named 'defineApp'`. dev also holds the lock `holon types generate` needs (`run.go:118`, `resolve.go:1001`), so by reading there is no workaround.
- **Why it is structural:** dev is designed to need nothing installed locally (`TestDevStartupInstallsNothingOnThisMachine`). The generator needs local Node, `node_modules` and TypeScript 7.1.
- **Smallest fix I see (untested):** move `derive` into `holon-sh` and have `holon-serve` run it before importing the entry when signatures are missing. That would also cover missing and stale files.

**2. An inferred result publishes private fields.**
- `read(({ id }) => db.find(id))`, with a row type holding `/** bcrypt, never leaves the server */ passwordHash`, passed generate and check.
- It put that comment in the public schema and returned the hash.
- With zod the output is written out, so this takes a deliberate act.
- **Fix:** refuse a function whose object result has no return annotation.

**3. `addFunctions(server, { wipe })` inside the factory makes confirm loop.**
- The generator accepts this form, and its own error text suggests it ("written in the call").
- The client was asked 10 times, accepted each time, and the function never ran. `holon check` passed. A module constant works. Still broken in WIP.
- **Cause:** the seal key is kept per functions object, and the literal is new on each request.
- **Fix:** one key per `bind()`.

**4. Constraints vanish silently.** All of these exit 0 and pass `holon check`:

| Written | Result |
|---|---|
| `/** GB. @pattern ^[A-Z]{2}$ */ country: string` (the write-up's own one-line style) | No pattern; the tag text goes into the description; `"gbr"` accepted |
| `@minimum one` | `"minimum": null`; every call fails with "-5 is less than null" |
| `@default`, `@exclusiveMinimum`, `@multipleOf`, misspelt `@minumum` | Ignored |
| `@integer` on `number \| null` | Ignored |
| Tags on a type alias (`Percent`) | Ignored |
| `` `ord_${string}` `` | Plain `string` |
| `strict: false` app, `string \| null` | `string`; null is refused at runtime |

**Fix:** refuse unknown tags, unparsable values, tags on types they do not fit, and non-strict configs.

**5. A function returning another app's typed result cannot be generated from a clean checkout.**
- With `apps.crm.tools.greet()` in the body, the first run says `any says nothing; name the type`, exits 1 and writes nothing.
- Annotating with the generated `OutputTypes["crm"]["greet"]` fails the same way. The zod version generates.
- Once bootstrapped it works locally. Deploy extracts from a snapshot without `generated/` (my deploy test showed none in that call), so it should fail there.
- **Fix:** write dependency clients before deriving.

**6. It needs TypeScript 7.1, not 7.**
- 7.0.2 only has `typescript/unstable/sync`. An app on 7.0.2 is told it "needs TypeScript 7 or later". The scaffold's `^7.0.2` allows that version, and sdk-ts itself pins `~7.0.2`.
- 5.9.3 and 6.0.3 are refused too. A raw app passes generate and check on 5.9.3.
- **Alternative:** the CLI already bundles the full 5.9.3 checker. It resolved the example's types in 3.8 s against 0.5 s.

**7. Some errors do not help.**
- `read((ctx: Context) => …)`, the natural no-input form, compiles and then prints 58 lines such as `whoami input.signal.onabort: a function is not JSON`.
- Branded ids (`string & { __brand }`) print about 50 lines.
- A recursive JSON type gives only `Maximum call stack size exceeded`.
- No generator error carries a file or line.
- **Fix:** detect `Context` as the first parameter, treat branded primitives as their base, and guard recursion in unions.

**8. `holon check` passes on an app that cannot start.** After I added a function without regenerating, check exited 0 and the server threw "no generated signature yet". **Fix:** compare the generated files on disk with fresh ones.

**9. Control-plane state was still in the interface.** `mcp: { scopeChallenge: requireScopes("orders:read") }` compiled and enforced scopes, which `holon access set` owns. The write-up never mentions it. [fixed in WIP]

**10. A raw app can now break.** A comment containing `import { defineApp } from "#holon-sh"` in a raw app on TypeScript 5.9 fails generate. The old CLI exits 0. **Fix:** strip comments before matching.

## Being the developer

I built a seven-function app both ways: 92 lines and 3,726 bytes as functions, 83 lines and 5,627 bytes raw. Each constrained field costs five comment lines.

| Point | Functions | Raw | Better |
|---|---|---|---|
| No input, needs context | `(_: Record<string, never>, { principal }) =>` | `ctx => getContext(ctx.http)…` | Raw |
| Constrained field | five-line comment with `@integer @minimum 1 @maximum 100` | `z.int().min(1).max(100).default(20)` | Raw |
| Plain field | `/** Who. */ name: string` | `name: z.string().describe("Who.")` | Functions |
| Expected failure | `throw new ToolError(m, { data })` | hand-built `isError` result; mixed returns gave me "No overload matches", pointing at `inputSchema` | Functions |
| Delete with confirm | `authorize`, `confirm` | `inputRequired` by hand, and skippable | Functions |
| Test | `testApp(app).functions.x()` | own client | Functions |
| Progress | `mcp.mcpReq.notify(…)` | `mcpReq.notify(…)` | Same |
| First run | needs the CLI | runs | Raw |

- **No `generated/`:** `tsc` says it cannot find `#holon-sh`, and each test call says "Type 'never' has no call signatures". Node gives `ERR_MODULE_NOT_FOUND`. None mentions `holon types generate`.
- **Two import sources:** taking `defineApp` from `holon-sh/app` gives "Did you mean 'DefineApp'?". Export a stub there that explains.
- **Contextual typing** works in `authorize`, `confirm` and the second parameter of `read(...)`. The input must be annotated. If it is not, `tsc` is silent and the generator says `never has no JSON Schema`.
- **Ownership:** `authorize` can only return a boolean, so a missing record reads as "not allowed". In the write-up's example, `remove({ id: "zzz" })` returned that, not "There is no order".
- **Raw access** through `setup` and `ctx.mcp` worked.

## The three requests

**(a) Types as schema.**
- **Not expressible:** refinements, transforms, coercion, custom messages, `default`, exclusive bounds, and top-level unions. Nested discriminated unions work.
- **What matters for tools:** defaults, numeric and array-item constraints, top-level unions and enum order. `open|shipped|cancelled` came out alphabetical and without `type`.
- **At the wall:** the only ways out are a check in the body or a whole raw tool. There is no per-field override.

**(b) "Function".**
- **It does not hold together.** Authors write functions, but see `ToolError`, `ToolCallError`, `callTool`, lint about tools and `apps.x.tools.y`. Python is entirely "tools".
- **For defaulting to `write`:** no lint noise, and harmless functions look harmless. Holon's console files an undeclared tool under "Destructive" (`console/src/AppTools.tsx`), which is where the write-up's bare `greet` lands.
- **Against:** a bare `deleteOrder` would move to "Changes data" and lose the warning.
- **My pick:** keep "declares nothing", and make the lead example use `read`.

**(c) Control plane.**
- **Still settable in code:** scopes, as in finding 9. `principal.scopes` and `caller` stay readable, so `authorize` can still gate on them. Name, version and description duplicate `server.json`, which the write-up admits.
- **Removed but only code knows:** `openWorldHint`. An egress ceiling does not say what a tool interacts with. The console shows the hint, the lint names it, and an author can no longer state it.

## Compatibility

- **Deploy:** the generator runs in the build container, and `functions.mjs` reached the final build overlay in my fake-control-plane test.
- **`src/server.ts`:** fails with the scaffold's tsconfig ("not among the files"); works once `include` covers `src`.
- **`server.js`:** fails with "does not provide an export named 'defineApp'". `.mjs` is not a CLI entry at all.
- **Entry re-exporting `./app.ts`:** same failure.
- **Monorepo:** a tsconfig only at the repo root works locally, but the app directory alone, which is what deploy ships, fails with "needs a tsconfig.json". A solution-style root config also fails.
- **Peer dependency:** `@modelcontextprotocol/server` went from optional to required in `holon-sh`, for raw apps too. Not disclosed.
- **Not tested:** Windows, and pnpm's own layout.

## Python parity

They are two products. Python has no `authorize`, `confirm` or test client, and `destructive()` need not mention confirming. It accepts `dict[str, object]`, where TypeScript refuses `unknown`. The same text `greet` has an output schema `{result}` in Python and none in TypeScript. The supplied `play/pyv2` example no longer imports (`SignedIn` was removed).

## Claims that are wrong or overstated

- "`holon dev` regenerates on change" and "Both call the contract reader the generator now sits in": false for dev.
- "the CLI, which already regenerates `generated/` on every change": only in dev, and from the running app.
- "It needs TypeScript 7 in the app": 7.1.
- "What JSON Schema cannot state is refused by name": see findings 4 and 7.
- "`@minimum 1`, `@integer`… The same keyword": `integer` is not a keyword, and "similar tags" are dropped.
- "Raw MCP SDK apps are read exactly as before": except finding 10.
- "Each is still tested in `sdk-ts/tests/app.test.ts`": the `any`/`unknown` row lives in the generator, which has no tests.
- "Members the result type never declared: Sent as returned" (raw): only with `z.object`. The scaffold's `z.strictObject` refuses them.
- "Only `ToolError` text reaches a caller": the committed code also rethrows two protocol errors.
- "a misspelt option throw where they are written": not for `defineApp` options. [fixed in WIP]
- "A function with no signature fails at startup with a message that says so": not when `generated/` is missing.
- "9 lines against 27, and its contract matches": true for one one-field tool. The contract omits results, and the model now reads `{"result":"Hello, Ada!"}` instead of `Hello, Ada!`.
- "The functions are the object literal given to `export default defineApp(…)`": outdated; constants and `addFunctions` are read too. The cited commits are not the current heads.

## What held

- The example passes generate, check and its test, with the lint line quoted.
- The raw contract is byte-identical at 979 bytes against a CLI built from `56f2e24`.
- sdk-ts 79 of 79, 9 of them new. sdk-py 3 of 3, and `mypy --strict` clean on `tools.py`.
- `pkg/typegen`, `pkg/scaffold`, `pkg/installation`, `pkg/cli` and the 5 tooling tests pass.
- The refusal block matches line for line, exit 1.
- The confirm protections and the blanked token hold; the context header is also stripped.
- The raw-SDK weaknesses I tried are real: thrown text reaches callers, contradictory hints pass, and a missing server package passes generate.

I changed nothing under `/home/user/`. My two Go tests are in `<scratch>/review3-ergo/mytests/`, the type cases in `<scratch>/review3-ergo/edge.mjs`, and the two versions of the larger app in `<scratch>/review3-ergo/big/` and `<scratch>/review3-ergo/bigraw/`.
