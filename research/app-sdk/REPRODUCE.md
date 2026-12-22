# Reproducing the checks

Needs Node 22.20 or later, Go, Python 3.13 and `uv`. Clone the three repositories side by side and check out the
branch `claude/dreamy-cori-yvq3mn` in each.

## The SDK's own tests

```sh
cd sdk-ts
npm install
npm test                 # type check, then all tests: 86 pass
npm run lint:package
```

The prototype's tests are `tests/app.test.ts` (the runtime) and `tests/signatures.test.ts` (the reader).

## The CLI

```sh
cd cli
(cd tooling/typescript && npm install && node build.mjs && npm test)   # rebuilds pkg/tooling/cli-tooling-ts.zip
go build -o /tmp/holon ./cmd/holon
go test ./pkg/typegen/ ./pkg/installation/ ./pkg/scaffold/ ./pkg/cli/
```

## The TypeScript example

```sh
cd sdk-ts
npm run build
npm pack -w holon-sh                         # writes holon-sh-0.0.1.tgz at the repository root
cd research/app-sdk/examples/ts-orders
npm install                                  # installs that tarball; delete package-lock.json and node_modules after repacking
node --test app.test.ts                      # passes with nothing generated
/tmp/holon types generate .
/tmp/holon check .                           # passes; prints that the bare function greet declares no effect
/tmp/holon types generate --contract .       # prints the contract
```

`examples/ts-hand-built/server.ts` runs the same way in a directory with the same `package.json` and `tsconfig.json`
plus `zod` as a dependency.

## A raw MCP SDK app is untouched

Scaffold a raw app with `holon init --lang ts`. The template has the bug named in STATUS.md: in its `server.ts`, pass
`{ extensions: [page] }` to `McpServer` in place of the `page.serve(server)` call. Then, in the app's directory:

```sh
/tmp/holon types generate --contract . > after.json
```

Build the CLI from `main` and the SDK from `main`, generate the same contract, and compare the two files byte for
byte. Then put a commented-out `import { defineApp } from "holon-sh/app";` at the top of `server.ts` and compare
again.

## The Python layer

```sh
cd sdk-py
uv sync
PATH="$PWD/.venv/bin:$PATH" pytest            # 55 pass; the layer's own are tests/test_app.py
PATH="$PWD/.venv/bin:$PATH" ruff check . && mypy --strict -p holon

cd ../sdk-ts/research/app-sdk/examples/py-orders
uv venv .venv && uv pip install -p .venv -e ../../../../../sdk-py pytest mypy
.venv/bin/python -m pytest test_server.py
/tmp/holon types generate . && /tmp/holon check .
```

## What cannot be reproduced from here

`holon dev` and `holon deploy` need a cluster. Neither was run.
