# The interface as it stands

Version 3.2 of the prototype. Everything on this page runs; the examples are in [examples/](examples).

## TypeScript

```ts
import { defineApp, destructive, read, ToolError, type Context } from "holon-sh/app";
import { orders, type Order } from "./orders.ts";

/** Greet someone by name. */
function greet({ name }: { /** Who to greet. */ name: string }): { result: string } {
  return { result: `Hello, ${name}!` };
}

/** List the caller's own orders. */
const mine = read(({ principal }: Context): { orders: Order[] } => ({ orders: principal ? orders.of(principal) : [] }));

/** Remove one of the caller's orders. */
const remove = destructive(
  async ({ id }: { /** The order's id. */ id: string }, { signal }: Context): Promise<{ removed: string }> => {
    if (!(await orders.remove(id, { signal }))) throw new ToolError(`There is no order ${id}.`, { data: { code: "not_found" } });
    return { removed: id };
  },
  {
    authorize: ({ id }, { principal }) => principal !== null && orders.isOwner(id, principal),
    confirm: ({ id }) => `Remove order ${id}? This cannot be undone.`,
  },
);

export default defineApp(import.meta, { name: "com.example/orders", version: "0.1.0", description: "The orders app" }, { greet, mine, remove });
```

That file is the whole app. `holon-serve server.ts`, `holon dev`, `holon types generate` and `holon check` take it as
they take any app, because its default export is the handler the MCP SDK's `createMcpHandler` returns.

### What is read, and from where

| Part of the tool | Read from |
|---|---|
| Name | The function's name in the list given to `defineApp`. |
| Description | The doc comment directly above the function. |
| Input schema | The type of the first parameter, an object of named arguments. |
| Argument descriptions | The doc comment on each member. |
| Constraints | Tags on a member or on a named type: `@minimum @maximum @integer @minLength @maxLength @pattern @format @minItems @maxItems`. |
| Output schema | The result type the function writes. |
| Effect | `read`, `write` or `destructive` around the function. A bare function declares nothing. |

`import.meta` tells the SDK which file the app is written in. The SDK reads that file's `defineApp` call with the
app's own TypeScript when the app starts. Nothing is generated or stored for functions, so a schema cannot fall behind
its source. The generated `#holon-sh` is still what an app imports to call other apps, and is not involved here.

### A function

- Takes `(input)`, `(input, ctx)`, `(ctx)` or nothing. A first parameter typed `Context` means no input.
- Returns an object, text or nothing. An object result needs a written type: what a caller is sent is what the
  function says it sends, not what its body happens to return.
- Is sent as JSON, reduced to its declared type. A database row with more columns than the type sends only the
  columns the type names. A `Date` in a result is sent as date-time text.
- Has its arguments validated against the schema before it runs, and its result validated before it is sent.

`Context` is `{ principal, caller, origin, signal, mcp }`: who the call acts for and which app made it, as Holon
admitted them; the address the app was reached at; a signal aborted when the caller leaves; and the MCP SDK's own
context for anything this leaves out. `principal` and `caller` may be null, because who may call is the
installation's decision.

### What a function may declare

```ts
read(fn, { title, authorize, page, content, mcp })
write(fn, { ...the same, idempotent, confirm })
destructive(fn, { ...the same, confirm })   // confirm is required: a question, or false
```

- `authorize(input, ctx)` decides by what only the app knows, such as who owns a record. It runs before `confirm` and
  the function. Only `true` allows. A refused caller is told only that the function is not allowed.
- `confirm(input, ctx)` returns the question to ask. The function runs only for an accept of that question about
  those arguments from that caller.
- A function with either cannot be called from code: its type refuses the call, since calling it would skip both.
- Checks of a function with no input take the context alone.
- `content(output)` is what a model reads beside a structured result. `page` shows the app's page with the result.
  `mcp` carries `icons` and `_meta` as the MCP SDK defines them.

### Errors

`throw new ToolError(message, { data })` is the only text that reaches a caller. Anything else thrown becomes one
fixed sentence with a reference, and the cause goes to the log under that reference.

### Tests

```ts
import { testApp } from "holon-sh/testing";
import app from "./server.ts";

const ada = await testApp(app, { principal: { subject: "ada" } });
assert.deepEqual(await ada.functions.greet({ name: "Ada" }), { result: "Hello, Ada!" });
await assert.rejects(ada.functions.remove({ id: "eve-1" }), /not allowed/);
assert.deepEqual(await ada.functions.remove({ id: "ada-1" }, { confirm: "Remove order ada-1? This cannot be undone." }), { removed: "ada-1" });
```

`testApp` serves the app the way Holon runs it and calls it over HTTP and MCP with the headers Holon sets, so a call
meets the checks a deployed call meets. `functions` is typed from the app's own functions. `{ confirm: "..." }` states
the question the test expects and fails if another is asked, or none. `as(principal)` calls as someone else.
Nothing has to be generated first.

### With the MCP SDK

```ts
defineApp(import.meta, manifest, functions, {
  page,          // the directory the app's page is built into
  setup,         // (server) => void: register anything else with the MCP SDK
  server, handler, extensions,   // passed to McpServer and createMcpHandler
});

addFunctions(import.meta, server, { greet, status });   // on a server you built yourself
```

[examples/ts-hand-built/server.ts](examples/ts-hand-built/server.ts) is a hand-built `McpServer` with two functions
beside a tool registered with `server.registerTool` and zod.

### What it compiles to

Each function is one call of the MCP SDK's own `server.registerTool(name, config, callback)`. `config` holds the
description, `inputSchema` and `outputSchema` as `fromJsonSchema(schema, validator)`, the annotations for the effect,
and `_meta`. The app is `createMcpHandler(() => new McpServer(manifest, options))`. `bind(signatures)` in
`holon-sh/app` is the same thing for signatures already in hand, with no reading.

### What the reader refuses

It refuses rather than guess. Each refusal names the file, line, function and member.

- A function with no doc comment directly above it, or whose comment belongs to something else.
- An object result with no written type, or a result that may be `undefined`.
- `any`, `unknown`, `{}`, tuples, template literal types, classes with methods, getters, symbol and private members,
  types that contain themselves, more than one index signature, `undefined` outside an optional member.
- A tag it does not know, a constraint on the wrong kind of member, a `@format` outside JSON Schema's list.
- A list of functions that is not written in the call itself: spreads, computed names, conditionals, a list kept in a
  constant, a function declared with `let`, a member of an object.
- A member of `Context` in the input, however the parameter is spelt.

### What is deliberately not in code

Sign-in, scopes, which apps may call, egress, config and secrets are set with the CLI (`holon access set`,
`holon egress set`, `holon config set`, `holon secret set`). The interface has no option for any of them. `Context`
reports who was admitted and decides nothing.

## Python

```python
from typing import Annotated, TypedDict

from holon.app import Context, ToolError, define_app, destructive, read
from pydantic import Field

import orders


class Greeting(TypedDict):
    result: str


class Removed(TypedDict):
    removed: str


def greet(name: Annotated[str, Field(description="Who to greet.")]) -> Greeting:
    """Greet someone by name."""
    return {"result": f"Hello, {name}!"}


def owns(id: str, ctx: Context) -> bool:
    return ctx.principal is not None and orders.is_owner(id, ctx.principal)


@destructive(authorize=owns, confirm=lambda id: f"Remove order {id}? This cannot be undone.")
def remove(id: Annotated[str, Field(description="The order's id.")]) -> Removed:
    """Remove an order."""
    if not orders.remove(id):
        raise ToolError(f"There is no order {id}.")
    return {"removed": id}


server = define_app("com.example/orders", version="0.1.0", description="The orders app", functions=[greet, remove])
```

- The description is the docstring, arguments are the parameters, and the result is the return annotation: a
  `TypedDict`, dataclass or pydantic model for an object, `str` for text, `None` for nothing.
- `@read`, `@write` and `@destructive(confirm=...)` are the same declarations, with `title`, `page`, `idempotent`,
  `authorize` and `confirm`.
- Checks take the function's arguments by name, plus `ctx` if they ask for it.
- `define_app` returns an `MCPServer`; `add_functions(server, [...])` registers on one you made.
- Each function is one MCP SDK tool. `authorize` and `confirm` are built from the SDK's own resolver and elicitation
  support.
- `holon.testing.connect(server, principal=...)` is the test client: `client.functions.greet(name="Ada")`,
  `client.as_(...)`, `client.using(elicit=accept)`.

Python has no step that reads types from source: the Python MCP SDK already builds schemas from annotations, and the
layer adds the rules around it.

### Where Python and TypeScript still differ

The second-round Python report has the full table ([reviews/09](reviews/09-round-2-v3.1-python.md), section D). The
differences an author would meet first: checks take arguments by name in Python and `(input, ctx)` in TypeScript; the
Python test client is not typed from the app; Python's error text is prefixed `Error executing tool <name>:` by the
MCP SDK; and Python has no `content`, no `ToolError(data=...)` and no expected-question test option.
