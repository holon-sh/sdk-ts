**Verdict.** For most functions, the functions style as it stands is better for an author than the raw MCP SDK with zod. It is a third shorter and needs no casts. Its tests are typed, and it stops two leaks that ordinary raw code has. The strongest reason not to adopt it yet is that the schema reader silently loses things an author wrote, and `holon check` stays green: a description is cut at the first `@word`, `@min 1` vanishes, and fields of a union result are dropped at run time.

I reviewed the committed code (sdk-ts `c6b4f8b`, cli `6a233b0`). Both working trees were being edited by someone else while I worked, so some findings may already be fixed. I changed nothing under `/home/user`. My work is in `<scratch>/review4-dx/`.

---

## A. Building the same app twice

The app is a support desk with ten tools: `desk-fn/` in the functions style and `desk-raw/` in the raw style. Both pass `holon check` and the same five tests.

| | Functions | Raw + zod |
|---|---|---|
| `server.ts` | 114 lines, 5,341 characters | 157 lines, 8,028 characters |
| Longest line | 277 characters | 194 characters |
| Test file | 50 lines, typed calls | 61 lines, 16 of them a hand-written client; results are `any` |
| Casts | 0 | 1, plus `any` in tests |
| Placeholders | 2 (`_: Record<string, never>`) | 0 |
| Written twice | each function's name (declare, then list) | each result (`content` and `structuredContent`), hidden behind a helper |
| Commands to first green check | 7, two refused by a CLI rule that affects both styles | 5 |
| Rules to learn | 8: two import sources; input before context; written result types; the tag list; no spreads; `confirm` required; guarded functions cannot be called; comment placement | 5: factory per request; `ctx.http` for the caller; result shape; page wiring; the confirm protocol |

I wrote the raw version second, so its lower command count is partly practice. The write-up's "9 lines against 27" is true for one tool; at ten tools the saving is 27% of lines.

**Friction, most painful first**
1. **A function that only needs its caller is refused.** I wrote `({ principal }: Context)` first, as anyone would. The error was `myTickets input: a function takes its input first and its context second; with no input, write (_: Record<string, never>, ctx: Context)`. The reader has already recognised the context at that point.
2. **Tests cannot run on a clean checkout.** `node --test` fails with `ERR_MODULE_NOT_FOUND … generated/holon-sh/index.mjs`. The raw scaffold's server does not import `#holon-sh`, so it does not have this problem.
3. **A text function always gets a lint finding** (`readTicket: has no outputSchema`) that the author cannot clear. Raw has it too, but here text is an advertised result.
4. **`-s` is refused in an app directory that has a `holon.yaml`**, even when given `.`: `-s names one app's dependencies; pass that app's DIR`. I had to delete the file. Both styles.
5. **Signatures sit inside calls.** `write(async ({…}: {…}, {…}: Context): Promise<{…}> => …, {…})` produced the 277-character line.
6. **Reader errors have no file or line.** With a function in `tickets.ts`, the error names only `server.ts`.
7. **Testing a call to another app** took `handle` from `holon-sh/serve`, a hand-made HTTP server and `MAIL_MCP_URL`. `testApp` exposes no endpoint. Both styles.
8. **Splitting files:** `{ ...tickets }` is refused, so each name is imported and listed.

**Where functions did better**
- Renaming or removing a function is a type error in the tests. In raw, type checking and `holon check` pass and only the test run fails.
- Moving to `src/` without updating `tsconfig.json` is refused. A raw app passed `holon check` with a deliberate type error in `src/`.
- `Pick<Ticket, "id">` carries the member's description and constraints. The write-up never mentions this, and it is the best way to avoid repeating yourself.

---

## B. How sloppy or reward-hacky it looks

**Read as a pull request.** Functions are cleaner for plain tools, errors, identity and confirm. Raw is cleaner for constraints, defaults, reusable fields and union inputs. My raw confirm was six lines, and it runs for an "accept" nobody asked for.

**Raw's defaults leak.** With `outputSchema: z.object({ id, total })`, returning a database row sent `passwordHash` in both the text and the structured result. A thrown error sent `connect ECONNREFUSED db-7.internal:5432` to the caller. The functions style stops both.

**Shortcuts, each run through `generate` and `check`:**

| Shortcut | Noticed by |
|---|---|
| `read(…)` or `write(…)` around a delete | nothing |
| `{ authorize: () => true, confirm: false }` | nothing |
| `/** Does it. */` | nothing |
| `(await db.find(id)) as never` under a false result type | nothing in `check`; the runtime fails the call |
| `catch (e) { throw new ToolError(e.message) }` | nothing; it sends the internal message |
| One `json: string` input, or `Record<string, string>` | nothing |
| `Promise<string>` returning `JSON.stringify(row)` | a finding, but honest text gets the same one |
| Bare function | a finding: `declares no readOnlyHint, destructiveHint…` |

**The incentives are backwards.** The lint nags two honest states (text, and an undeclared effect) and is silent on every lie. The shortest way to clear the bare-function finding is `read(`. The honest `destructive(…, { confirm })` is the longest option.

A 40-line source check (`lint.mjs`) reported the wrong `write`, `authorize: () => true`, `confirm: false`, `as never`, the rethrown message and JSON-as-text. On the example app and both desk servers it reported nothing. It matches names and text, so it would need care before shipping.

**Where the interface leaks its implementation**
- Callers read validator internals. For a misspelt argument, functions say `#: Property "limt" does not match additional properties schema.; #/limt: False boolean schema.` Raw says `Unrecognized key: "limt"`.
- A `server.js` entry gets a stack trace: `node:url fileURLToPath is unavailable: contract evaluation has no node:url`.
- `string | null` with `@maxLength` gets `@maxLength applies to a string, and this is not one`.
- A union of objects as input gets `a function takes one object of named arguments`, which it is. Raw accepts unions for both input and result.

**Hacks that should not ship**
- **`importsFunctions` in `clients.go` breaks raw apps.** A commented-out `import { defineApp } from "#holon-sh"` inside a block comment made `generate` add `functions.mjs`. With the `holon-sh` version raw apps have now, the app then failed to start: `Package subpath './app' is not defined by "exports"`. The regex also misses imports by relative path that the TypeScript reader accepts, so by reading, such an app passes `check` and fails under `holon dev`.
- **`runner.mjs` splices a re-export line** into the generated index and overlays "fresh" modules.
- **`app.ts` blanks the signed token in two places.** The source is `serve.ts:259`, which puts it in `authInfo`. Fixing it there would also cover raw apps.

---

## C. Wrong or overstated claims in the write-up

**False**
1. *"A doc comment directly above the function | The description."* `/** Assign a ticket. Give the handle with its @sign, never the email: emails are rejected. */` became `Assign a ticket. Give the handle with its`. No finding. Line breaks and lists are also flattened.
2. *"A tag that cannot be applied is refused."* `@min 1 @max 30` is dropped silently, and so is any tag on a type alias (`/** @pattern ^T-\d+$ */ type TicketId = string`). Parameters typed with `z.infer` lose every constraint and `.describe()`.
3. *"A comment mentioning `defineApp` broke a raw app | Imports are read from the syntax tree."* Only in the SDK half. The Go half still uses a regex and still breaks a raw app (section B).
4. *"So an edited type can no longer run against an old schema."* It can when the type is outside the app's directory. I edited `../shared/types.ts` and the app kept serving the old schema until I regenerated.
5. *"Extra members are dropped silently, as zod's `z.object` does."* In a raw MCP app they are sent, so the write-up undersells its own feature here.

**Overstated**
- *"reduced to what its type declares."* For a result typed `{ id } | { id; snippet }`, the value `{ id, snippet }` was sent as `{ id }`. The first alternative that fits after trimming wins. The same happened to a payment's `iban`. Nothing is logged.
- *"A failing `authorize` refuses in the same words as one that says no."* A `ToolError` thrown there sends its own words. That is useful, but undocumented.
- *"The CLI and SDK cannot disagree about the format."* The CLI's templates hard-code calls to the SDK's `bind` and `current`.
- *"The same type, const or enum."* The compiler sorts unions, so `low, normal, high, urgent` is published as `high, low, normal, urgent`. The enum also has no `type`, where zod's does.
- *"What zod states and this cannot: … defaults."* `limit = 20` is already in the source, and the reader can publish it (I did).
- The TypeScript limit about `^7.0.2` is out of date.

**Omitted**
- Results cost more: 5,000 rows took 1.1–1.7 s against 0.19–0.24 s for an equivalent raw tool.
- A tool added through `setup` is missing from `testApp(...).functions`' types.
- Arrays, numbers and unions cannot be returned. `Record<string, unknown>` cannot be accepted, so free-form fields need a raw tool.
- `testApp` also runs raw apps, so it is worth shipping whatever is decided here.

**Confirmed**
- The example's check and test, and the greet contract comparison (9 lines against 27).
- Raw contract of 979 bytes; hand-built server with a raw zod tool.
- 85 of 85 SDK tests, 15 of them in the two new files; the four CLI test packages.
- Start and generate times were slower here, in similar proportion.

---

## D. The interface I would want, ranked

I ran spikes of 1–6 in copies of the SDK and the contract runner. The ten-tool app passes the same tests rewritten this way (120 lines). I did not change the Go CLI, so `holon check` itself has not run these forms.

**1. Stop losing what the author wrote (do this whatever else is decided).**
- Treat `@` as a tag only for known constraints or at the start of a line.
- Refuse unknown tags. The spike says `@min is not a tag this reads: the constraints are @minimum, …`.
- Keep line breaks and enum order, and add `type` to enums.
- Apply constraints to the matching half of `T | null`.
- Send a union value whole when it already fits.
- Hash every source file outside `node_modules`, including `../` (not spiked).
- Cost: about 60 lines.

**2. One import, and nothing generated for the first run.**
```ts
// before
import { defineApp } from "#holon-sh";
import { read, … } from "holon-sh/app";
// after
import { defineApp, ToolError, type Context } from "holon-sh/app";
export default defineApp(import.meta, { name, … }, { … });
```
- `import.meta` tells the SDK where the app is, and the contract runner can hand signatures over through it.
- This deletes the Go regex, the generated `functions.mjs` and the runner's splicing. Raw apps are then unaffected by construction, and their contract through the changed runner was byte-identical.
- Type checking and tests passed with no `generated/` directory.
- `#holon-sh` stays for calling other apps.
- Cost: one unfamiliar argument, and the CLI must store signatures as a JSON file.

**3. Plain functions, grouped by effect.**
```ts
// before
const remove = destructive(async (…) => {…}, { authorize, confirm });
// after
async function remove(…): Promise<{ removed: string }> { … }
defineApp(import.meta, info, { read: { greet }, destructive: { remove }, confirm: { remove: … } });
```
- The groups match the console's three headings.
- An undeclared effect cannot be written, which settles the "default to write" question.
- Listing a delete under `read` is visible in one line of a diff.
- `confirm` is required for every destructive function, and its input is typed.
- Cost: options sit away from the function. A mistyped name in `confirm` can pass the type checker, but the runtime refuses it.

**4. Drop `authorize`; check ownership in the function.**
- Its name invites the access decisions the owner wants left to the control plane (the rule in the project's memory note).
- It loads the record twice, and it answers a mistyped id with "not allowed for this caller", so a model tells the user they lack permission.
- A helper that throws `ToolError("You have no order X.")` covers missing and forbidden alike. It cannot be skipped by a direct call, so functions stay callable.
- `confirm` calls the same helper, which also lets the question name the record. If `confirm` does not, the caller is asked and then refused.
- If `authorize` stays, change its fixed sentence to one that is true in both cases.

**5. Context alone, and any JSON result.**
- `mine({ principal }: Context)` works without a placeholder.
- A string, number or array is sent as `{ result: … }` with a schema, as Python does. That should clear the text finding.
- Object results keep their written type.

**6. Constraints as types, and a schema where types fall short.**
```ts
limit?: number & Integer & Range<1, 50>;       // a misspelling is a type error
input: { importTickets: z.strictObject({ … }) } // checked against the function's parameter
```
- Descriptions stay in doc comments.
- The zod input ran with a transform and a refinement, and a schema that did not match the parameter was a type error.
- Cost: a small `holon-sh/schema` module, and two ways to write constraints until the tags go.

**7. Errors, findings, silence.**
- **Error:** anything the reader cannot represent, unknown tags, destructive without `confirm`. Add file and line.
- **Finding:** the `lint.mjs` list in section B, and nested members without descriptions.
- **Silent:** text results, and a default that is not a literal.
- Also rewrite validator messages for callers (not spiked).

**8. Names.** Keep `defineApp`, `ToolError`, `testApp`, `read`, `write` and `destructive`; `ToolError` matches Python. `addFunctions` is needed only for hand-built servers. Let `testApp` take other apps, as in `{ apps: { mail } }` (not spiked).

**The version I would show the owner** (type-checks, and passes its test with nothing generated; `final/`):

```ts
import { defineApp, ToolError, type Context } from "holon-sh/app";
import { orders, type Order } from "./orders.ts";

/** Greet someone by name. */
function greet({ name }: { /** Who to greet. */ name: string }): string {
  return `Hello, ${name}!`;
}

/** Count the open orders. */
function count(): number {
  return orders.open();
}

/** Remove one of the caller's orders. */
async function remove({ id }: { /** The order's id. */ id: string }, { principal, signal }: Context): Promise<{ removed: string }> {
  own(id, principal);
  await orders.remove(id, { signal });
  return { removed: id };
}

function own(id: string, principal: Context["principal"]): Order {
  const order = orders.get(id);
  if (!order || order.owner !== principal?.subject) throw new ToolError(`You have no order ${id}.`, { data: { code: "not_found" } });
  return order;
}

export default defineApp(import.meta, { name: "com.example/orders", version: "0.1.0", description: "The orders app" }, {
  read: { greet, count },
  destructive: { remove },
  confirm: { remove: ({ id }, { principal }) => `Cancel the order for ${own(id, principal).item}? This cannot be undone.` },
  page: ["greet"],
}, { dist: "./dist/" });
```

The file in `final/` also has a `mine` function that takes only its context.

---

## E. Keep as it is
- `testApp`: real HTTP, `.as()`, `elicit`, typed calls. It is the best part of the prototype.
- Trimming results to the declared type, once unions are fixed.
- One fixed sentence plus a reference for unexpected errors, with the cause in the log.
- Requiring a written type for object results.
- Refusing spreads and computed names in the function list.
- Requiring destructive functions to say whether they ask, and the sealed confirm.
- Reporting every reader problem at once, by function and member.
- Reading signatures again when the source changes.

**Where to look** (all under the working directory above): `desk-fn/`, `desk-raw/`, `desk-new/` (the ten-tool app in the proposed form), `final/`, `lint.mjs`, `tooling2/` (contract runner), and `sdkcopy/packages/node/src` (compare with `src.orig` beside it).
