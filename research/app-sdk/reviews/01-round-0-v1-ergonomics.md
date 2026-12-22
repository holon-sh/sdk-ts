**Verdict:** the layer is worth having for tools with auth, confirmation or deliberate failures. It is a wash for hello-world and for typed resources. C2, C5 (for resources) and C9 (for Python) are false as written. The two-overload `tool()` should not ship. My files are in `<scratch>/review-ergo/` (`apps/` holds the paired apps, `alt.ts` my alternative). All temporary test files are deleted and `npx tsc` is clean.

## Accounting
Non-blank lines / imported names / concepts. Concepts are my own count. Every app type-checks, and raw (b) and sugar (b) gave the same results at runtime.

| App | Raw TS | Sugar TS | Raw Py | Sugar Py |
|---|---|---|---|---|
| (a) greet + page | 20 / 4 / 11 | 16 / 4 / 8, **plus a 6-line server.json** | 17 / 6 | 8 / 3 |
| (b) auth, failure, bound confirm | 45 / 9 / 12 | 23 / 6 / 9 | 24 / 9 | 18 / 8 |
| (c) typed resource + event | 23 / 5 / 9 | **24** / 6 / 7 | not written | not written |

C11 is mostly honest, with three corrections:
- **Identity is not a win for new apps.** The TS scaffold emits no `server.json` (`play/orders` has none), so there is no duplication to remove. The sugar adds a file.
- **Typed resources save concepts, not lines.**
- **"Python gains less than TS" is backwards for (a).**

## Defects, most severe first

**1. `defineApp` breaks raw tools that use `requestState` (C2 false).** `requestState.verify` is server-wide, and the sugar installs its own codec there. I registered two raw tools through `mcp:`, one with its own HMAC codec and one with plain state. Every answer to either was refused:
```
raw ask own codec   => REJECT Invalid or expired requestState
raw ask plain state => REJECT Invalid or expired requestState
```
Fix: prefix the sugar's state, verify it inside the handler, and pass other states to the author's hook. In `alt.ts`, `confirm` and a raw codec tool then work in one app.

**2. Type errors point the wrong way, and towards weakening the contract.** Missing `effect`, wrong return type, wrong output key, `confirm` on a read tool, and `inputSchema` instead of `input` all report:
```
Type 'ZodObject<…>' is not assignable to type 'undefined'.
Type '{ result: string; }' is not assignable to type 'Awaitable<string>'.
```
- The missing-`effect` error never mentions `effect`. Literal compliance means deleting `output` and returning a string, which is the reward-hacking gradient the owner asked to avoid.
- Raw `registerTool` has similar overload noise, so this is a missed win rather than a regression.
- Fix: one signature with a conditional result, and effect-named functions. The same mistakes then give one error each:
```
Type 'number' is not assignable to type 'string'.
'confirm' does not exist in type 'ToolSpec<…>'
'inputSchema' does not exist in type 'ToolSpec<…>'
```

**3. Some of the raw SDK has no escape hatch (C2 false again).** `mcp:` runs after construction, so these are unreachable:
- All `McpServerOptions`: `instructions`, `cacheHints`, `maxToolInputElements`, `inputRequired`.
- All `CreateMcpHandlerOptions`: `legacy`, `onerror`, `bus`, `maxRequestBodySize`.
- The handler's `notify` and `bus`, which `App` drops, so a sugar app cannot publish `resourceUpdated`.

**4. The compile-down is one-way.** `tool()` returns an opaque symbol-keyed object that only `defineApp` can use, so a raw app cannot adopt one sugar tool. Fix: export `addTools(server, tools)` and have `defineApp` call it.

**5. Resources and raw tools leak errors (C5 false).** A throw in `resource().read` reached the caller as `ECONNREFUSED 10.0.3.7 resource`, and a raw `mcp:` tool did the same. Resources also lack `signedIn`, and their ctx omits `signal` for no reason.

**6. `testApp` types the wrong side of the schema.** `Tool<Infer<I>>` uses the parsed type:
- With `limit: z.number().default(10)`, `t.tools.q({})` fails with "Property 'limit' is missing", so the default path cannot be tested.
- With a string-to-Date transform, the test must pass a `Date`.
- Use `InferInput`.
- `testApp` also rejects raw handlers by type although it works on them at runtime, and `callTool` rejects tools registered through `mcp:`.

**7. `confirm` must be synchronous.** `confirm: async …` is a type error, so the question cannot look up what it is about. Allow `Awaitable<string>`.

**8. Python checks less than raw.** `mypy --strict` catches `titel=` and `instuctions=` on `MCPServer`. On `App` it misses both, plus `signed_in="no"`, `page=1` and `confirm=`. At runtime:
- A tool with no docstring registers with description `''`, and a duplicate name only logs. C3 and C9 do not hold in Python.
- `signed_in=True` runs after `Resolve`, so an anonymous caller was asked "Remove order 7?" and only then told to sign in.
- `App(page=True)` advertises no extensions, while TS's `createPage` declares MCP Apps. Use the SDK's `mcp.server.apps.Apps`.
- `@server.read` without parentheses loses the raw SDK's helpful message.

**9. Naming.**
- `App` is already exported by `holon-sh/serve` and by `holon.serve`.
- `user` renames what `getContext`, the events API and the README call `principal`.
- `events.event` takes `inputSchema`, so app (c) uses two vocabularies in one file.
- `defineApp` is right, because `createApp` would sit one letter from `createApps`. `ToolError` is fine, as it matches Python's.

**10. Minor.** `Tool` is covariant in its input, so it accepts unsound widening. `types?:` shows up in autocomplete and is always undefined. Use a symbol-keyed `(input: I) => O`.

## Attacks that failed
- **Inference:** `run` or `text` before `input`/`output`, async `run`, no input, a hand-written Standard Schema, tools from a spread or a generic helper.
- **Compile time:** 200 tools checked in 2.36s, against 2.56s raw.

## Feature cliffs

| Feature | Status |
|---|---|
| Prompts, resource templates | `mcp:` acceptable |
| `title`, cancellation | Covered |
| Progress | Acceptable through `ctx.mcp` |
| Icons, `scopeChallenge`, tool `_meta` | **Must cover.** One missing field forces a full rewrite as a raw tool, losing `signedIn`, `confirm` and error hygiene |
| Images, links, embedded resources | **Must cover** (`content:`) |
| Elicitation that returns data | **Must cover.** `run` may not return `inputRequired(...)`, and defect 1 then breaks the raw fallback |
| `instructions`, cache hints, `notify` | **Must cover.** No escape today |
| Result `_meta`, sampling | `mcp:` acceptable |
| Tasks, timeouts | Nothing to wrap: no server task runtime or per-tool timeout in the 2.5 declarations I read |
| File inputs | Python has a server side (`holon/ext/files`); I found none in TS |
| Events (O5) | Pass-through is fine; no sugar needed |

Mixed apps are not coherent today: raw tools get no shared ctx, error policy or confirm.

## What I would ship
TypeScript. `alt.ts` type-checks and runs, both through `defineApp` and on a plain `McpServer`:
```ts
export const tool: { read(spec), write(spec), destructive(spec) };  // confirm/idempotent absent from read
export function addTools(server: McpServer, tools, options?: { page?: Page }): void;
export function defineApp(manifest, {
  tools, page, extensions,
  server?: Omit<McpServerOptions, "extensions">,
  handler?: CreateMcpHandlerOptions,
  setup?: (server: McpServer, request?: McpRequestContext) => void,
}): McpHttpHandler & { tools; createServer(): McpServer };

const remove = tool.destructive({
  description: "Remove an order.",
  input: z.strictObject({ id: z.string() }),
  output: z.strictObject({ removed: z.string() }),
  signedIn: true,
  confirm: ({ id }) => `Remove ${id}?`,
  mcp: { icons },                           // the rest of registerTool's config
  run: async ({ id }, { user }) => ({ removed: id }),
});
addTools(existingRawServer, { remove });    // adopt one tool at a time
```
- `run` may also return `inputRequired(...)`, and `content: output => string | ContentBlock[]` replaces `text`.
- Caveats: image blocks returned from an output-less `run` need `as const`. `addTools` on a raw server whose own `verify` hook rejects unknown states needs that hook to let the prefix through; I did not test that case.

Python. This passes `mypy --strict`, and I ran it in-process with accept, decline and anonymous callers:
```python
User = Annotated[Principal, Resolve(_principal)]   # raises ToolError when anonymous

@tools.destructive(idempotent=True)                # tools = Effects(server), any MCPServer
def remove(id: Annotated[str, Field(description="The order's id.")], user: User) -> Removed:
    """Remove an order."""
```
- The parameter type is the sign-in requirement, so `signed_in=` and `user()` both go. `user` stays out of the input schema, and with `user` declared first an anonymous caller was refused before any question.
- Compose over `MCPServer` rather than subclass it, and type the options with `Unpack[TypedDict]`.
- This resolves O2 (no second `App`) and O3 (`tool.read` matches `@tools.read`).

**Shape:** `defineApp` over `addTools` beats a builder, file routing or classes, because the unit stays a raw `registerTool` call. `ServerExtension` is `@experimental` ("may change in a minor release"), so keep it as pass-through only.

**Belongs elsewhere:**
- The ToolError/unexpected-error split belongs in the TS MCP SDK; Python already has it, and raw TS apps leak without it.
- The page's `frontend` directory belongs on `createPage`.
- Fix the scaffold's `page.serve` bug (G10) now, whatever happens to this layer.
