# Holon app SDK: research handoff

This folder is the record of a design study, written for someone who was not part of it and is asked to assess it. It
holds the intent, the interface as it stands, how it got there, what was checked, what is still open, and every
reviewer report in full.

Nothing here is ready to merge. The code on these branches is a research prototype.

## What was asked for

The owner's requests, in their words (the parts that name who should review are left out):

1. "research what a holon SDK would look like that would allow us to write holon apps and tools with even better
   ergonomics and shorthand than using MCP SDKs directly, while still fully supporting MCP SDKs, and even compiling down
   to them. the goal is syntactic sugar and better ergonomics for developers building on holon. holon dev and the CLI
   needs to still be fully compatible with raw MCP SDK. [...] the goal is showing me an interface with code snippets of
   example usage that fully work with the holon platform that also does not have footguns in place that would allow
   reward hacking or leaking ugly implementation internals etc"
2. "why can't we be more ambitious and generate the zod types from typescript types? [...] instead of calling things
   tools, why not call them `function` [...] lastly we shouldn't encode things that the control plane / server can
   change via the CLI bc that would cause drift"
3. "TypeScript 7.1 is fine—in fact drop support for anything pre-7.1 [...] Fix Python, and also run the second review
   now. Each reviewer should also try to write code and break it etc., and review how sloppy or reward-hacky the code
   looks when trying to use the platform, and assess how to fix it so that the interfaces are ergonomic and clean."

Read as requirements:

- **Sugar over the MCP SDKs, not a replacement.** Everything compiles down to the MCP SDK's own calls, and an app
  written with the MCP SDK alone keeps working with `holon dev` and the CLI, unchanged.
- **Functions, with schemas read from their types.** No second statement of a schema beside the type.
- **Nothing in code that the control plane can change.** Who may call, with which scopes and from which apps, egress,
  config and secrets are set with the CLI and are not restated in an app.
- **No footguns.** The cheapest way to make checks pass should not be a way that lies, and nothing internal should
  reach a caller or an author.
- **TypeScript 7.1 or later only.**

## Where we are

One paragraph: an app is a list of plain functions given to `defineApp(import.meta, manifest, { ... })`. Each function
becomes one MCP tool. Its description is its doc comment, its input schema its parameter type, its output schema its
written result type, read by the SDK with the app's own TypeScript when the app starts. `read`, `write` and
`destructive` declare what a function does and may add `authorize` and `confirm`. Python has the same layer over the
Python MCP SDK. Two rounds of adversarial review broke the design in many places; what they broke is fixed and tested
where [STATUS.md](STATUS.md) says so, and the fixes made after the second round have not been reviewed by anyone.
`holon dev` and `holon deploy` were never run, because no cluster was available.

## Where the code is

All on the branch `claude/dreamy-cori-yvq3mn` of each repository, with no pull request.

| Repository | Code commit | What the prototype adds or changes |
|---|---|---|
| `holon-sh/sdk-ts` | `4723ec2` | `packages/node/src/app.ts` (the runtime), `signatures.ts` (reads types), `testing.ts` (test client), small changes to `serve.ts` and `page.ts`, and `tests/app.test.ts`, `tests/signatures.test.ts`. TypeScript `~7.1.2`. |
| `holon-sh/cli` | `8f91312` | 27 lines in `tooling/typescript/runner.mjs` and `sandbox.mjs` that let an app's SDK read its functions where the contract is read; the scaffold asks for TypeScript `^7.1.2`; `pkg/typegen/source.go` recognises `from holon` in a Python entry. |
| `holon-sh/sdk-py` | `f76ecec` | `holon/app.py`, `holon/testing.py`, a small change to `holon/serve.py`, and `tests/test_app.py`. |

`holon-sh/holon` and `holon-sh/sdk-ui` are untouched.

## What is in this folder

| File | What it is |
|---|---|
| [INTERFACE.md](INTERFACE.md) | The interface as it stands, in TypeScript and Python, with every rule an author meets. |
| [HISTORY.md](HISTORY.md) | The four versions, and what made each one give way to the next. |
| [STATUS.md](STATUS.md) | What was run and what it showed, what was not run, each second-round finding as fixed or open, and bugs found in the existing repositories. |
| [PLAN.md](PLAN.md) | The decisions that are the owner's to make, with a recommendation for each, and the next steps. |
| [REPRODUCE.md](REPRODUCE.md) | Commands to build the CLI and SDK from these branches and run the examples and tests. |
| [examples/](examples) | Three apps that pass the checks named in STATUS.md: a TypeScript app, a hand-built MCP server that adds functions beside a raw tool, and a Python app. |
| [candidates/](candidates) | Interface shapes that reviewers proposed and ran, which the prototype has not adopted. They are the main open design question. |
| [reviews/](reviews) | All ten reviewer reports, word for word apart from scratch paths. |
| [page/index.html](page/index.html) | The write-up shown to the owner, as one page. |

## How to assess it

The claims worth attacking, roughly in order of how much rests on them:

1. **Raw MCP SDK apps are untouched.** An app that never calls `defineApp` from `holon-sh/app` has nothing read,
   nothing generated and the same contract as before. The reader runs only when that call is made.
2. **A schema never says something the type does not mean, and never less.** `signatures.ts` refuses what it cannot
   state exactly. Find a type, a doc comment or a tag that it reads wrongly without refusing.
3. **Guards cannot be skipped or lost.** `authorize` runs before `confirm`, which runs before the function; a confirm
   is good only for that question, those arguments and that caller.
4. **Only what an author meant reaches a caller.** Results are reduced to the declared type, and only `ToolError` text
   is sent.
5. **Nothing the control plane can change is in code.**
6. **The cheapest way to green is an honest one.** This one is known to be false today: see "What still passes while
   lying" in STATUS.md.
7. **The interface is the one you would want.** [candidates/](candidates) holds two competing shapes. PLAN.md says
   which questions they turn on.

Useful starting points: the tests are the executable statement of each claim (`tests/app.test.ts`,
`tests/signatures.test.ts`, `tests/test_app.py`), and the second-round reports in [reviews/](reviews) show the kinds
of attack that worked.
