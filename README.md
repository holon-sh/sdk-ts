# Holon TypeScript SDK

[![CI](https://github.com/holon-sh/sdk-ts/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/holon-sh/sdk-ts/actions/workflows/ci.yml)
[![Docs](https://img.shields.io/badge/docs-holonlabs.ai-blue)](https://holonlabs.ai/docs/)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-5FA04E?logo=node.js&logoColor=white)](https://nodejs.org/en/download)
[![Apache 2.0 License](https://img.shields.io/badge/license-Apache--2.0-green)](https://github.com/holon-sh/sdk-ts/blob/main/LICENSE)
[![Discord](https://img.shields.io/badge/Discord-join-5865F2?logo=discord&logoColor=white)](https://discord.gg/jXExyBdy)

This repository contains the Node.js SDK and runtime for [`holon`](https://github.com/holon-sh/cli).

## Install

```sh
npm install holon-sh
npm install -D holon-types typescript
```

`holon-types` installs the `holon` command, which type-checks calls to other MCP servers.

## Create an app

```sh
npx create-holon-app foo
```

## Invoking MCP servers

List the MCP servers your app uses under `sh.holon.requires` in a [`server.json`](https://modelcontextprotocol.io/registry/quickstart#step-4-create-server-json) next to your server. This example uses the public [Hugging Face](https://huggingface.co/docs/hub/en/hf-mcp-server) MCP server:

```json
{
  "name": "com.example/foo",
  "version": "0.1.0",
  "description": "Example Foo",
  "_meta": {
    "io.modelcontextprotocol.registry/publisher-provided": {
      "sh.holon": {
        "requires": {
          "huggingface": { "url": "https://huggingface.co/mcp" }
        }
      }
    }
  }
}
```

### Type-checking MCP invocations

```sh
npx holon types check
```

This checks your calls against each server's tools. A misspelled tool name or a wrong argument fails the check:

```ts
import { apps } from "#holon-sh";

await apps.huggingface.hub_repo_search({ query: "llama" });

await apps.huggingface.hub_repo_search({ limit: "3" });
// error TS2322: Type 'string' is not assignable to type 'number'.

await apps.huggingface.hub_repo_details({});
// error TS2741: Property '"repo_ids"' is missing in type '{}' but required in type '{ ... }'.

await apps.huggingface.hub_search({ query: "llama" });
// error TS2339: Property 'hub_search' does not exist on type '{ ... }'.
```

### Tool calls as data

Sometimes another app should run a tool later instead of running it now, for example a scheduler. `prepare` builds the call without running it:

```ts
import { apps } from "#holon-sh";

const digest = apps.reports.send_digest.prepare({ channel: "C1" });
await apps.scheduler.schedule({ cron: "0 17 * * 1", call: digest });
```

Your app's own tools are under `apps` too, so you can hand another app a call to one of them. To run one of your own tools now, call your own code directly.

### MCP's namespaces

A server's tools are functions on its client, and its events are `{ now, subscribe }` properties. The rest of MCP is under `tools`, `tasks`, and `resources`:

```ts
await apps.huggingface.tools.list();
await apps.huggingface.tools.call({ name: "hub_repo_search", arguments: { query: "llama" } });
await apps.video.tasks.start({ name: "render", arguments: { scene: "intro" } });
await apps.chat.resources["chat://messages"].read();
```

`tools.call` is MCP's `tools/call`: it returns the whole result, with a refusal as a value instead of a thrown error. `tools`, `tasks`, and `resources` always mean these namespaces, so a tool with one of those names has no top-level function: call it with `tools.call`, and prepare it with `tools.prepare({ name, arguments })`.

## Functions, files, and caller identity

Import server declarations from `"holon-sh"`. Every function declares `.read` or `.write`, reads caller identity with `context()`, and uses platform `File` with `Accept` and `MaxSize`:

```ts
// reports/server.ts
import { App, ToolError, context, type Accept, type MaxSize } from "holon-sh";

const app = new App();
export default app;

/** List the caller's orders in a store. */
export const orders = app.fn.read(
  async ({ store }: { store: string }): Promise<Order[]> => ordersOf(store, context().owner),
);

/** Attach a receipt to one of the caller's orders. */
export const attachReceipt = app.fn.write(
  async ({ id, receipt }: { id: number; receipt: File & Accept<"image/*" | ".pdf"> & MaxSize<5_000_000> }): Promise<void> => {
    const bytes = await receipt.bytes();
    await saveReceipt(id, bytes, context().owner);
  },
  { destructive: false },
);

/** Cancel one of the caller's orders. */
export const cancelOrder = app.fn.write(
  async ({ id }: { id: number }): Promise<void> => {
    await deleteOrder(id, context().owner);
  },
  { confirm: ({ id }) => `Cancel order ${id}?` },
);
```

`context().owner` returns a stable owner key for the signed-in user or calling app, and throws `ToolError("Sign in first.")` for anonymous callers. A function's caller reads the message of a `ToolError` that the function throws, and of a `ToolCallError` that an app it called threw and the function did not catch. Any other error goes to the app's logs, and the caller gets a reference to it. Outside an `App` function, such as in a resource or prompt, `getContext` reads `principal`, `caller`, and `origin` from the MCP SDK's `ctx.http`.

## Tasks

For work that should go on without the caller waiting, declare an app-owned task with `app.task.read` or `app.task.write`:

```ts
// reports/server.ts, continued
import { randomUUID } from "node:crypto";
import { context, type TaskState } from "holon-sh";

/** Export the caller's orders in a store as CSV. */
export const exportOrders = app.task.write({
  destructive: false,
  start: async ({ store }: { store: string }): Promise<string> => {
    const id = randomUUID();
    await insertExport(id, store, context().owner);
    return id;
  },
  status: async (id): Promise<TaskState<{ csv: string }> | null> => findExport(id, context().owner),
  cancel: async (id) => stopExport(id),
});
```

Callers can await the completed result directly, or start the task and inspect or cancel it by ID:

```ts
// shop/client.ts
import { apps } from "#holon-sh";

const { exportOrders } = apps.actAs(customer).reports;
const { csv } = await exportOrders({ store });

const { id } = await exportOrders.start({ store });
const state = await exportOrders.task(id).status();
if (state.status === "working") await exportOrders.task(id).cancel();
```

`status()` returns `TaskState<Out>` including `"failed"` and `"cancelled"`. Plain calls and `result()` throw `ToolCallError` if the task failed or was cancelled. Clients that do not support MCP tasks hold for up to 45 seconds (releasing early on `SIGTERM`) and receive `"Still running. It goes on; do not start it again."` if the task outlives the hold window.

## Watching a read

Every function declared with `app.fn.read` can be watched with `watch`:

```ts
for await (const current of apps.asApp().reports.orders.watch({ store }, { signal })) {
  console.log(`${store}: ${current.length} orders`);
}
```

When a write finishes, the app notifies watchers to read again. Call `app.changed()` after a change that no write function made.

## Events

Declare an event source with `app.event({ now, poll })`. Events appear only in `events/list` and `events/poll`, never in `tools/list`:

```ts
// reports/server.ts, continued
/** An order was placed in a store. */
export const orderPlaced = app.event({
  now: async ({ store }: { store: string }): Promise<number | null> => newestOrderId(store),
  poll: async ({ store }, since): Promise<Order[]> => ordersAfter(store, since),
});
```

Clients fetch a starting cursor with `now()`, persist it, and iterate `subscribe()` while saving `cursor` after handling each event:

```ts
// shop/client.ts
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { apps } from "#holon-sh";

export async function reserveStock(store: string, signal: AbortSignal): Promise<void> {
  const { orderPlaced } = apps.asApp().reports;
  const file = `${store}.cursor`;
  if (!existsSync(file)) writeFileSync(file, await orderPlaced.now({ store }));
  for await (const { data, cursor } of orderPlaced.subscribe({ store }, { since: readFileSync(file, "utf8"), signal })) {
    console.log(`Reserve ${data.item}`);
    writeFileSync(file, cursor);
  }
}
```

## Acting on behalf of a user or the app

Environment-bound clients (`apps.<name>`) inherit the caller of the active MCP request automatically while the request is live. For background work outside a request, work that outlives the request, or long-running calls, choose the caller with `actAs(...)` or `asApp()`:

```ts
await apps.actAs(subject).agent.run({ prompt });
await apps.actAs(subject, { actor: "scheduler" }).agent.run({ prompt });
await apps.asApp().agent.health();
```

## Run an app without Holon

`holon-sh/serve` runs your app as a plain Node server:

```ts
import { serve } from "holon-sh/serve";

await serve(await import("./server.ts"));
```

It serves MCP at `/mcp` and your app's frontend at every other path, listening on `127.0.0.1:3000` unless `PORT` or `HOST` is set. On `SIGTERM` it stops accepting new requests, releases non-task holds immediately, and exits once calls in flight finish or after 50 seconds.

## A page in MCP Apps hosts

Pass a `page` directory, HTML file URL, or `createPage(...)` to `new App(...)`, and `page: true` (or `page: { visibility: ["app"] }`) to functions that open it:

```ts
import { App, context } from "holon-sh";

const app = new App({ page: new URL("./dist/", import.meta.url) });
export default app;

/** Link to the page. */
export const share = app.fn.read((): string => `${context().origin}/`, { page: true });
```

## Community

Ask questions and share what you're building on the [Holon Discord](https://discord.gg/jXExyBdy).
