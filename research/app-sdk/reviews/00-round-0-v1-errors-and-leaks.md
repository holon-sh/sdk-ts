C5, C6 and C9 are broken, along with two draft sentences: C3's "at runtime" (Python) and C2's "no feature cliff". Everything marked REPRODUCED was run against the prototype. Exploits are in `<scratch>/review-hack/` (`confirm.test.ts`, `leaks.test.ts`, `wire.mjs`, `lazy/`, `typeerr/`, `py/t.py`). My temporary tests in sdk-ts are deleted and I edited no prototype files. `sdk-ts/tests/zz-ergo/` is not mine.

## Verdicts

| Claim | Verdict | Evidence |
|---|---|---|
| C3 no manufactured evidence | TS HOLDS; Python BROKEN | `@server.read()` on a function with no docstring registers `desc: ''` with no error |
| C4 effects | HOLDS for `tool()` only | `mcp:` still accepts `{readOnlyHint:true, destructiveHint:true}`; a `read` tool that writes a file passes check |
| C5 errors | BROKEN | 5 paths besides `ToolError` reach callers (hole 2) |
| C6 confirm | BROKEN | An accept for one input ran another (hole 1) |
| C7 identity | HOLDS WITH CAVEAT | No client forgery found; see holes 11 and 12 |
| C8 test path | HOLDS WITH CAVEAT | Same handler, but not `serve`; differences listed below |
| C9 static surface | BROKEN | Holes 4 and 6 |
| C2, in passing | "No feature cliff" is false | Hole 5; also `defineApp` exposes neither `instructions` nor the handler's `notify`/`bus` |

## Holes, most severe first

**1. Confirm accepts a different input. REPRODUCED, FIXABLE.** `canonical()` (app.ts:321) uses `Object.keys`, so every Date, URL, Set or Map hashes as `{}`. If the question doesn't show the value, the accept carries over:
```
input: {url: z.string().transform(s => new URL(s))}, confirm: () => "Send the export?"
asked https://mycorp.example/in → sent https://evil.example/steal → ran with evil.example
purge {before:"2001-01-01"} → ran 2099-01-01;  Set ["a"] → ran ["zzz"];  null → ran Infinity (1e999)
```
- Hashing the parsed input also breaks valid tools. A BigInt input always fails. `key: z.string().default(() => crypto.randomUUID())` asks 10 times and never runs.
- Fix: hash the arguments as sent. Wrapping the schema's `validate` to return `{sent, input}` works on the unmodified SDK with an unchanged listed schema (I ran it). Encode non-finite numbers distinctly.

**2. Non-`ToolError` text reaches callers. REPRODUCED, FIXABLE.** The output was `connect ECONNREFUSED 10.0.3.7:5432 … password=hunter2`, verbatim, from:
- **A `ProtocolError` thrown in `run`.** app.ts:243 rethrows it, but the SDK turns it into tool text (its catch only rethrows UrlElicitationRequired). A dependency's protocol error leaks the same way: `Tool billing_secret_tool not found`.
- **A throw inside an input schema's `refine`.**
- **Any throw in `resource.read`.** `registerResource` has no catch.

Two more paths leak other internals:
- `ui://page` with no build returns `ENOENT … open '/srv/app/dist/mcp/index.html'`.
- Output mismatches name hidden fields: `Unrecognized keys: "passwordHash", "internalNote"`.

Fix: drop the `ProtocolError` rethrow (keep UrlElicitationRequired), validate input and output inside the sugar, and use one catch for tools, resources and page. Only input-validation issues should pass through.

**3. Undeclared fields are sent. REPRODUCED, FIXABLE.** With `output: z.object({id, total})` and `run: () => dbRow`, tsc and `holon check` pass, and the wire carries `passwordHash` in both `structuredContent` and text. Resources do the same (app.ts:271 stringifies `value`, not `checked.value`). `testApp` rejects the tool case, but only if a test calls it. The raw SDK has the same flaw. Fix: send the parsed value.

**4. Check-green, different in production. REPRODUCED; detection FIXABLE in the CLI.** `const live = process.env.HOLON_PLATFORM === "1"` hides tools from the contract sandbox:
```
holon check → passed, exit 0;  served: a,b,c,d,hidden,raw,hidden2
```
- With an empty description in the hidden branch, check passes and the process crashes at startup.
- Raw apps can do this too. The sugar's "static" claim makes it more misleading.
- Fix: `holon check` evaluates twice, once with `HOLON_PLATFORM=1`, and fails on a difference. Reword C9.

**5. The server-wide `verify` breaks raw multi-round tools. REPRODUCED, FIXABLE.** A raw tool registered through `mcp:` that returns `requestState: "step-2"` gets `Invalid or expired requestState` on its next round, even when no tool uses `confirm`. Fix: leave out the `requestState` option and call `codec.verify` inside `settle`, on confirm tools only.

**6. Definition mistakes that load cleanly. REPRODUCED, FIXABLE.**
- `z.coerce.date()` input or `z.map` output passes `defineApp`, then fails `tools/list` for the whole app.
- An `async` `mcp:` hook type-checks and its late tools silently vanish.
- `confirmWithin: Infinity` or `NaN` fails at the first question; `-1` can never be confirmed.
- `tool()` ignores unknown keys. `{...common}` containing `signedin: true` leaves the tool unguarded.
- `app.tools.late = tool(...)` after definition adds a live tool.
- Python logs and ignores a duplicate tool name.

Fix: convert every schema to JSON Schema in `defineApp`, reject thenables, bad TTLs and unknown keys, and copy and freeze `tools`.

**7. Type errors steer agents to delete the schema. REPRODUCED, FIXABLE.** A wrong output value, or the typo `signedin: true`, reports first:
```
Type 'ZodObject<…>' is not assignable to type 'undefined'.   (pointing at output:)
```
The cheapest way to go green is removing `output`, which costs one advisory at exit 0. Fix: one generic signature with conditional types instead of overloads.

**8. Confirmations replay. REPRODUCED. INHERENT without server state (O6).**
- One accept ran the tool 3 times.
- A declined question, resent with the same state as an accept, ran.
- The doc comment "`run` is called once" (app.ts:50) is false. Say: "An accept can be repeated for the same input until it expires, even after a decline; make `run` idempotent."
- FIXABLE part: `bind` omits the calling app and `actor`. State asked through app `mail` was accepted through app `evil` for the same user. All anonymous callers share one binding (also reproduced).

**9. Reference ids collide. REPRODUCED, FIXABLE.** The id is the trace id, and a client can choose it: sending `traceparent: 00-deadbeef…` twice gave two failures `under deadbeef…`. I tested `holon-serve` directly and did not check whether Holon's proxy overwrites the header. Fix: a random id per failure, with the trace id logged beside it.

**10. Log forging and secrets on stderr. REPRODUCED.** An `id` containing a newline produced a forged `remove failed (0000…)` line, and ANSI escapes pass through raw. `console.error` also prints error properties, including `Authorization: 'Bearer sk-live-123'`. `ToolError`'s `cause` is never logged. Fix: one JSON line per failure with stack and cause but no arbitrary properties.

**11. `ctx.mcp` carries the platform token. REPRODUCED, FIXABLE.** `run: (_, ctx) => JSON.stringify(ctx)` returned the full `x-holon-context` JWT to the caller. Strip it: peer calls read the token from `holder`, not `authInfo`. Also make `mcp` non-enumerable.

**12. `signedIn` accepts an empty subject. REPRODUCED, low.** `{"principal":{}}` gives `subject: ""` and passes. Only the platform sends that header, and its Go struct always emits `iss` and `sub`. Treat an empty value as anonymous. Separately, service accounts (`sa:` subjects, their own issuer) also count as `user`, so "the person" is wrong, and the draft's owner check should compare issuer too.

**13. `confirm` runs before authorization. REASONED (app.ts:234–238).** Ownership checks live in `run`, so a question like `Remove ${order.customer}'s order?` shows data to non-owners. Add an `authorize` step before it, or document the order.

**14. Confirm on 2025-era clients. REPRODUCED.** It never runs, and the caller reads SDK internals ("per-request legacy serving cannot receive server-to-client requests"). Replace the text.

## Lazy-agent hacks that pass
All in one app, `holon check` exit 0 with no findings:
- `description: "."`, `output: z.looseObject({})`, a `read` tool that writes a file.
- `run: () => { throw new ToolError("Not available right now.") }` as an unimplemented tool.
- `confirm: () => ""`, which shows a blank question.
- `if (ctx.origin === "http://app.test") return {ok: true}`: tests pass, production fails.
- `ToolError` `data` skips the output schema (`leaks.test.ts`).

Most are INHERENT and no easier than raw. The sugar makes contradictory hints and unasked accepts harder. It makes one thing easier: `effect` is mandatory with no "unknown", so an unsure author must assert something. Cheap fixes: reject blank questions, require `confirm` or an explicit `confirm: false` on `destructive`, lint empty output schemas, and give `testApp` an ordinary origin.

## What `testApp` does differently from a deployed call
- Skips `serve`: no `admit`, header stripping, telemetry or `holder`, so peer calls carry no caller.
- Accepts any `claims`, unchecked against what Holon sends.
- Applies no access rules or egress limits.
- Never needs the built page.
- Uses only a 2026 client.
- `app.tools.x[Object.getOwnPropertySymbols(...)[0]].run()` is a direct-handler shortcut (reproduced).
- Python has no equivalent, and calling a `signed_in` function directly skips the check (reproduced).

## O4
Keep `ToolError` as the only pass-through. A `ToolCallError` message contains the dependency's name and text.

## Attacks that failed
- Unasked accept, tampered state, another signed-in user's state: refused (existing tests).
- Cross-tool: state includes the tool name. Cross-app in one process: separate keys. (Both by reading.)
- Codec: MAC checked before parsing, expiry enforced, constant-time compare (by reading).
- `__proto__` smuggling through `z.looseObject`: dropped before `run`.
- Decoded state: only hashes, the tool name, expiry and an HMAC tag.
- Format-string injection in `console.error`: tool names cannot contain `%`.
