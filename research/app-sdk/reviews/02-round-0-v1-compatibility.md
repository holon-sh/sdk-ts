# Compatibility review: C1, C2, C9, C10, O1, O2

Experiments are in `<scratch>/review-compat/`. I changed nothing under /home/user. `holon dev` and `holon deploy` were not run, so claims about them come from source.

## Verdicts

- **C1, Python: BROKEN.** The unmodified CLI does not recognise the draft's own Python example as an MCP server (D1).
- **C1, TypeScript: HOLDS WITH CAVEAT.** With `text: o => o.result` added, a sugar twin of the scaffold matched the raw app byte for byte over `holon-serve`. I compared discover, all lists, call, bad input, `resources/read`, a 2025-06-18 client, GET, DELETE and the page (`diff w.raw w.twin` → IDENTICAL). Caveats are D2 and D4.
- **C2: BROKEN** as "no feature cliff" (D3, D5, D6).
- **C9: BROKEN** for `mcp:` (D6). It holds for the `tools:` literal.
- **C10: HOLDS** for TypeScript. **Python does not read server.json at all.** With server.json naming `com.example/other@9.9.9` and `App("com.example/orders", …)`, the CLI uses the former and `holon check` exits 0 with no warning. Raw Python apps have the same gap.

## Defects, most severe first

**D1. Python sugar apps are invisible to the CLI. REPRODUCED.**
- **Cause:** `serverMention` is `(?i)mcp|modelcontextprotocol|holon[-_]sh` (cli `pkg/typegen/source.go:60`, used at 292). `from holon.app import App` matches none of these. The draft's check called extract.py directly, which skips this gate.
- **`holon check` skips flong silently.** The same file with `# mcp` appended prints `nodesc: parameter x has no description`. Without it nothing prints, and both exit 0.
- **The scaffold page stops type-checking:** `ui/main.ts(1,10): error TS2305: Module '"#holon-ui"' has no exported member 'connect'`. The raw twin passes.
- **The published contract is lost.** Through `typegen.Prepare`, raw gives `identity=com.example/orders@0.1.0 tools=3`; sugar gives `server="" identity=orders@0.1.0`, no schema and no descriptor. From source, deploy would publish that metadata and skip mypy (`CheckEntry` returns not ok).
- **Fix:** put `mcp` in the import path, e.g. `from holon.mcp import …`, which released CLIs already match. Otherwise ship a CLI regex change and drop "no CLI change is needed".

**D2. Without `@modelcontextprotocol/server`, every check passes and the app cannot start. REPRODUCED.**
- **Cause:** it is an optional peer of holon-sh, and sugar code never imports it, so it looks unused.
- I removed it from package.json and changed `run` to `({ nope }) => ({ wrong: nope.length })`. `types generate` and `holon check` both exit 0. `holon-serve` dies with `ERR_MODULE_NOT_FOUND`.
- **Two masks combine:** the sandbox falls back to its vendored copy (`sandbox.mjs:8,66`), and `skipLibCheck` turns the sugar's types into `any`.
- A raw app in the same state fails `types check` with TS2307, so this hole is new.
- **Fix:** make it a non-optional peer or a dependency, and test with it absent.

**D3. The sugar's `requestState.verify` breaks raw multi-round tools. REPRODUCED.**
- `app.ts:193` installs it server-wide, even when no tool uses `confirm`.
- The same raw tool: raw server → `done "plain-state"{"n":"Ada"}`; via `mcp:` → `-32602 Invalid or expired requestState`. The first round succeeds, so lists and types look fine. By the same mechanism it should hit `extensions` too (REASONED).
- **Fix:** drop the server option and verify inside `settle()`, for sugar tools only.

**D4. `page: true` depends on the working directory and does not encode the path. REPRODUCED.**
- Started from the parent directory: raw `GET /` 200, sugar 404, and `resources/read ui://page` fails.
- In a directory named `c#1`: raw 200, sugar 404. In `c%201`: sugar 404. Nothing is logged.
- **Fix:** see O1.

**D5. The sugar leaves out raw options, some of which the platform reads. REPRODUCED** (tsc and key listing) unless noted.
- **`instructions`:** no way to set it. holon-api puts it in llms.txt (`internal/api/discovery.go:523`).
- **Tool `_meta.ui.visibility`:** sdk-ui honours it (`runtime.web.ts:45`), but the sugar only offers `page: true`.
- **Tool `icons`, `scopeChallenge`, and non-text content:** no equivalent. Server.json `icons` are also dropped from serverInfo.
- **`handler.notify` and `handler.bus`:** absent from `App`.
- **`page.meta`:** not reachable from `mcp:`, so a raw page tool must hard-code `ui://page`.
- **What does work:** `createMcpHandler(app.createServer, options)` plus `export const frontend = app.frontend` served correctly, which recovers `notify`, `bus` and the handler options. It cannot recover `McpServerOptions` such as `instructions`.
- **Fix:** add `server?: Omit<McpServerOptions, "extensions">`, accept `_meta` and `icons` on tools, expose `notify`, and pass `{ page }` to `mcp`.

**D6. An async `mcp:` callback silently loses tools. REPRODUCED.**
- `mcp: async server => { await …; server.registerTool("late", …) }` passes tsc, lists only `noop` and logs nothing. An equivalent async raw factory lists `late`.
- **Fix:** throw if `mcp` returns a thenable. A `void` return type does not reject async functions.

**D7. `resource()` leaks raw errors. REPRODUCED.** This contradicts C5. A `read` that throws returns `{"code":-32603,"message":"connect ECONNREFUSED 10.0.3.7:5432"}` to the caller, and nothing is logged. **Fix:** share the tool's error mapping.

**D8. Type errors blame the wrong line. REPRODUCED.** With `effect: "reed"` or a wrong return type, the CLI reports the failure, but the first error is TS2769 on `output`: "not assignable to type 'undefined'". **Fix:** one signature with a conditional return type instead of two overloads.

**D9. Eager `createServer()` changes evaluation order. REPRODUCED.** An `mcp:` callback that reads a `const` declared below `defineApp` throws `Cannot access 'help' before initialization`. Raw factories run later and are fine. **Fix:** document it; the early failure is worth keeping.

**D10. `load()` can refuse a raw app that used to work. REPRODUCED, but contrived.** A default export of `{ ...handler, frontend: "./dist" }` now throws "must export frontend as a file URL"; the old code ignored that member. **Fix:** use `default.frontend` only when it is a file URL.

**D11. server.json becomes mandatory. REPRODUCED.** Without it, generate and serve both fail with a clear "Cannot find ./server.json". The TS and Python scaffolds do not create one, so `holon init` must change. An existing tsconfig with `resolveJsonModule: false` gives TS2732.

## Open decisions

**O1: require an explicit URL.** `page: new URL("./dist/", import.meta.url)` is the less risky choice.
- The platform start command uses relative paths, so its cwd is the app root and the default is safe there (`recipe.go:182`, `dev.go:785`). Monorepo runs, tests and image apps have no such guarantee.
- The scaffold already uses this form.
- Its own trap is `src/server.ts`, which needs `../dist/`. Do not throw when `dist` is missing: the first dev start has not built the page yet (`overlayPlan`). Log it instead.
- If you keep the default, percent-encode the cwd. Python's cwd use is lower risk, because `holon.serve.load` already imports relative to cwd.

**O2: rename the Python module and class.** `App` already exists in `holon/serve.py:61` and `holon/client.py:266`, and `holon.app` is one letter from the generated `holon.apps`. A name containing `mcp` also fixes D1. The TypeScript names are fine.

## Checked and fine

- **Module layout:** `src/server.ts` with `../server.json`; package.json without `"type": "module"`; pnpm install, build, check and serve.
- **tsconfig variants:** NodeNext, node20, exactOptionalPropertyTypes, verbatimModuleSyntax.
- **Two SDK copies (2.5 and 2.6):** `ProtocolError` still passes through at runtime. A typed `mcp:` helper then fails tsc, which is loud.
- **server.json:** a name that differs from package.json, plus title and websiteUrl, flow into serverInfo. The 1–100 character description limit is enforced.
- **Events:** `createEvents()` works in the sandbox and streams over `holon-serve`; SIGTERM ends the stream cleanly.
- **Python:** `from __future__ import annotations` with `signed_in`, sync and async tools, `Context` injection, `instructions` passthrough, and a missing `dist/`. Refusals read "Error executing tool a: Sign in to use this tool.", unlike TypeScript's bare sentence.

**Not tested:** the MCP SDK's own `ext/events` and `ext/skills` extensions, and `confirm` with 2025-era clients.
