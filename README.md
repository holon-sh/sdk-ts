# Holon TypeScript SDK

[![CI](https://github.com/holon-sh/sdk-ts/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/holon-sh/sdk-ts/actions/workflows/ci.yml)
[![Docs](https://img.shields.io/badge/docs-holonlabs.ai-blue)](https://holonlabs.ai/docs/)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-5FA04E?logo=node.js&logoColor=white)](https://nodejs.org/en/download)
[![Apache 2.0 License](https://img.shields.io/badge/license-Apache--2.0-green)](https://github.com/holon-sh/sdk-ts/blob/main/LICENSE)
[![Discord](https://img.shields.io/badge/Discord-join-5865F2?logo=discord&logoColor=white)](https://discord.gg/jXExyBdy)

This repository contains the Node.js runtime for [`holon`](https://github.com/holon-sh/cli).

## Install

```sh
npm install holon-sh
npm install -D holon-types typescript
```

`holon-types` installs the `holon` command, which type-checks your calls to other MCP servers.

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

Sometimes another app should run a tool later instead of you running it now, for example a scheduler. `prepare` builds the call without running it, so you can hand it over:

```ts
import { apps } from "#holon-sh";

const digest = apps.reports.send_digest.prepare({ channel: "C1" });
await apps.scheduler.schedule({ cron: "0 17 * * 1", call: digest });
```

Your app's own tools are under `apps` too, so you can hand another app a call to one of them, such as a scheduled job that runs your tool later. To run one of your own tools now, call your own code directly.

### MCP's namespaces

A server's tools are functions on its client. The rest of MCP is under its own names:

```ts
await apps.huggingface.tools.list();
await apps.huggingface.tools.call({ name: "hub_repo_search", arguments: { query: "llama" } });
await apps.video.tasks.start({ name: "render", arguments: { scene: "intro" } });
await apps.chat.resources["chat://messages"].read();
```

`tools.call` is MCP's `tools/call`: it returns the whole result, with a refusal as a value instead of a thrown error. `tools`, `tasks`, `resources` and `events` always mean these namespaces, so a tool with one of those names has no function: call it with `tools.call`, and prepare it with `tools.prepare({ name, arguments })`. A client's functions are its tools and its four namespaces are objects, so `Object.entries(client).filter(([, value]) => typeof value === "function")` lists the tools.

## Tasks

A call lasts as long as its caller waits. For work that should go on without the caller, write a function that starts the work and returns an id for it, and put `task` around it to say how to look it up:

```ts
// reports/server.ts
import { App } from "holon-sh/app";
import type { Context } from "holon-sh/context";
import { task, type TaskState } from "holon-sh/tasks";
import { addExport, findExport, stopExport } from "./exports.ts"; // reports' own table of exports, and the worker that does them

const app = new App();
export default app;

/** Export a store's orders to a file. */
export const exportOrders = task(
  app.fn.write(
    async ({ store }: { store: string }, { principal }: Context): Promise<string> =>
      addExport(store, principal?.subject), // adds a row for the worker, and returns its random id
    { destructive: false },
  ),
  {
    get: async (id, { principal }): Promise<TaskState<{ url: string }> | null> => {
      const row = await findExport(id, principal?.subject);
      if (!row) return null; // this caller has no such export
      if (row.error) return { status: "failed", message: row.error };
      return row.url ? { status: "completed", value: { url: row.url } } : { status: "working", message: `${row.done} orders` };
    },
    cancel: (id, { principal }) => stopExport(id, principal?.subject), // optional
  },
);
```

The task is the app's own: neither Holon nor this package keeps, retries or ends it. So the app decides who may ask about it, what a deploy does to the work, and when to forget it. MCP requires an id that nobody can guess, such as one of `crypto.randomUUID()`. The request is over while the work goes on, so the work calls other apps with [`actAs(...)` or `asApp()`](#acting-on-behalf-of-a-user-or-the-app), and `app.changed()` tells [watchers](#watching-a-read) that it has ended.

Callers see a function that returns `{ url }`. They can wait for it, or `start` it and come back with the task's id. Here another app does both, and a web page can too:

```ts
// shop/server.ts
import { App } from "holon-sh/app";
import { apps } from "#holon-sh"; // typed clients of the apps that shop requires

const app = new App();
export default app;

/** Export a store's orders and wait for the file. */
export const exportNow = app.fn.write(
  async ({ store }: { store: string }): Promise<{ url: string }> =>
    apps.reports.exportOrders({ store }), // starts it, and asks `get` until it has ended
);

/** Start an export, and answer at once with the id to collect it with. */
export const startExport = app.fn.write(
  async ({ store }: { store: string }): Promise<{ exportId: string }> => {
    const run = await apps.reports.exportOrders.start({ store });
    return { exportId: run.id };
  },
);

/** The file of an export, or null while it still runs. */
export const getExport = app.fn.read(
  async ({ exportId }: { exportId: string }): Promise<{ url: string | null }> => {
    const run = apps.reports.exportOrders.task(exportId); // the id that startExport returned
    const state = await run.status(); // asks once. `await run.result()` waits for the end instead
    return { url: state.done ? state.value.url : null };
  },
);

/** Stop an export. */
export const stopExport = app.fn.write(
  async ({ exportId }: { exportId: string }): Promise<void> => apps.reports.exportOrders.task(exportId).cancel(),
);
```

A call, `result` and `status` throw a `ToolCallError` for a task that failed, as for a function that refused, and a `TaskCancelled` of `holon-sh/tasks` for one that was cancelled. An MCP client that does not support tasks cannot call such a function.

## Watching a read

Every function declared with `app.fn.read` can be watched, with nothing added to it, unless it starts a task. This one is in `reports` too:

```ts
// reports/server.ts, continued
import type { Order } from "./orders.ts";

/** List a store's orders. */
export const orders = app.fn.read(
  async ({ store }: { store: string }): Promise<{ orders: Order[] }> => ({ orders: await allOrders(store) }),
);
```

`watch` gives its answers to loop over, the first at once and another each time the answer is different:

```ts
// shop/screen.ts
import { apps } from "#holon-sh";

/** Prints how many orders a store has, now and after each change, until `signal` aborts. */
export async function showOrders(store: string, signal: AbortSignal): Promise<void> {
  for await (const { orders } of apps.asApp().reports.orders.watch({ store }, { signal })) console.log(`${store}: ${orders.length} orders`);
}
```

When a function declared with `app.fn.write` ends, the app tells its watchers to read again. Say so yourself after a change that no such function made:

```ts
// reports/payments.ts, which the payment provider's webhook calls
import app from "./server.ts";
import { markPaid } from "./orders.ts"; // reports' own code

export async function orderPaid(orderId: string): Promise<void> {
  await markPaid(orderId);
  app.changed(); // whoever watches a read of reports calls it again
}
```

A watch also reads again after a reconnect and once a minute. It waits while `reports` is away or a read fails, and throws a `ToolCallError` when the function refuses with a `ToolError`. Leaving the loop ends it. In `server.ts`, call `showOrders` without `await`, because the app serves nothing until that file has loaded.

## Events

A read is an event source when it takes the place to go on from, as `since?: Cursor`, and says with `now` where a new subscriber starts. Each new row is an event:

```ts
// reports/server.ts, continued
import type { Cursor } from "holon-sh/app";
import { newestOrderId, ordersAfter } from "./orders.ts";

/** Orders placed in a store, oldest first. */
export const orderPlaced = app.fn.read(
  async ({ store, since }: { store: string; since?: Cursor }): Promise<{ orders: Order[] }> => ({
    orders: await ordersAfter(store, since), // the orders with an id above `since`, which Holon fills in
  }),
  { now: ({ store }) => newestOrderId(store) }, // where a new subscriber starts, or null without any order
);
```

Return the rows after `since`, oldest first, in one list. Each row has an `id`, which is text or a whole number and rises in the order that rows become visible. Holon calls the function again after each write of the app and hands every new row to the subscribers.

A client subscribes and reads events as they arrive. Nobody keeps its place for it, so it saves its own cursor and goes on from there after a restart:

```ts
// shop/reserve.ts, which shop runs in the background from when it starts
import { apps } from "#holon-sh";
import { loadCursor, reserveStock, saveCursor } from "./db.ts"; // shop's own database

export async function reserveNewOrders(): Promise<void> {
  const cursor = await loadCursor("orderPlaced"); // null the first time, which starts at the next order
  const placed = await apps.asApp().reports.events.subscribe("orderPlaced", { store: "sf" }, { cursor });
  await saveCursor("orderPlaced", placed.cursor);
  for await (const { data: order } of placed) {
    await reserveStock(order); // safe to repeat: an order comes again if shop stops before the next line
    await saveCursor("orderPlaced", placed.cursor); // now the place right after this order
  }
}
```

`subscribe` waits while `reports` is away. If the connection drops, the client reconnects and picks up where it left off.

A server that is not an `App` can register event types with [`EventsExtension`](https://modelcontextprotocol.io) from `@modelcontextprotocol/server/ext/events`:

```ts
import { EventsExtension } from "@modelcontextprotocol/server/ext/events";

const events = new EventsExtension();
const said = events.registerEvent("room.said", {
  emitOnly: true,
  description: "Someone said something in a room",
  inputSchema: z.object({ room: z.string() }),
  payloadSchema: z.object({ text: z.string() }),
  match: (_ctx, event, args) => event._meta?.room === args.room,
});

const server = new McpServer({ name: "rooms", version: "1.0.0" }, { extensions: [events] });

await said.emit({ data: { text: "hello" }, _meta: { room: "lobby" } });
```

## Acting on behalf of a user or the app

Environment-bound clients (`apps.<name>`) inherit the caller of the active MCP request automatically while the request is live (the forwarded caller context expires after 5 minutes). For background work outside a request, work that outlives the request, or long-running calls beyond that 5-minute window, say who the calls are for with `actAs(...)` or `asApp()`, which return the same clients:

```ts
await apps.actAs(subject).agent.run({ prompt });
await apps.actAs(subject, { actor: "scheduler" }).agent.run({ prompt });
await apps.asApp().agent.health();
```

Pass `actor` only when calling on behalf of another app whose `mayAct` lists this app (for example, a scheduler running a call prepared by another app).

## Run an app without Holon

`holon-sh/serve` runs your app as a plain Node server, so it works anywhere Node does:

```ts
import { serve } from "holon-sh/serve";

await serve(await import("./server.ts"));
```

It serves MCP at `/mcp` and your app's frontend at every other path. It listens on 127.0.0.1:3000 unless you set `PORT` or `HOST`.

On SIGTERM it takes no more requests and exits once the calls in flight have been answered, or cuts them after 50 seconds, with 3 more to clean up.

## The caller and the origin

A function's `Context` tells it who called and which address the app was reached at. Use the address to build links that work wherever the app runs:

```ts
import { App } from "holon-sh/app";
import type { Context } from "holon-sh/context";

const app = new App();
export default app;

/** Link to the page. */
export const share = app.fn.read(({ principal, origin }: Context): string => `${origin}/?by=${principal?.subject ?? "guest"}`);
```

`principal` is the signed-in user, or null when there is none. Outside a function, such as in a resource, `getContext` from the same module reads both from the MCP SDK's `ctx.http`.

## A page in MCP Apps hosts

An MCP Apps host can show your app's page next to a function's result. Give the app the page that [`holon-ui`](https://github.com/holon-sh/sdk-ui#building-the-page) built, and `page: true` to the functions that should open it:

```ts
const app = new App({ page: new URL("./dist/", import.meta.url) });
export default app;

/** Link to the page. */
export const share = app.fn.read(({ origin }: Context): string => `${origin}/`, { page: true });
```

With `page: { visibility: ["app"] }`, hosts keep the function from their model and leave it to the page. Other clients can still call it.

## Community

Ask questions and share what you're building on the [Holon Discord](https://discord.gg/jXExyBdy).
