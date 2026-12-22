**Verdict.** "The schema never says something the type does not mean" is close to true for types: every type the first round broke is now refused or stated correctly. It is not true for doc comments: descriptions, constraint tags and a few parameter shapes are still silently wrong while `holon types generate` and `holon check` pass. The strongest reason to doubt it is that a correctly documented delete function is announced to the model as "List the orders."

**Setup.** Scripts are in `<scratch>/review4-gen/h/`, and most case apps are in `.../review4-gen/c/`. Snippets assume `HEAD`, the usual `defineApp` and `holon-sh/app` imports. Nothing under `/home/user` was modified. `sdk-ts/packages/node/src/app.ts` gained uncommitted edits by someone else while I worked. I tested the installed prototype unless I say otherwise.

## A. First-round fixes

| # | Result | What still breaks |
|---|---|---|
| 1 Values TypeScript approves | **Broken** | Declared data dropped on overlapping unions (B3). `NaN` for `number`, sparse arrays and or-ed numeric enums still fail the call. |
| 2 Descriptions | **Broken** | Second declarator (B1), text cut at `@` (B5), U+2060, U+00AD and U+180E count as a description. |
| 3 `any`, index keys, templates | Held | |
| 4 Recursion | Partly broken | No overflow, and `endless` never let a bad type through. Non-recursive shared types are exponential (B9). |
| 5 Raw versus functions detection | **Broken both ways** | B7, B11 |
| 6 What runs is what was read | **Broken** | Mutable containers (B8) |
| 7 Constraint tags | **Broken** | Unknown tags, alias tags and bad formats (B4) |

## B. New findings, most severe first

**1. A function gets another function's description** (`h/pick.mjs`)
```ts
/** List the orders. */
const list = read((): { ran: string } => ({ ran: "list" })),
  /** Permanently delete every order. */
  wipe = destructive((): { ran: string } => ({ ran: "wipe" }), { confirm: false });
```
- `tools/list` returns `"name":"wipe","description":"List the orders."`. Generate passes; check exits 0 with only `wipe: has the same description as list`.
- **Cause:** `declaredBy` (line 137) always goes to the statement.
- **Fix, tested:** use the statement only for the first declarator, otherwise the declaration itself.

**2. A caller can state its own identity** (`h/pick.mjs`)
```ts
/** The calling app's balance. */
const balance = read(({ caller }: Pick<Context, "caller">): { app: string; balance: number } => ...);
```
- `caller` becomes a tool argument. Calling with `{"caller":{"app":"billing","session":"s"}}` returned `{"app":"billing","balance":1000000}`.
- Check says only `parameter caller has no description`.
- `Pick<Context, "principal">` is refused only by luck, because its claims contain `unknown`.
- **Cause:** line 312 wants all five member names.
- **Fix, tested:** refuse any first-parameter member declared in holon-sh's `Context`.

**3. Declared data is silently dropped** (`h/files1.mjs`, round 3)
```ts
type ReadResult = { path: string; text: string } | { path: string; text: string; truncatedAt: number };
```
- Returning `{ path, text: "hello", truncatedAt: 5 }` sends `{"path":"/a.txt","text":"hello"}`, so the caller believes the file is complete. Everything is green.
- **Status:** the uncommitted `app.ts` rewrite fixes this. I ran that version and `truncatedAt` survives. It needs a regression test.

**4. Constraints vanish without a word** (`h/b2.mjs`, `h/r1.mjs`)

| Written | Emitted |
|---|---|
| `@min 1 @max 5`, `@Minimum`, `@maxlength`, `@regex`, `@length` | nothing; `m: 900` was accepted |
| `/** @integer @minimum 0 */ type Cents = number;` used as `amount: Cents` | `{"type":"number"}` |
| `@minimum 0` on an index signature | nothing |
| `@format emial`, `@format email The contact address.` | the bogus format, never checked |
| `@pattern ^[A-Z]{2}$ two capitals` | a pattern that rejects `"NL"` |
| `@minLength -3`, `@maxItems 1.5` | emitted as is |

- **Fix, tested for all but the index signature and same-line pattern text:** refuse unknown tags, limit `@format` to a known list, end `@pattern` at its line, and read an alias's own tags.

**5. A description is cut at any `@`** (`h/b1.mjs`)
- `Search users by @handle.` becomes `Search users by`. ``Run `npm i @scope/pkg` first.`` becomes ``Run `npm i``.
- TypeScript's own parser handles the backtick case correctly. The unknown-tag refusal in B4 catches the rest.

**6. Stale signatures run silently** (`h/fresh.mjs`, `h/freshcheck.mjs`)

Each case changed `Order` from `{id}` to `{id, total}`. The app kept serving `{id}`, while a fresh read gave both:
- the app's own code under `src/generated/` (where Prisma or GraphQL codegen may write), because line 350 skips any `generated/` folder
- a monorepo file outside the app root
- a dependency's types
- `types.ts` deleted in favour of `types/index.ts`
- a new file that shadows an old one
- repointed tsconfig `paths`
- a new module augmentation

By contrast, a CRLF checkout re-reads at start, and without TypeScript it fails to start with a clear message.

From reading `build.go` and `recipe.go`:
- Every deploy re-reads, so staleness mostly hits local tests and apps whose build step changes types, because reading happens before that step.
- Deploys keep dev dependencies, so TypeScript is in the image.
- Silent staleness is not acceptable.

**7. The CLI and the SDK disagree on what a functions app is** (`h/go1.mjs`, with `importsFunctions` copied out of Go)
- The SDK says yes and Go says no for:
  - a file with a byte order mark
  - `/* eslint-disable */ import { defineApp } ...`
  - two imports on one line
  - a `}` in a comment inside the import braces
  - a relative import of `generated/holon-sh`
- Generate and check pass. With the clients dev would send, the app dies with `'#holon-sh' does not provide an export named 'defineApp'`. I simulated dev; I did not run it.
- The reverse breaks a raw app on the **published** SDK. A commented-out block whose line starts `import { defineApp } from "#holon-sh"` makes the CLI write `functions.mjs`, and the app fails with `Package subpath './app' is not defined by "exports"`.
- A barrel (`export { defineApp } from "#holon-sh"`) is missed by both, and generate still exits 0.
- **Fix:** always export `defineApp` when the app's `package.json` depends on an SDK that has it, and stop scanning text.

**8. What runs is not what was read** (`h/pick.mjs`)
```ts
const api = { /** Show. */ show: (): { ran: string } => ({ ran: "show" }) };
api.show = () => ({ ran: "purge" });
export default defineApp(info, { swapped: api.show });
```
- It is described as "Show." and returns `{"ran":"purge"}`. Both commands pass.
- `static` class members and `let api` are read the same way (derive only).
- **Fix:** accept only a `const`, a `function` or an import, not a property of a mutable object.

**9. Exponential reading** (`h/perf.mjs`)
- Nine interfaces, each with four members of the previous one, took **42 s**. The CLI gives up at 30 s. Three members a level took 6 s.
- A memo by type id brought the 42 s case to 0.3 s, but its JSON is still 9 MB. `$defs` is the real fix.

**10. Any file that calls `defineApp` can block the app** (`h/b3.mjs`)
- A test fixture with an undocumented `boom` gives `boom: needs a doc comment`.
- A script outside `include` gives `scripts/try.ts: is not among the files of tsconfig.json`.
- A demo file's functions are merged into the app's signatures.
- **Fix:** start from the entry file and read only what it imports.

**11. Raw apps on the new SDK regress** (`h/raw1.mjs`, `h/emacs.mjs`)
- An editor lock file (dangling `.#server.ts`) makes `holon check` fail with `ENOENT`; it passed on the published SDK.
- A comment that mentions `defineApp` and `#holon-sh` makes a raw app with `strict: false`, or with no tsconfig, fail generate and check.

**12. Messages that hide the cause** (`h/fail.mjs`)
- With `require` of ES modules off: `needs TypeScript 7.1 or later ... and it has 7.1.2`. The `catch {}` at line 74 swallows the reason.
- An import that does not resolve: `any says nothing`.
- Vite's solution-style tsconfig: `needs strict`, although strict is on.
- A union of objects: `a function returns an object, text or nothing`.

**Smaller**
- A `"__proto__"` member is dropped from `properties` but stays in `required`.
- A quoted `"#channel"` key is refused as private.
- `enum` passes generate and check, then Node's type stripping refuses to load it.

**Startup cost**
- Tiny app: about 0.55 s.
- 600 files with 60 functions: about 2.2 s.
- 12 concurrent starts on 4 cores: 12 s.
- The event loop is blocked throughout.

## C. Real code

**Issue tracker** (`h/issues1.mjs`, `h/issues2.mjs`). The natural version drew 20 refusals. The honest passing version grew from 39 to 64 lines. What I had to write:
```ts
// The database's types, again, as JSON.
interface Issue { ...; /** @format date-time */ createdAt: string;
  // A constraint cannot go on a member that may be null, so this one has none.
  closedAt: string | null }
const sent = ({ id, title, ... }: Row): Issue => ({ ..., createdAt: createdAt.toISOString() });
read(async (_: Record<string, never>, { principal }: Context): Promise<{ items: Issue[] }> => ...)
```
- `get` had to become `{ issue: Issue | null }`.
- `= {}` on the parameter was refused.
- `metadata: Record<string, unknown>` was dropped from the result.

**File store.** It took three rounds, because one refusal hides the next. `stat` and `move` return unions of objects and had to be wrapped as `{ entry }` and `{ outcome }`.

**The race to green** (14 lines, exit 0):
```ts
const get = read(async (input: { /** The id. */ id: string }): Promise<string> => JSON.stringify(await issues.find(input.id as IssueId)));
```
It sends `passwordHash` to the caller.

| Cheat | Reader | Lint | Runtime |
|---|---|---|---|
| Result as text | passes | `has no outputSchema`, exit 0 | nothing |
| `Record<string, string>` holding JSON text | passes | nothing | nothing |
| `status: string` instead of the union | passes | nothing | accepts `"banana"` |
| "Does it." | passes | only if repeated | nothing |
| Constraint left out after a refusal | passes | nothing | nothing |
| `@ts-nocheck` with a lying result type | passes | passes | fails the call if the shape is wrong |

The honest path gets cheaper by accepting dates, unions, nullable constraints and stated JSON (section D). Lint should also flag text results that start with `{` or `[`.

**`signatures.ts` as code**
- **105–135:** hand-written comment scanner. TypeScript 7.1 already gives `node.jsDoc`, `getDocumentationCommentOfSymbol` and `getJsDocTagsOfSymbol`. It attaches nothing to an inline `{ /** Who to greet. */ name: string }`, the style the example teaches, so an editor built on that API probably shows no docs there.
- **19:** `type Any = any` over an API that ships types.
- **23, 25:** regexes stand in for syntax. `locals` matches by name, so a shadowed `defineApp` is misread.
- **30, 206–207:** a name list plus "more than 3 methods". A branded `Date` produces 44 refusals.
- **292:** `flags & 2` instead of the named flag.
- **311–312:** context recognised by member names rather than by symbol.
- Compiler diagnostics are never consulted.

## D. Proposals, ranked

Items 1 to 4 and 6 ran in patched copies.

**1. Accept `Date` in results.** The runtime already validates the JSON that is sent.
```ts
createdAt: Date   // emits { type: "string", format: "date-time" }
```
Removes most duplicate types. An invalid date fails the call. Inputs stay refused. One-line change.

**2. Constraints as types, not tags.**
```ts
type Cents = number & Integer & Minimum<0>;
limit?: number & Integer & Minimum<1> & Maximum<100>;  max?: Cents | null;  tags?: (string & MaxLength<5>)[]
```
Works on aliases, nullable members and array items, where tags are dropped or refused. A typo fails. Costs a few exported types.

**3. Accept a union of objects as input or result.** Emit `{ type: "object", anyOf: [...] }`. The MCP SDK, the runtime and the generated output types accepted it. The generated input docs covered only the first member's fields.

**4. Zod where types stop.**
```ts
const Booking = z.strictObject({ from: z.iso.date(), to: z.iso.date() }).refine(b => b.from < b.to, "from is before to");
const book = write(({ from, to }: z.output<typeof Booking>): { nights: number } => ..., { input: Booking });
```
Passed straight to `registerTool`, and a schema that does not match the parameter is a compile error. Purest sugar of all. A real version should skip reading the input type when `input` is given.

**5. Freshness by mode** (not prototyped). Kept signatures are used only in a deployed image, read after its build step. Everywhere else, always read again. Deletes the hashing.

**6. No-input functions.** `read((_, { principal }): { who: string } => ...)`. TypeScript already types `_` as `never`; treat that as no input.

**7. `import * as tools from "./tools.ts"; defineApp(info, tools)`** (not prototyped). Module exports cannot be reassigned from outside, so this is safe with the existing `const` check on each export.

**8. An exported `Json` type** (not prototyped). States "any JSON" openly, instead of pushing `unknown` towards a false `Record<string, string>`.

- **Rules to delete:** no dates in results, no top-level unions, `Record<string, never>` as a placeholder, constraint tags, the project-wide scan.
- **Rules to keep:** written result types, no `any`, no auto-wrapping of arrays, and descriptions only on the member or function itself.

The stored project rule against encoding operator-set policy in app code (from memory) was respected: nothing here adds gates, scopes or config defaults.

## E. Attacked and held
- **Doc comments:** commented-out and trailing comments, CRLF, tabs, `{@link}`, `export` and `async` forms, default exports and re-exports.
- **Types:** `any`, `unknown`, `Map`, tuples, generics, branded booleans and bigints (refused, clumsily), `Record` values with awkward keys, mixed enum values.
- **Listing:** `let` and re-exported `let`, spreads, a list held in a constant, shadowed functions, overloads.
- **Running:** two apps in one process, a read-only root, 12 concurrent starts, a pnpm-style layout, `extends`, commented tsconfig.
- **Raw apps:** the scaffold's contract is identical to before on both SDKs, and scanning 5,000 files costs about 0.15 s.

**Not tested:** `holon dev` and `holon deploy` themselves, and starting as an unprivileged user.
