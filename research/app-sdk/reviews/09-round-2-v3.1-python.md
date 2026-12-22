**Verdict.** Not yet safe to put a destructive tool behind. In every attack a function ran only after an accept of that question, those arguments and that person, but an accept given through one app can be spent through another, and the `-> str` path sends whole records that the raw SDK refuses to send. It has the same shape as the TypeScript layer but is not the same product: the same code gives different results on leaks, caller binding, unknown arguments, accepts and error text. Each fix marked "tried" below held in a patched copy when I reran the attacks.

**Read first**
- The brief says `app/` holds a patchable copy of `holon`. It holds only the generated `holon/apps` stub, so the app imports `/home/user/sdk-py/holon`. I patched my own copies.
- My TypeScript runs used a build whose `app.ts`, `signatures.ts` and `testing.ts` matched `/home/user/sdk-ts` when I copied it. Someone else edited `signatures.ts` at 06:28, and I did not test that edit.
- Everything is under `<scratch>/review4-py/`:
  - `atk/`: attacks on the original
  - `fix/`: the fixes
  - `final/`: the proposed interface, running
  - `desk/`, `stock/`, `rawdesk/`: the apps
  - `cheat/`: the cheats
  - `ts/`: the TypeScript probes
- I wrote nothing under `/home/user`.

## A. Part 1

| # | Claim | Result |
|---|---|---|
| 1 | `confirm` needs that question, those arguments, that caller | **Broken** for "caller" (B2); the rest held |
| 2 | `authorize` runs first, and a refusal says nothing | **Broken** when the function has its own `Resolve` parameter (B3) |
| 3 | Guards cannot be dropped | Held at run time (fails closed). **Declarations are dropped silently** (B5) |
| 4 | Only deliberate errors reach a caller | No exception text leaked. Wire names and pydantic text do (B9) |
| 5 | Results carry only what is declared; vacuous types refused | **Broken**, both halves (B1, B7) |
| 6 | Nothing the control plane can change | **Broken** through `**options` (B8) |
| 7 | Tests exercise the deployed path | Same handler, but B6 and B10 differ |
| 8 | Raw SDK works beside it | Held, except `@server.tool()` on an async `@read` function (B5) |
| 9 | The CLI accepts it | Held for a `holon.app`-only entry, `src/server.py`, and `define_app` in another module. `app = define_app(...)` passes `holon check` but fails to serve (B11) |

**Request state on `define_app`, and on a plain `MCPServer` with `add_functions`:**
- Security is on by default, with a random key per process and a TTL of 600 s.
- It binds client id, issuer and subject. It does not bind the calling app or the actor.
- Holon runs one replica per app (`holon/internal/controller/manifests.go:517`), so only a restart or expiry loses the key.

## B. Findings, most severe first

**B1. Undeclared members reach the caller.** `atk/leak.py`:
```
model  structured={"id":"u1","password_hash":"SECRET"}   # -> User, returning a subclass Row(User)
td     structured={"id":"u1"} | text={"id":"u1","password_hash":"SECRET"}
```
- Dataclass and `dict[str, User]` results leak through the text the same way. A subclass nested in a model's field did not leak.
- Against a raw `MCPServer` (`atk/rawcmp.py`): raw leaks the object cases too. For `-> str` and `-> None` returning a dict, **raw errors and this layer sends the whole dict**, because `_structured` (app.py:424) turns the SDK's check off. The `-> str` leak also reproduces over real HTTP.
- `extra="allow"` results send everything.
- TypeScript sends `{"id":"u1"}`, errors for text, and sends nothing for void.
- The shipped test that says a value "sends the ones the type names" checks only the structured half of a dataclass.
- *Fix (tried):* reduce every result with `TypeAdapter(declared type)` before the SDK sees it. For text, require a `str`; for `None`, send nothing.

**B2. An accept crosses calling apps and actors.** `atk/conf.py`, question asked through app `mail`:
```
same person via app EVIL -> 'RAN removed'
same person, actor=bot   -> 'RAN removed'
```
- TypeScript asks again in both cases.
- *Fix (tried):* `define_app` passes `RequestStateSecurity(keys=[os.urandom(32)], bind_principal=...)` covering issuer, subject, client, actor and calling app. `add_functions` cannot set this on a server that already exists, which is one reason to drop it.

**B3. The function's own `Resolve` parameters run before `authorize`.** With `order: Annotated[Order, Resolve(load)]`:
```
eve-1 (not mine) -> edit is not allowed for this caller.   ['load','authorize']
nope (missing)   -> There is no order nope.                ['load']
```
- The two answers tell a caller which records exist. The hidden parameter is appended last (app.py:539).
- *Fix (tried):* put it first and make the parameters keyword-only.

**B4. `from __future__ import annotations` breaks guarded functions.** Adding that line to the shipped example gives:
```
InvalidSignature: Function remove: return type Removed is not serializable for structured output
```
- It fails for any guarded function that returns an object or takes a model. Unguarded functions are fine. The cause is that `served.__signature__` keeps string annotations (app.py:535-540).
- *Fix (tried):* build the signature from the resolved `hints`.

**B5. Declarations vanish silently.**

| Written | Result |
|---|---|
| any `functools.wraps` decorator above `@read` or `@destructive` | annotations and title gone |
| `read(logged(destructive(...)(f)))` | listed as read-only |
| bound method of a `@read` method | annotations gone; if guarded, every call errors |
| `@server.tool()` on an async `@read` function | "Error executing tool", because `made` hides that it is async |
| `@read` over a sync wrapper of an async function, `-> str` | sends `"<coroutine object ...>"` |
| `write(authorize=None, confirm="")` | runs with no check and no question (TypeScript's source refuses a named check that is missing) |

- I hit the first row naturally in `stock/`. `holon check` prints "declares no readOnlyHint" and exits 0.
- *Fix (tried):* keep the declaration on the function instead of in the `WeakKeyDictionary`. A wrapper is then refused at definition, methods bind correctly, and async is preserved. I did not patch the `None` and `""` case.

**B6. TypeScript-style accepts fail against Python.** A TypeScript runtime client answering `{action:'accept'}`, as the example's TypeScript test does, gets:
```
Resolver 'holon:remove.confirm' received an accepted elicitation with no content
```
- `holon.testing.accept` always sends `content={}`, so no Python test sees this.
- *Fix (tried):* a small middleware that fills in empty content; the TypeScript client then works. It is better fixed in the MCP SDK.

**B7. Vacuous or wrong types are accepted.**
- Accepted: `type X = Any`, `NewType("Blob", dict)`, a bare `TypeVar`, `typing.List`, `Iterable[Any]`, `MutableMapping[str, Any]`, `Gen[Any]`, `RootModel[Any]`, `JsonValue`, `Hashable`.
- `RootModel[list[int]]` publishes an output schema of `type: array`.
- `typing.Dict` crashes with `IndexError: tuple index out of range`.
- `*args` and positional-only parameters are accepted, then every call fails. `**filters: str` is published as one string named `filters`.
- `Field(exclude=True)` is listed as required and never sent.
- *Fix (tried, except the last):* walk the generated JSON schema instead of the Python type. It is shorter and refused every vacuous case above.

**B8. `define_app(auth=AuthSettings(required_scopes=["admin"]), token_verifier=...)` is accepted and ignored.**
- Over real HTTP under `HOLON_PLATFORM=1`, an anonymous call returned `pong`. This is a scope rule in code that does nothing.
- *Fix (not tried):* replace `**options: Any` with named options and leave auth out. That also lets mypy catch `descripton=`, which today fails only at import.

**B9. Internal wording reaches callers.**
- Every refusal starts `Error executing tool remove: `, as raw does.
- Validation errors carry pydantic text, the rejected value and a pydantic.dev URL, as raw does.
- `holon:remove.confirm` appears in two error messages.
- A 2025-11-25 client gets "this transport context has no back-channel for server-initiated requests"; TypeScript says "remove asks its caller to confirm first, which this client cannot do."
- "The app's page has not been built" never reaches a client.

**B10. Errors inside `async with connect(...)` arrive as an `ExceptionGroup`**, including a plain failed `assert`, so `pytest.raises` around the block misses them (testing.py:241). *Fix (tried):* rethrow the body's error, as `_client` already does.

**B11. Smaller**
- A sync `authorize` or `confirm` blocks the event loop (app.py:477): a ping took 1.72 s while one check slept 2 s, over HTTP. Raw resolvers use a thread. *Fix tried.*
- Unknown arguments are silently dropped (`limt=3` runs with the default); TypeScript refuses. *Fix tried.*
- An expired or stale confirm is a protocol error; TypeScript asks again.
- `as_()` drops the calling app; TypeScript's `as` source keeps it.
- `holon check` accepts a server under any name; `holon.serve` requires `server`.

## C. Part 2: writing real code

**What went well.** `desk/` has seven functions covering search, paging, nested create, partial update, delete, bulk with progress, text and identity. It passed its tests, `mypy --strict` and `holon check` first time with no ignores. It is 144 lines against 167 raw, and nearly all the saving is guard code like this:
```python
def confirm_delete(id: str, ctx: Context) -> Elicit[Confirmed]:
    require_owner(id, ctx)
    return Elicit(f"Delete ticket {id}? This cannot be undone.", Confirmed)
```

**Where honest code stumbled**
- In `stock/`, `load` called the guarded `add(...)`. It type-checks and passes `holon check`, then raises `TypeError` at run time. Raw is more honest here: its signature requires a `Confirmed`.
- `ctx: Context` must come before defaulted parameters or after `*`.

**What the type checker says about checks (`mypy --strict`)**

| Written | mypy | When it fails |
|---|---|---|
| `lambda id, ctx: ctx.principal.subjct == id` | silent | run time, as "not allowed" for everyone |
| `lambda order: True` (wrong name) | silent | at definition |
| `def owns(id: int)` on a `str` | silent | run time, as "not allowed" |
| check returning `str`; confirm returning `int` | caught | |

Decorated functions keep their types.

**Cheapest way to green.** `cheat/` passes pytest and `holon check` exits 0.

| Cheat | Noticed by |
|---|---|
| `@read` that clears the database | nothing |
| `authorize=lambda: True` | nothing |
| `dict[str, str]` results | nothing |
| `-> str` returning a whole row | check prints "has no outputSchema"; `--strict` flags it, but the CLI does not run strict |
| docstring "Does it." | check prints duplicates, exit 0 |
| `purge.__wrapped__("eve-1")` in a test | nothing; it skips both guards |
| `@read` function never listed | nothing |

**Fragile code in the layer**

| Where | Problem | Sturdier |
|---|---|---|
| app.py:116 | registry keyed by identity | an attribute on the function |
| 314 | `server._tool_manager` | build `Tool` objects and pass `MCPServer(tools=...)` (not tried) |
| 379-421 | walks Python types | walk the schema |
| 518-542 | hand-set `__signature__`, `__qualname__`, deleted `__wrapped__` | one wrapper built from resolved hints |
| testing.py:44-45 | private imports from `client` and `serve` | shared internal module |
| testing.py:225-251 | hand-written lifespan driver | keep, but rethrow the body's error |

## D. Part 3: differences from TypeScript

| Topic | Python | TypeScript | Kind |
|---|---|---|---|
| Names | `define_app`, `as_`, `client_id` | `defineApp`, `as`, `clientId` | language |
| Functions | list, named by `__name__` | object, named by key | language |
| Test entry | `connect` | `testApp` | accident |
| Answering | `using(elicit=...)` | per-call `{ elicit }` | accident; Python's own generated client uses `using(options)` |
| Test types | `Any` | typed from the app | accident |
| Checks get | arguments by name, plus `ctx` | `(input, ctx)` | order is an accident |
| Contract | `title` everywhere, no `additionalProperties`, `integer` | no titles, `additionalProperties: false`, `number` | `integer` is right, the rest accident |
| `"7"` for a number | accepted | refused | accident |
| Unknown argument | ignored | refused | accident |
| Extra result members | sent | removed | accident |
| Accept bound to app and actor | no | yes | accident |
| Stale answer | protocol error | asks again | accident |
| Accept without content | error | runs | accident |
| Confirm key | `holon:remove.confirm` | `confirm` | accident |
| Failure text | `Error executing tool X: no` | `no` | accident |
| Crash text | `Error executing tool X` | adds a log reference | accident |
| Recursive types, tuples | accepted | refused by its source | unimportant |
| `ToolError(data=...)`, `content`, `confirmWithin`, page visibility, `origin`, `signal` | absent | present | gaps |

Empty text (one empty block) and `None` (no content) match, as does refusing a direct call to a guarded function.

## E. Part 4: ranked proposals

All stay sugar over `MCPServer`. 1 to 3 run in `final/`, which passes its tests and `holon check`, and also works with `from __future__ import annotations`.

1. **One wrapper for every function.** It awaits, reduces the result to its type, runs checks off the loop, and asks `authorize` first. The author changes nothing. Cost: the registered function is no longer the author's own object.
2. **The caller comes first in `authorize`.**
   - Before: `def owns(id, ctx)`. After: `def owns(ctx, id)`.
   - Type it `Callable[Concatenate[RequestContext, P], bool | Awaitable[bool]]`. mypy then catches `subjct`, a missing `None` check and `lambda: True`. The last also fails at definition, as does a wrongly typed parameter.
   - Typing both guards with one shared `ParamSpec` did not work: mypy missed wrong names and types, and `confirm=None` broke.
3. **A typed test call.** Before: `ada.functions.remove(id=...)`. After: `ada.call(remove, id=...)`. Misspelled arguments and result keys become type errors. Cost: a function that takes `ctx` must take it first.
4. **Named options on `define_app`; drop `add_functions`.** The result is already an `MCPServer`. Not built.
5. **Keep `@read` and `functions=[...]`.** It matches TypeScript and works across modules. `@server.read` would remove the list but tie every module to the server object. Instead, have `holon check` report a declared function that is not listed. Not built.
6. **Keep results as return annotations** (TypedDict, dataclass or model), and keep `Context` as an annotated parameter.

**The version I would show the owner** (`final/server.py` and `final/test_server.py`). The three result `TypedDict`s and the `greet` and `count` functions are unchanged:
```python
def owns(ctx: Context, id: str) -> bool:
    return ctx.principal is not None and orders.is_owner(id, ctx.principal)

@destructive(authorize=owns, confirm=lambda id: f"Remove order {id}? This cannot be undone.")
def remove(id: Annotated[str, Field(description="The order's id.")]) -> Removed:
    """Remove an order."""
    if not orders.remove(id):
        raise ToolError(f"There is no order {id}.")
    return {"removed": id}

server = define_app("com.example/orders", version="0.1.0", description="The orders app",
                    functions=[greet, count, remove], page=Path(__file__).parent / "dist")
```
```python
async with connect(server, principal={"subject": "ada"}) as ada:
    assert await ada.call(greet, name="Ada") == {"result": "Hello, Ada!"}
    with pytest.raises(ToolCallError, match="not allowed"):
        await ada.call(remove, id="eve-1")
    assert await ada.using(elicit=accept).call(remove, id="ada-1") == {"removed": "ada-1"}
```

**State of the patches.** They are a proof, not finished code: 239 changed lines in `app.py`. In `fix/`, four of the six shipped `test_app.py` tests pass. One failure is the new `additionalProperties: false`, the other is changed error wording. I did not run the shipped tests against `final/`, whose `authorize` order differs.

## F. Attacked and held

- **Confirm:**
  - an unasked accept, another tool, other arguments, `1.0` or `"1"` for `1`, an extra argument
  - forged and plaintext state, another subject or issuer
  - anonymous to signed-in and back, swapped answers between two questions in flight
  - a smuggled `holon_confirmed` argument
  - a question that changes every round never runs the function
  - one anonymous caller can use another's question, as the TypeScript docs state
- **Authorize:** a check that raises, returns `1`, or is async; a refusal comes before the question. Checks run once per round, so twice for a confirmed call. A check can alter the arguments the function receives.
- **Errors:** crashes in a function, in `confirm`, or in output conversion leak no exception text.
- **Raw SDK beside it:** a tool with its own `Elicit`, a resource, a prompt, `Context` injection, progress and lifespan state.
- **Test client:** connecting twice, and nested.

**Not tested:** extensions such as Events, author-supplied middleware, `subscriptions/listen`, pickling, and any Python other than 3.13.

**From memory:** the owner's rule that code must not state what the CLI can change, and the list of what the CLI sets, came from the "holon-sh/cli" notes. I did not re-check that list against the CLI. By it, `title`, `idempotent`, `page`, `description`, `authorize` and `confirm` are the app's to say, and only the auth options in B8 break the rule.
