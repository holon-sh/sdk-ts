# Candidate interfaces

Shapes that second-round reviewers proposed and ran in patched copies of the prototype. They do not run against the
code on this branch, and nobody has reviewed them. They are here because they are the main open design question:
see decisions 1, 2 and 5 in [../PLAN.md](../PLAN.md).

| Folder or file | What it shows | From |
|---|---|---|
| [ts-grouped/](ts-grouped) | Plain functions, grouped by effect in `defineApp`, with `confirm` keyed by name and no `authorize`. Functions that return a string or number directly. | [reviews/08](../reviews/08-round-2-v3.1-developer-experience.md), section D |
| [py-typed/](py-typed) | `authorize` with the caller first, so a type checker can check it, and a typed test call `ada.call(remove, id=...)`. | [reviews/09](../reviews/09-round-2-v3.1-python.md), section E |
| [source-lint.mjs](source-lint.mjs) | A 40-line check of an app's source for the cheats `holon check` cannot see. It matches names and text, so it is a sketch of what to report, not of how. | [reviews/08](../reviews/08-round-2-v3.1-developer-experience.md), section B |

The single import and `defineApp(import.meta, ...)` in `ts-grouped/server.ts` came from the same proposal and have
since been adopted. The grouping has not.
