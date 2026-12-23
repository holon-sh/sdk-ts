# Status

As of the code commits named in [README.md](README.md). "Reviewed" below means attacked by an independent reviewer;
"tested" means a test in the repository covers it.

## What was run

| Check | Result |
|---|---|
| sdk-ts `npm test` (type check, then every test) | 86 of 86 pass. 10 runtime tests in `tests/app.test.ts`, 6 reader tests in `tests/signatures.test.ts`. |
| sdk-ts `npm run lint:package` | Clean. |
| cli `go test ./pkg/typegen/ ./pkg/installation/ ./pkg/scaffold/ ./pkg/cli/` | Pass. |
| cli `tooling/typescript` tests | 5 of 5 pass. |
| sdk-py `pytest` | 55 of 55 pass, with the repository's `.venv/bin` on `PATH`. 8 are the layer's own, in `tests/test_app.py`. |
| sdk-py `ruff check`, `ruff format`, `mypy --strict -p holon` | Clean. |
| [examples/ts-orders](examples/ts-orders): its test, with nothing generated | Passes. |
| The same app: `holon types generate`, `holon check` | Both pass. `check` prints one finding, that the bare function `greet` declares no effect, which is the intended behaviour for a bare function. |
| [examples/ts-hand-built](examples/ts-hand-built): `holon types generate`, `holon check` | Pass. The contract lists the two functions and the raw zod tool. |
| A raw MCP SDK scaffold app, with this SDK and this CLI | Its contract is byte-identical to the one from before any of this work (979 bytes). |
| The same raw app with commented-out imports of `defineApp` at the top | Still byte-identical. This is the case that broke raw apps in version 3.1. |
| [examples/py-orders](examples/py-orders): its test, `holon types generate`, `holon check` | Pass, also with `from __future__ import annotations` added. |

The CLI used for the example checks was built from the cli branch at the code commit.

## What was not run

- **`holon dev` and `holon deploy`.** No cluster was available. Under both, an app reads its own functions when it
  starts, which needs TypeScript 7.1 and the app's source in the container. One reviewer read the CLI's build code
  and reports that deploys keep dev dependencies; nobody ran one.
- **A functions app in the CLI's own test suite.** The CLI's tooling tests run on TypeScript 5.9, which cannot read
  types this way. The CLI path for functions apps was checked only with the built binary on the examples.
- **A third review.** Everything changed after the second round is unreviewed: the single-import architecture, the
  reader rewrite, the Python patch.

## Costs measured

- The example app takes 0.8 to 0.9 seconds to import, which includes reading its functions. The event loop is blocked
  while it reads.
- A second-round reviewer measured, on version 3.1: about 0.55 s for a tiny app, about 2.2 s for 600 files with 60
  functions, and 12 concurrent starts on 4 cores taking 12 s.
- The same reviewer measured results of 5,000 rows at 1.1 to 1.7 s against 0.19 to 0.24 s for a raw tool. The runtime
  now validates first and reduces only a result that does not fit, which should narrow that. It was not measured again.
- A type nine levels deep with four members a level still takes 12 s to read (42 s before). The reader expands shared
  types in place; it needs `$defs`.

## Second-round findings

### Runtime ([reviews/06](reviews/06-round-2-v3.1-runtime.md))

| Finding | Now |
|---|---|
| Declared members of a union result were dropped | Fixed, tested. |
| A confirm never completed when a middleware copied the request | Fixed, tested. |
| A confirm never completed for clients from before 2026-07-28 that have their own state check | Fixed as the reviewer patched it. Not tested here. |
| A guarded function called from another function passed `holon check` and always failed | Its type now refuses the call. Tested. |
| A function ran after its caller had left | Fixed. No test of its own. |
| A rejecting async `content` killed the process | `content` may be async. Tested. |
| Checks shared live arguments and identity with the function | Each check gets a copy, and identity is frozen. Tested. |
| `content` on a text function was ignored; `addFunctions` took unknown options | Both refused where the app is defined. Tested. |
| `Manifest.description` was optional though the CLI requires it | Required. |
| Module-level `crypto.getRandomValues` fails in the CLI's contract sandbox | Open. It is the CLI sandbox's limit, and affects raw apps too. |
| `holon check` should print what each changing function does not do | Open. |
| A `find` option, to look a record up once for `authorize`, `confirm` and the function | Open. |

### Reader and CLI ([reviews/07](reviews/07-round-2-v3.1-schema-reader-and-cli.md))

| Finding | Now |
|---|---|
| A function got another function's description | Fixed, tested. |
| A caller could state its own identity through `Pick<Context, "caller">` | Any member of `Context` in the input is refused. Tested. |
| Misspelt tags, tags on a named type, bad formats and negative lengths vanished or passed | Unknown tags refused, named types read, formats limited, counts checked. Tested. |
| A tag on an index signature is dropped; text after `@pattern` on its line becomes part of the pattern | Open. |
| A description was cut at any `@` | Fixed, tested. |
| Stale signatures ran silently | Removed with the stored signatures: there are none. |
| The CLI and the SDK disagreed on what a functions app is | Removed with the text scan. |
| A member of a mutable object was read as one function and ran as another | Refused. Tested. |
| Reading shared types was exponential | Partly: each type is read once, the schema is still expanded. See costs. |
| Any file that called `defineApp` could block the app | Only the calling file is read. Tested. |
| Raw apps failed on an editor lock file, or a comment plus `strict: false` | Removed: the reader runs only when `defineApp` is called. |
| The missing-TypeScript message hid the real cause | It now gives it. |
| A solution-style `tsconfig.json` is refused as not strict | Open. The message now names the file it read. |
| `enum` passes the reader and then fails Node's type stripping | Open. |
| A quoted `"#channel"` key is refused as private | Open. |

### Developer experience ([reviews/08](reviews/08-round-2-v3.1-developer-experience.md))

| Finding | Now |
|---|---|
| A function that only needs its caller needed a placeholder parameter | It takes `Context` alone. Tested. |
| Tests could not run on a clean checkout | They can: nothing is generated for functions. |
| Reader errors had no file or line | They have both. Tested. |
| The CLI's text scan broke a raw app; the runner spliced a re-export into generated code | Both removed. |
| The write-up had five false claims and six overstated ones | The page is rewritten from this folder. |
| Callers read validator internals for a misspelt argument (`#: Property "limt" does not match additional properties schema`) | Open. |
| A text function always gets a lint finding its author cannot clear | Open, in the CLI's lint. |
| Testing a call to another app takes a hand-made server | Open. |
| `{ ...tickets }` is refused, so each function is imported and listed | Open, by design so far. See PLAN.md. |
| `app.ts` blanks the signed context token in two places; the source is `serve.ts` | Open. Fixing it in `serve.ts` would cover raw apps too. |

### Python ([reviews/09](reviews/09-round-2-v3.1-python.md))

| Finding | Now |
|---|---|
| Undeclared members reached the caller, in text results and through subclasses | Every result is reduced to its declared type. Tested. |
| An accepted confirm could be spent through another app or actor | Bound to all Holon says of the caller, for `define_app`. Tested. A plain server given `add_functions` binds what its own settings bind. |
| A function's own resolvers ran before `authorize`, revealing which records exist | `authorize` runs first. Tested. |
| `from __future__ import annotations` broke guarded functions | Fixed. Checked on the example, no unit test. |
| A decorator over a declaration dropped it silently | Refused where the app is defined. Tested. |
| Vacuous types were accepted (`type X = Any`, `NewType`, bare `TypeVar`, `RootModel[Any]`) | Found in the schema they produce, however spelt. Partly tested. |
| Unknown arguments were dropped and the function ran | Refused. Tested. |
| `define_app(auth=...)` was accepted and ignored | Refused. Tested. Other options are still passed through unnamed. |
| Errors inside `async with connect(...)` arrived as an `ExceptionGroup` | The test's own error is raised. Tested. |
| Sync checks blocked the event loop | Run off the loop. Not tested here. |
| An accept with no content, as a TypeScript client sends, is an error | Not supported: the Python MCP SDK takes an accept with its content. |
| `authorize=None, confirm=""` runs with no check | Open. |
| Wording an author did not write reaches callers (`holon:remove.confirm`, pydantic text, `Error executing tool`) | Open for the confirm key, which is the layer's own. The prefix and the validation text are what the Python MCP SDK sends for every tool. |
| A stale confirm is a protocol error where TypeScript asks again; `as_()` drops the calling app | Open. |

## What still passes while lying

Both reviewers who wrote real apps found the same thing: the checks nag honest states and are silent on every lie.
Each of these passes `holon types generate` and `holon check` today, in both languages:

- `read(...)` or `write(...)` around a function that deletes.
- `{ authorize: () => true, confirm: false }`.
- A doc comment that says "Does it."
- A result typed `string` that returns `JSON.stringify(row)`, which sends every column.
- `catch (e) { throw new ToolError(e.message) }`, which sends the internal message.
- `status: string` where a union was meant; `Record<string, string>` holding JSON text.

`holon check` sees only the tool list, so it cannot see any of them. A reviewer's 40-line source check that reports
most of them is in [candidates/source-lint.mjs](candidates/source-lint.mjs). It matches names and text and is not
ready to ship. Closing this gap is a plan item, and it is the main reason "no footguns" is not yet met.

## Limits by design

- Types cannot say what zod can: refinements, transforms, coercion, custom messages, defaults in the schema. There is
  no per-function override yet.
- A result is an object, text or nothing. An array, a number, or a union of objects at the top level is refused.
- An app needs TypeScript 7.1 and its source wherever it runs.
- Confirm proves the client was asked, not that a person answered, and an accept can be sent again until it expires.
- A function that lies about its effect is not detected by anything.

## Bugs found in the existing repositories

Found along the way, on the main branches, and not fixed here:

- `holon init --lang ts` writes an app that fails `holon types generate`: the template calls `page.serve(server)`,
  which no longer exists.
- `holon check` crashes on a TypeScript 7 app that has a hook and a `tsconfig.json`: the CLI's extra type check uses
  the pre-7 compiler API. A first attempt to move it broke the CLI's project-reference test and was reverted.
- The CLI's own TypeScript tooling and its tests run on TypeScript 5.9.
- The CLI's contract sandbox can be escaped during `holon types generate` (`URL.constructor("return process")()`).
  Its own comment says it is not a security boundary.
- `holon-sh/serve` hands tool code the signed context token.
- The CLI's `-s` flag is refused in an app directory that has a `holon.yaml`, even when given `.` ([reviews/08](reviews/08-round-2-v3.1-developer-experience.md), section A).
- `holon check` accepts a Python server under any name, and `holon.serve` requires `server`.
- A `.js` entry gets a stack trace from the contract sandbox.
