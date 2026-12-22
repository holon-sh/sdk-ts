# How the design got here

Four versions. Each gave way because of something specific, and the reasons matter more than the versions.

## Version 1 and 2: sugar over zod

The first design kept zod and shortened the MCP SDK's calls: a `tool()` helper with effect variants, a `defineApp`
that wired the server and page, an error policy, and a confirm built on MCP elicitation.

Three reviewers attacked it ([reviews/00](reviews/00-round-0-v1-errors-and-leaks.md),
[01](reviews/01-round-0-v1-ergonomics.md), [02](reviews/02-round-0-v1-compatibility.md)). What broke:

- A confirmation accepted for one set of arguments ran the tool with another.
- Five error paths still sent internal messages to callers.
- Type errors pointed at the output schema, so the cheapest fix was to delete it.
- The CLI did not recognise the first Python form as a server.

Version 2 closed those. It passed the unmodified CLI, and the scaffold app written with it had a contract
byte-identical to the raw one.

## Version 3: functions and types

The owner then asked three things: read schemas from TypeScript types instead of writing zod, call the unit a
function, and keep out of code anything the control plane can change.

- **Types.** A spike showed TypeScript 7.1's API can read a function's parameter and result types and doc comments,
  and JSON Schema is what MCP sends anyway: the MCP SDK takes it through `fromJsonSchema`. Validation at the boundary
  is kept, because the schema read from the type is registered and enforced exactly where a zod schema would be.
  What is lost is what zod does beyond shape: refinements, transforms, coercion and custom messages.
- **Functions.** A plain function is the unit, with `read`, `write` and `destructive` to say what it does. A bare
  function declares nothing: MCP's default for an undeclared tool is "may be destructive", and defaulting to `write`
  would claim something nobody said.
- **Control plane.** The CLI already sets, per tool, sign-in, scopes and which apps may call, plus egress, config and
  secrets. So `signedIn`, scope checks and `openWorld` were removed from the interface. `authorize` stays only for
  what the control plane cannot know, such as who owns a record.

In version 3 the CLI read the types and wrote the schemas into the generated `#holon-sh`.

Three reviewers broke it in about thirty ways ([reviews/03](reviews/03-round-1-v3-runtime.md),
[04](reviews/04-round-1-v3-ergonomics.md), [05](reviews/05-round-1-v3-schema-reader.md)). The structural one:
`holon dev` reads an app's contract from the running app and never runs the CLI's generator, so a functions app could
not start under `holon dev` at all.

## Version 3.1: the reader moves into the SDK

The reader became part of the SDK (`holon-sh/signatures`). The CLI asked the app's own SDK to read, wrote the result
into a generated `functions.mjs` with a hash of each source file, and the app read its functions again at start
whenever a hash differed. `defineApp` was imported from the generated `#holon-sh`.

This passed its own tests and the CLI. The owner then set TypeScript 7.1 as the floor, asked for Python to be brought
level, and asked for a second review in which each reviewer also wrote real code with the interface.

Four reviewers ([reviews/06](reviews/06-round-2-v3.1-runtime.md) to [09](reviews/09-round-2-v3.1-python.md)) found:

- **Stale schemas.** The hashes covered the app's own files, so a type edited in a shared folder, a dependency, a
  repointed path or a new file that shadows an old one left the app serving the old schema, silently.
- **The CLI and the SDK disagreed on what a functions app is.** The CLI decided with a text scan of imports. A
  commented-out import in a raw app made it write a module that broke that app on the published SDK, which is a
  break of the raw-compatibility requirement. Unusual but valid import spellings went the other way.
- **Any file in the project that called `defineApp` could block the app**, such as a test fixture.
- **Tests could not run on a clean checkout**, because `defineApp` came from generated code.
- Many reader faults: a function given another function's description, text cut at any `@`, misspelt constraint tags
  dropped, declared members of a union result dropped, a caller able to state its own identity through
  `Pick<Context, "caller">`.
- In Python: undeclared members sent to callers, an accepted confirm usable through another app, and declarations
  lost under an ordinary decorator.

## Version 3.2: one import, read at start, nothing stored

The first four of those have one cause: signatures were stored, and found by scanning. Version 3.2 removes both.

- `defineApp` and `addFunctions` are imported from `holon-sh/app` and take `import.meta` first.
- The reader starts from the file that makes the call and reads only that call.
- Nothing is generated or stored for functions. An app reads its own when it starts.
- Where the CLI evaluates an app to read its contract, without a file system, it loads the reader from the app's own
  SDK and leaves it on that file's `import.meta`.

The CLI's part shrank to 27 lines in the contract runner, and its generator is back to what it was before the
prototype. A raw app never reaches any of it.

The same pass fixed the reader and runtime faults listed in [STATUS.md](STATUS.md), added functions that take their
context alone, made a guarded function uncallable in its type, added the expected-question option to tests, and fixed
the Python layer's breaks.

The cost of 3.2 is stated in STATUS.md: an app now needs TypeScript 7.1 and its source where it runs, and spends
about a second reading at start.

## What has not changed since version 3

The shape an author writes: functions, doc comments, `read`/`write`/`destructive`, `authorize`, `confirm`,
`ToolError`, `testApp`. Reviewers proposed changing that shape too. Those proposals are in
[candidates/](candidates) and are the first decision in [PLAN.md](PLAN.md).
