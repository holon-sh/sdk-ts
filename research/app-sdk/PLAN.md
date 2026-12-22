# Plan and open decisions

## Decisions that are the owner's

Each has a recommendation. None has been made.

### 1. Where a function says what it does

Today a declaration wraps the function:

```ts
/** Remove one of the caller's orders. */
const remove = destructive(async ({ id }: { id: string }, ctx: Context): Promise<{ removed: string }> => { ... }, {
  authorize: ({ id }, { principal }) => ...,
  confirm: ({ id }) => `Remove order ${id}?`,
});
export default defineApp(import.meta, manifest, { greet, remove });
```

A reviewer proposed, and ran, grouping in the app's definition instead
([candidates/ts-grouped](candidates/ts-grouped)):

```ts
/** Remove one of the caller's orders. */
async function remove({ id }: { id: string }, ctx: Context): Promise<{ removed: string }> { ... }

export default defineApp(import.meta, manifest, {
  read: { greet, count },
  destructive: { remove },
  confirm: { remove: ({ id }) => `Remove order ${id}?` },
});
```

| | Wrapping (today) | Grouping (candidate) |
|---|---|---|
| Functions | Wrapped in a call; long signatures sit inside it | Plain `function` declarations |
| An undeclared effect | Possible, with a lint finding | Cannot be written |
| A delete listed as a read | One word among many | One line of the app's definition |
| Options | Beside the function | Away from it; a mistyped name is caught at start, not by the type checker |
| Calling a function from code | Refused by its type when it has a guard | Always allowed, because guards are not on the function |
| Review | Two rounds | One reviewer's spike, unreviewed |

It also settles the earlier question of what a bare function should default to: there are no bare functions.

**Recommendation:** grouping, for TypeScript. It is the closest thing to "just functions", and it makes the effect of
every function visible in one place. It needs its own review before anyone relies on it, and Python should keep
decorators, which already leave the function plain.

### 2. Whether `authorize` exists

One reviewer would drop it: its name invites the access rules that belong to the control plane, it loads the record a
second time, and it answers a mistyped id with "not allowed", so a model tells the user they lack permission. Their
replacement is a helper the function calls, which throws `ToolError("You have no order X.")` for missing and
forbidden alike, and which `confirm` calls too. The Python reviewer would keep it and put the caller first, so the
type checker can check it.

**Recommendation:** drop it in TypeScript if grouping is chosen, since the helper then cannot be skipped. Keep it in
Python with the caller first. If it stays anywhere, change its fixed sentence to one that is true for a missing
record too.

### 3. What to do where a type cannot say enough

Three proposals, all run by reviewers:

- **Constraints as types** in place of tags: `limit?: number & Integer & Minimum<1> & Maximum<100>`. A misspelling is
  a type error, and it works on aliases, nullable members and array items.
- **A schema for one function's input**, where a type falls short: `{ input: z.strictObject({...}).refine(...) }`,
  passed straight to `registerTool` and checked against the function's parameter by the type checker.
- **More result shapes**: a union of objects at the top level, arrays and numbers wrapped as `{ result }`, and an
  exported `Json` type for free-form data.

**Recommendation:** take the first two. Tags fail quietly by nature and the reader has needed six fixes around them.
Take unions of objects; leave wrapping arrays for later.

### 4. Where functions are read in production

Reading at start is simple and cannot go stale, and costs about a second and a compiler in the image. The alternative
is for a deploy's build to read once and store the result in the image, which cannot change afterwards.

**Recommendation:** keep reading at start until a deploy has actually been run with it, then add the stored form for
deploys only. Never let a local command write something an app trusts.

### 5. Making the cheap path the honest one

`holon check` sees the tool list and none of the source. The plan item is a source-level check that reports a
changing function under `read`, `authorize: () => true`, `confirm: false` on a delete, a rethrown internal message
and JSON sent as text, and that stays quiet on honest text results.

**Recommendation:** build it into `holon check` for functions apps, on the syntax tree and not on text. This is the
largest remaining gap against the "no footguns" requirement.

### 6. Smaller ones

- **`openWorld`.** Removed under the control-plane rule. A reviewer argued it says what a tool talks to, which only
  code knows. Recommendation: leave it out; egress is the installation's.
- **`import * as tools` as the function list.** Safe, because a module's exports cannot be reassigned, and it removes
  listing each function twice. Recommendation: allow it.
- **The error policy upstream.** A raw TypeScript app sends any thrown message to callers. Recommendation: propose
  the fixed-sentence policy to the MCP TypeScript SDK, so raw apps get it too.
- **Python's remaining differences.** A typed test call (`ada.call(remove, id=...)`), named options on `define_app`,
  whether `add_functions` stays. Recommendation: take the first two; drop `add_functions`, since `define_app`
  already returns an `MCPServer`.

## Next steps, in order

1. Decide 1 and 2, since they change what every example looks like.
2. A third adversarial review of whatever shape is chosen, and of the code changed since the second round.
3. Run `holon dev` and `holon deploy` on a cluster with a functions app and with a raw app.
4. Move the reader to `$defs` for shared types, and fix the open reader items in STATUS.md.
5. The source-level check in `holon check`.
6. Constraints as types, and the per-function input schema.
7. Move the CLI's own TypeScript tooling to 7.1, which also fixes the `holon check` crash on apps with hooks, and add
   a functions app to the CLI's tests.
8. Bring Python level on the items still open in STATUS.md.
9. Fix the existing-repository bugs listed in STATUS.md, starting with the `holon init --lang ts` template.
