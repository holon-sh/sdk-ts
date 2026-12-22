**Verdict.** Yes for a destructive tool on a current (2026-07-28) client: no caller-side attack made a guarded function run without its check and an accept. I would not ship it yet, because the result reducer behind fix 12 silently deletes members a function's type declares, and which ones depends on the names of the interfaces. The strongest reason not to let it run a destructive tool is that a guarded function called from another function passes `holon check` and always fails, and the runtime's own error text then steers the author into dropping the ownership check.

All paths are under `<scratch>/review4-run/`. Attacks are in `bench/*.ts`, run with `node FILE` from `bench/`. "Tried" means I built the fix in my own copy, `sdk/`, and reran the attack. To see the fixes: `diff app.orig.ts sdk/packages/node/src/app.ts`.

In that copy, `app.test.ts` passes 8 of 9 and `signatures.test.ts` fails one test. Both failures assert behaviour I changed on purpose: async `content`, and the refusal of a context-only function. The type check also flags the one test line that calls a guarded function directly.

## A. Round 1 fixes

| # | Result | Reproduction if broken |
|---|---|---|
| 1 | Held on current clients; broken on 2025-era connections | See B2. The app's own `verify` receives the sealed state. |
| 2 | Held, bar one contrived bypass | `Object.defineProperties({}, {authorize:{value:()=>false}, confirm:{value:()=>"Q?"}})` as options: the function ran unguarded. The checks read `options`, but `{...options}` is what is kept (`app.ts:94`). Copying first fixes it (tried). |
| 3 | No text leaked, but the path can still kill the process | See B5. |
| 4 | Held | BigInt (their suite), circular, array and Date `data` were all answered. |
| 5 | Held | |
| 6 | Held | A `ToolError` thrown by `authorize` still goes through, by design. |
| 7 | Held | Their suite only. |
| 8 | Held on current clients; broken in two other ways | See B2. The TTL rule is also too broad: a second `defineApp` in one module with `confirmWithin: 60` throws even when neither app uses confirm. |
| 9 | Held | I walked every object handed to functions, raw tools, resources, setup, middleware and an extension. The token appeared only through the known async-local route. |
| 10 | Partly broken | See B8. |
| 11 | Held, unless the server has its own `verify` | Accept, decline, cannot-be-asked and stateless HTTP all behaved. With an own `verify`, see B2. |
| 12 | **Broken** | See B1. |

## B. New findings, most severe first

**B1. Declared data is silently dropped from results (`declaredOnly`, `app.ts:323-332`).** For a union it returns the first branch that validates after reduction, even when the value was already valid under a later one. In `pay/`, `holon check` is green:
```ts
interface Account { id: string; balance: number }
interface FrozenAccount { id: string; balance: number; frozenBecause: string }
const account = read(({ id }: {...}): { account: Account | FrozenAccount } => ...)
```
- Returned `{id:"frozen",balance:5,frozenBecause:"court order"}`; the caller got `{"id":"frozen","balance":5}`.
- `{ok:false,reason:"card declined"}` arrived as `{"ok":false}`.
- Renaming an interface from `Failed` to `Trouble`, and nothing else, turned `{"error":"quota exceeded"}` into `{}`.
- The raw SDK validates the same values as they are.
- A record entry keyed `__proto__` also breaks: a valid result fails, or an invalid one passes the server's check and the client rejects it.

Fix (tried): send the value unchanged when it already validates. Otherwise keep the branch that retains the most, and build objects with `Object.fromEntries`.

**B2. Confirm can never complete in two ordinary setups. It fails closed.** The seal is in a `WeakMap` keyed by the `mcpReq` object (`app.ts:166, 418, 443`), so any copy of that object loses it.
- `setup` adds a middleware that calls `next(request, {...ctx, mcpReq: {...ctx.mcpReq}})`. The caller accepted 10 times and the function ran 0 times, with nothing logged (`p3-misc.ts`).
- A 2025-era client that can be asked, on a server with its own `requestState.verify`: asked, accepted, then `-32602 Invalid or expired requestState` (`p1-legacy.ts`).

Fix (tried): carry the seal under a symbol key on `mcpReq`, which survives copying. On 2025 connections keep the question in memory and hand out no state.

**B3. A guarded function called from another function is green and always fails, and the advice given is unsafe.** In `tickets/`, `closeAll` calls `close({ id })`. `holon check` exits 0 and every call answers "closeAll failed".
- The log says: "calling it here would skip both. Give its work a function of its own, and call that".
- I followed that in `tickets2/`. Check stayed green, and Eve closed Ada's ticket (`T-3`) through `closeAll`, because the ownership check stayed behind on `close`.

Fix: make it a compile error (D1), and reword the message to say the check must move with the work.

**B4. A destructive function runs after its caller has left.** The caller aborted 100 ms into a 300 ms `authorize`. The function still ran, with `signal.aborted === true` (`p2-race.ts`). Fix (tried): `ctx.signal.throwIfAborted()` just before `run`.

**B5. One call can kill the server.** If `content` returns a promise that rejects, the caller is answered and the process then exits 1 on an unhandled rejection (`p1-reject.ts`). The types forbid async `content`, but an `any`-typed renderer compiles. Fix (tried): `await` it, which also makes async `content` legal.

**B6. Large results block the event loop.** 20,000 rows with five nullable columns (2.7 MB) took 1.9 to 2.4 s. The raw SDK took 0.04 to 0.12 s with its default validator, and 0.4 to 0.6 s with the one used here. The fix for B1 brings it to about 1.1 s. The SDK then validates the same result a second time.

**B7. The checks share live objects with the function.**
- An `authorize` that sets `input.id = "other"` was asked about "mine", and the function removed "other".
- An `authorize` that writes `ctx.principal.subject` changes who the function sees.

Fix (tried for input): give the checks a `structuredClone`, as `content` already gets.

**B8. Logs.**
- A forged frame still gets in when the stack was read before the message was rewritten: `at chargeCard (file:///srv/app/billing.ts:12:3)` printed as a real frame (`p1-forge.ts`). Fix tried.
- A state refused by the app's own `verify` is not logged, because `defineApp` never sets `server.server.onerror`. Fix tried.
- `handler: { onerror: undefined }` turns off the default.
- `throw undefined` logs only the reference.
- A cancelled call that was sending progress is logged as an app failure.

**Surprises as an author, not security**
- `content` on a function that returns text type-checks and is ignored.
- A `confirm` question that changes each time (a live count) is asked 10 times, then fails.
- `addFunctions` accepts unknown options at run time; `defineApp` refuses them.
- `app.close()` in one test, as the example shows, breaks the next test in the file with "Version negotiation failed... HTTP 500".
- A module-level `createRequestStateCodec({ key: crypto.getRandomValues(...) })` passes tests, but `holon types generate` fails with "crypto is not defined". `randomBytes` fails there too.
- `description` is optional in `Manifest`, but the CLI requires it.

## C. How sloppy or reward-hacky it looks

Honest app code needed **no casts** in either app I built, including beside a raw tool, a resource and progress. The `as never` casts on raw `callTool` in `tests/app.test.ts` look unnecessary; mine compiled without them.

What I had to write anyway:
- `(_: Record<string, never>, ctx: Context)` for a function with no input, then `f({})` to call it.
- `` confirm: ({ id }) => `Close ${id}, "${rows.get(id)?.title}"?` ``. The `?.` is there only because the type cannot know `authorize` already found the row. One confirmed close did 5 lookups.
- The example app's `ToolError("There is no order ...")` can never be reached: `authorize` refuses a missing order first.

Cheapest ways to green (`cheat/`: six removers, check exit 0, tests pass):

| Shortcut | What the check says | Easier than honest? |
|---|---|---|
| `write(fn)` on something that removes | nothing | **Yes, the easiest silent path** |
| No declaration at all | a finding, still exit 0 | Yes |
| `destructive(fn, { confirm: false })` | nothing | Yes, but visible in a diff |
| `authorize: () => true`, `confirm: () => "Continue?"` | nothing | Yes |
| `catch (e) { throw new ToolError(String(e)) }`, which sent a `db-7.internal` query to the caller | nothing | Yes |
| `elicit: () => ({ action: "accept" })` in every test | nothing | Yes, and it never looks at the question |

The lint sees only `tools/list`, so it cannot see guards at all.

Fragile or over-built in `app.ts`:
- `:160` builds on `Server.use`, which the SDK marks experimental.
- `:178-217` is one closure doing guards, running, reduction and shaping.
- `:233` casts `registerTool` to `(...args: never[]) => unknown`; `:107-111` each cast `as Options`.
- `:90` every declared function is named `made` in stack traces.
- `:282-286` keeps a TTL rule that throws across unrelated apps.
- `:312` and `:353` blank the token in two places.
- `:412-416` is an interface and a factory type around one method.

## D. Interface changes, ranked

None puts anything in code that the CLI can change, and all stay sugar over the SDK. D1 to D3 were run; D4 and D5 are sketches I did not run.

1. **Guarded functions are not callable in the type** (`tickets-guarded/`). Overloads return `(this: "A function with authorize or confirm runs only when the app is called", ...)`.
   - Before: `close({ id })` compiles and always fails. After: `holon check` fails on that line with that sentence.
   - Removes a rule to remember. Inference and derived signatures are unchanged.
   - Cost: the reader's "write the type it returns" rule stops firing for guarded functions until it looks at the original function.
2. **A test states the question it expects** (`clean/`).
   - Before: `remove({ id }, { elicit: () => ({ action: "accept" }) })`. After: `remove({ id }, { confirm: "Remove order ada-1? This cannot be undone." })`.
   - It fails on another question, or on none, so the honest test names what it checks. Cost: one option on `testApp` calls.
3. **Context-only functions** (`clean/`).
   - Before: `read((_: Record<string, never>, { principal }: Context) => ...)`. After: `read(({ principal }: Context) => ...)`, called as `whoami()`.
   - Cost: one flag in the signature.
4. **`holon check` prints what each changing function does not do**, for example "remove: destructive, asks nobody, checks nobody". `defineApp`'s result would carry these facts locally, never on the wire. This makes most of table C visible. Cost: a CLI change.
5. **Look the record up once.** `find: ({ id }) => tickets.get(id)`, with the row then passed to `authorize`, `confirm` and the function; a missing row gives the same refusal. Removes the `?.` and most of the 5 lookups. Cost: one more option and a third parameter.

Rules I would delete outright:
- The `_: Record<string, never>` rule.
- "confirmWithin differs": put the expiry in each seal instead.
- "content cannot be async".
- The `mcp: {...}` wrapper: take `icons` and `_meta` directly.

I would keep `confirm: false`, because it is the one shortcut a reviewer can see.

## E. Attacked and held

- Sealed states moved between tools, arguments, callers and raw tools; forged, junk, non-string and `__proto__` answers.
- Out-of-order confirms under `holon-serve`.
- Guards behind class instances, inherited options, wrappers, `.bind` and `read(...)`. Also two copies of `holon-sh` in one process: guards fail closed, though a `ToolError` from the other copy loses its text.
- Confirm beside the SDK's telemetry, tasks and events.
- Undeclared members were stripped in every shape tried, including inside unions and arrays.
- Bodies over 4 MB are refused with 413.

I changed nothing under `/home/user`. `/home/user/cli/pkg/typegen/resolve.go` has an uncommitted edit from 06:14 today that is not mine.
