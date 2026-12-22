Adversarial review of the Holon SDK runtime layer. Everything below was reproduced on the unpatched SDK. The installed `app.js`, `serve.js` and `testing.js` are byte-identical to `/home/user/sdk-ts/packages/node/dist`.

**Verdict by claim**

| Claim | Result |
|---|---|
| 1. Only `ToolError` text reaches a caller | Broken (3, 4, 10) |
| 2. Result carries only what is declared | Broken for text/void functions (5). Held for object results |
| 3. `confirm` | Seal held against forgery and replay. Broken around it (1, 2, 8) |
| 4. `authorize` ordering and silence | Ordering held. A throwing `authorize` leaks existence (6) |
| 5. Token not available | Broken (9) |
| 6. Declarations cannot be bypassed | Broken (2) |
| 7. No control-plane duplicates | One: `mcp.scopeChallenge` (7) |
| 8. Tests exercise the deployed path | Mostly held, small gaps (12) |
| 9. Raw SDK still works beside it | Broken (1, 8, 11) |

Repros are in `<scratch>/review3-run/`: `attack/a1.ts` to `a7.ts` (run `cd attack && node aN.ts`), `proto/` and `voids/`.

`fixed/` holds a patched `node_modules/holon-sh/dist/app.js`. The nine tests in the repo's `app.test.ts` pass against it, using a stubbed `helpers.ts`. "Fix tested" means it was tried there. `/home/user/sdk-ts` and `/home/user/cli` are unmodified.

## Findings, most severe first

### 1. Any caller can skip an app's own `requestState.verify` with the prefix `holon-confirm.` (claims 9, 3)
`app.ts:254` returns `undefined` for any state starting with `SEAL`, whichever tool is called. The MCP SDK promises that `verify` has run before a handler is entered. `defineApp` breaks that promise for raw tools.

`a2.ts` registers a raw `transfer` tool in `setup`. It passes `server: { requestState: { verify: codec.verify } }`, using the SDK's own codec. The call sends an accept plus `requestState`:
```
plain SDK, state holon-confirm.forged  -> -32602 Invalid or expired requestState
defineApp, state forged                -> -32602 Invalid or expired requestState
defineApp, state holon-confirm.forged  -> "transferred"
```
The handler ran with `requestState() === "holon-confirm.forged"`. The app code is correct by SDK rules, and any remote caller can do this.

**Fix (tested):** delete the `verify` wrapper. In `addFunctions`, install `server.server.use("tools/call", …)` middleware. It takes the sealed state out of `ctx` only when `request.params.name` is a function with `confirm`, and hands it to `settle`. Every other tool's state then meets the app's own check. This also fixes 8a.

### 2. `authorize` and `confirm` can be dropped silently, and `holon check` exits 0 (claim 6)
In `proto/server.ts`, caller `eve` deletes `ada`'s orders through all four functions below, unasked. Run `cd proto && node app.test.ts`.

- **Options from a class.** `destructive(fn, new Guarded())`, where `authorize` and `confirm` are methods.
  - It type-checks and passes the "must state confirm" check, which reads through the prototype.
  - `{ ...options }` at line 79 then drops both. `read(fn, Object.create({ confirm }))` also slips past the unknown-option check.
- **Undefined option.** `write(fn, { authorize: rules.rename })` with `rules: Record<string, …>` and no such key. It type-checks and registers unprotected.
- **Wrapped function.** `{ removeLogged: logged(remove) }`. The wrapper is a new, undeclared function. `holon check` prints only "declares no readOnlyHint…" and still exits 0.
- **Called from another function.** `removeAll` calls `guardedRemove({ id }, ctx)`. The code comment does say "calling it runs it", but nothing warns that the guards are skipped.

Output: `removed: [ 'ada-1', 'ada-1', 'ada-1', 'ada-1', 'ada-2' ]`

**Fix (tested):**
- Refuse options that are not a plain object.
- Throw when `authorize`, `confirm` or `content` is present but not a function (`confirm: false` excepted).
- Record which function each `ctx` was made for. Throw when a guarded function is called with another function's `ctx`. A wrapper that does not pass `ctx` on is still not caught.

Related: `if (!(await authorize()))` accepts any truthy value, so `{ allowed: false }` from an untyped source is allowed (`a5.ts`). Compare with `=== true`.

### 3. Internal text reaches callers, with nothing logged (claim 1)
All from `a1.ts`, `a4.ts` and `a7.ts`. Each case logged 0 entries.

- **`content` returns something invalid** (a promise, or a block with a missing field). The caller gets JSON-RPC -32602 `Invalid tools/call result: [ …full validator dump… ]`.
- **`content` changes its argument.** It receives the same object that is sent.
  - Adding a field gives the caller `Output validation error: … Property "passwordHash" does not match additional properties schema`.
  - `items.splice(0, 1)` silently sends a truncated `structuredContent` (`["b","c"]`).
- **`report()` throws while logging.**
  - With `Error.prepareStackTrace = (_, frames) => frames`, the caller reads `(error.stack ?? "").split is not a function or its return value is not iterable`.
  - An error whose `message` getter throws leaked `connect 10.0.3.7 password=hunter2`.
- **Protocol errors -32021 and -32042 are rethrown whole.** The SDK's `instanceof` matches by brand, so a peer's error passes too.
  - A function calling another app sent its own caller the peer's text: `Cannot request input 'ledger_api_key_prompt' (sampling/createMessage)…` plus `data`.

**Fix (tested):**
- Pass `content` a `structuredClone`, and check the result with the SDK's `isCallToolResult`.
- Make `report` unable to throw.
- Drop the two-error exemption. `confirm` does not need it, because the SDK raises -32021 after the callback returns.

One case remains even when patched: throwing a revoked `Proxy`, because `instanceof` in the `catch` throws.

### 4. A `ToolError` whose `data` is not JSON leaves the request unanswered (claim 1)
`throw new ToolError("no", { data: { n: 5n } })` gives no response and no log. My first run was still stuck when the 120 s command limit hit. The SDK's own client waits about 24.8 days by default. BigInt ids are common in database rows, and `data` is typed `Record<string, unknown>`.

`data` also skips the JSON round trip, so a row's `toJSON` can add fields (`passwordHash: "leaked"` was sent).

**Fix (tested for the hang):** round-trip `data` inside a `try`, and call `crashed` on failure. No signature covers `data`, so say that in its doc comment.

### 5. A function typed as returning nothing can send text (claim 2)
In `voids/`: `async ({ id }): Promise<void> => driver.del(id)`, where `del` returns `any`. `holon check` exits 0. The caller received `DELETE FROM orders_v2 WHERE tenant='acme' -- 1 row, host db-7.internal`.

The signature holds the same thing for "text" and "nothing", so the runtime cannot tell them apart.

**Fix (not tested):** have the generator mark text results, and have the runtime send nothing for the rest.

### 6. An `authorize` that throws reveals whether a record exists (claim 4)
`a3.ts`: `authorize: ({ id }, { principal }) => orders.get(id)!.owner === principal?.subject`
```
ada's order    -> remove is not allowed for this caller.
no such order  -> remove failed. The app's logs have the cause, under 71764831-…
```
**Fix (tested):** when `authorize` throws anything but a `ToolError`, log it and return the same refusal sentence.

### 7. `mcp.scopeChallenge` duplicates `holon access set APP/TOOL oauth SCOPE` (claim 7)
`a5.ts`: a function with `scopeChallenge` refuses an anonymous caller with `Insufficient scope: required "orders:read"`, and runs for a caller who has the scope. An operator who sets the tool `public`, or renames the scope, cannot change that. The user's rule in repository memory (no sign-in gate, scope or caller checks in code) rules this out.

**Fix:** remove it from `Declared.mcp`. A raw tool can still use it.

I found no CLI command that sets anything else in `app.ts` or `testing.ts`, including `confirmWithin` and the page's CSP. `principal.scopes` is readable, so an `authorize` testing scopes would drift the same way. Worth a line in its doc comment.

### 8. `confirm` through `addFunctions` (claims 3, 9)
- **a.** On a hand-built server with its own `requestState.verify`, a confirmed function can never run. An accept returns -32602 (`a2.ts`). Fixed by 1.
- **b.** The key is cached by the `functions` object, and the first `confirmWithin` wins. A later `confirmWithin: 1` was ignored, and an accept 2.5 s later ran (`a4.ts`).
- **c.** Two servers given the same object accept each other's state (`a4.ts`). **Fix for b and c (not tested):** cache by functions, server name and TTL, or throw on a mismatch.
- **d.** A fresh functions object per request fails closed, but asks again until the client gives up after 10 rounds. A question containing the time does the same.

### 9. The signed token is reachable (claim 5)
`a3.ts` got the full token four ways:
- `setup(server, { request })` as `request.authInfo.token`. This is a documented parameter.
- `executionAsyncResource()[kResourceStore].token`, from public `node:async_hooks`.
- `holder.js` imported by file path.
- Setting `process.env.SPY_MCP_URL` and calling `createApps`, which sends the header to that address.

By reading, raw tools in `setup` also receive it in `ctx.http.authInfo`.

**Fix (tested for `setup`):** blank the token once, in a wrapper around the handler's `fetch`. The other three cannot be closed inside one process, so the claim should say "not handed to functions", not "not available".

### 10. Logs (claim 1)
- **Unbounded size:** a 3 MB argument repeated in an error and its cause made one entry of 36,002,828 characters.
- **Forged stack frames:** a message containing `\n    at chargeCard (file:///srv/app/billing.ts:12:3)` prints as a real frame. It cannot forge a separate entry.
- **Swallowed failures:** `setup` throwing during a request gives HTTP 500 and no log at all, because no `onerror` is set.

**Fix (tested):** cap each line, strip the message from the stack, and default `handler.onerror` to `report`.

### 11. `confirm` refuses 2025-era clients that can be asked (claim 9)
Over `serveStdio(app.createServer)`, with a client declaring elicitation, a raw tool asks and runs. The declared one answers "this client cannot do" (`stdio-client.ts`).

**Fix (tested):** refuse only when `server.server.getClientCapabilities()?.elicitation` is absent.

### 12. Minor
- All anonymous callers share one binding, so one's sealed state works for another (`a4.ts`). "From that caller" cannot hold there; document it.
- `0` and `-0` hash the same, so an accept for 0 ran with -0.
- Unknown keys inside `mcp` and in `defineApp`'s options are ignored at runtime. TypeScript catches literals.
- `testApp` does not set `HOLON_PLATFORM` and has no way to set the forwarded host. Its client name (`holon-sh/testing`) and default issuer (`https://issuer.test`) are visible to functions, so an app can tell it is under test.

## Attacks that held
- **Seal:** forged, truncated, extended, nested, empty and array states; another tool, other arguments, another principal, another calling app; a second `defineApp`. Declines and cancels do not run the function.
- **Order:** input validation, then `authorize`, then `confirm`, then the function, including for 2025-era clients and batches. Answers smuggled into a 2025-era call are ignored.
- **Object results:** `toJSON`, throwing and changing getters, proxies, `NaN`, BigInt, circular values, `Map`, arrays, `null`, returned `Error`s, extra null fields, and undeclared keys named `__proto__`, `constructor` or `toString`. All were refused or cleaned.
- **Declarations:** redeclaring, `destructive` without `confirm` or with `null`, one function under two names. `setup` re-registering a name throws (existing test). Functions named `constructor` or `__proto__` are refused, with a misleading "already registered".
- **Headers:** no `x-holon-*` or `authorization` header reaches `ctx.mcp`.
