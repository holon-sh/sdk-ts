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

`tools.call` is MCP's `tools/call`: it returns the whole result, with a failed tool as a value instead of a thrown error. `tools`, `tasks`, `resources` and `events` always mean these namespaces, so a tool with one of those names has no function: call it with `tools.call`, and prepare it with `tools.prepare({ name, arguments })`. A client's functions are its tools and its four namespaces are objects, so `Object.entries(client).filter(([, value]) => typeof value === "function")` lists the tools.

## Tasks

A call lasts as long as its caller waits. Mark a function `task: true` when its work should be able to go on without the caller:

```ts
// reports/server.ts
import { App, type Context } from "holon-sh/app";
import { allOrders, upload } from "./orders.ts"; // reports' own code

const app = new App();
export default app;

/** Export a store's orders to a file. */
export const exportOrders = app.fn.write(
  async ({ store }: { store: string }, { signal }: Context): Promise<{ url: string }> => {
    const orders = await allOrders(store, { signal }); // stops when `signal` aborts
    return upload(orders);
  },
  { destructive: false, task: true },
);
```

The function itself has no task code. `task: true` adds `start` for its callers and takes nothing away, so they can still call it and wait. Here another app does both, and a web page can too. The id that `getExport` and `stopExport` take is the one that `startExport` returned:

```ts
// shop/server.ts
import { App } from "holon-sh/app";
import { apps } from "#holon-sh"; // typed clients of the apps that shop requires

const app = new App();
export default app;

/** Export a store's orders and wait for the file. */
export const exportNow = app.fn.write(
  async ({ store }: { store: string }): Promise<{ url: string }> => {
    const { url } = await apps.reports.exportOrders({ store }); // a plain call, held until exportOrders returns
    return { url };
  },
);

/** Start an export, and answer at once with the id to collect it with. */
export const startExport = app.fn.write(
  async ({ store }: { store: string }): Promise<{ exportId: string }> => {
    const run = await apps.reports.exportOrders.start({ store }); // resolves while exportOrders still runs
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
  async ({ exportId }: { exportId: string }): Promise<void> => {
    await apps.reports.exportOrders.task(exportId).cancel(); // aborts the `signal` of exportOrders
  },
);
```

The id works for the same person through the same app, in any process.

`result` and `status` throw what a call of the function throws, such as a `ToolCallError` when it failed. A task that has no answer, and never will have one, throws a `TaskEnded`, and its id can be forgotten. The message says why:

- Somebody cancelled it. `cancelled` is `true` then, and `false` for the others.
- A crash, a deploy or a restart cut it, or it ran for too long. What it did before that is unknown, and nobody runs it again.
- Its result is too large to keep.
- Holon has no such task for you: its result expired, or someone else started it.

A `TaskEnded` is a `ToolError`, which reaches the caller of a function that does not catch it. So `getExport` above needs no code for it: its caller reads, for example, "reports.exportOrders: the task was cancelled". To do something else, catch it:

```ts
// shop/server.ts, continued
import { TaskEnded } from "holon-sh/runtime";

/** The id of an export, or of a new one if that one was cut. */
export const restartExport = app.fn.write(
  async ({ exportId, store }: { exportId: string; store: string }): Promise<{ exportId: string }> => {
    try {
      await apps.reports.exportOrders.task(exportId).status();
      return { exportId };
    } catch (error) {
      if (!(error instanceof TaskEnded) || error.cancelled) throw error;
      return startExport({ store });
    }
  },
);
```

`start` throws a `TaskLimitError` when too many tasks are running, and a `NotATask` when the function is not a task. Nothing ran then.

Holon keeps the tasks, so `start` needs Holon in front of the app. A task runs once and is not a job queue: work that has to survive a deploy belongs in a store or a queue of the app that does it. A task can call other apps as the person who started it for 5 minutes. One that runs for longer calls them with [`actAs(...)` or `asApp()`](#acting-on-behalf-of-a-user-or-the-app).

## Watching a read

Every function declared with `app.fn.read` can be watched, with nothing added to it. This one is in `reports` too:

```ts
// reports/server.ts, continued
import type { Order } from "./orders.ts";

/** List a store's orders. */
export const orders = app.fn.read(
  async ({ store }: { store: string }): Promise<{ orders: Order[] }> => ({ orders: await allOrders(store) }),
);
```

`watch` calls back with the answer, and again each time the answer is different:

```ts
// shop/screen.ts
import { apps } from "#holon-sh";

/** Prints how many orders a store has, now and after each change, until `signal` aborts. */
export async function showOrders(store: string, signal: AbortSignal): Promise<void> {
  await apps.asApp().reports.orders.watch({ store }, ({ orders }) => console.log(`${store}: ${orders.length} orders`), { signal });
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

A watch also reads again after a reconnect and once a minute. It goes on when a read fails, and ends with a `ToolCallError` when the function refuses with a `ToolError`.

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

If the connection drops, the client reconnects and picks up where it left off.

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

Environment-bound clients (`apps.<name>`) inherit the caller of the active MCP request automatically while the request is live (the forwarded caller context expires after 5 minutes, and a call after that throws a `ToolError` that says so). For background work outside a request, work that outlives the request, or long-running calls beyond that 5-minute window, say who the calls are for with `actAs(...)` or `asApp()`, which return the same clients:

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

On SIGTERM it takes no more requests and exits once the calls in flight have been answered, or after 50 seconds.

## The caller and the origin

`getContext` tells a tool who called it and which address the app was reached at. Use the address to build links that work wherever the app runs:

```ts
import { getContext } from "holon-sh/context";

server.registerTool("share", { description: "Links to the page" }, ctx => {
  const { principal, origin } = getContext(ctx.http);
  return { content: [{ type: "text", text: `${origin}/?by=${principal?.subject}` }] };
});
```

`principal` is the signed-in user, or null when there is none.

## A page in MCP Apps hosts

An MCP Apps host can show your app's page next to a tool's result. Build the page as one HTML file, then attach it with `holon-sh/page` to the tools that should open it:

```ts
import { createPage } from "holon-sh/page";

const page = createPage(new URL("./dist/mcp/index.html", import.meta.url));

function createServer() {
  const server = new McpServer({ name: "foo", version: "0.1.0" }, { extensions: [page] });
  server.registerTool("open", { description: "Opens the page", _meta: page.meta }, open);
  return server;
}
```

## Community

Ask questions and share what you're building on the [Holon Discord](https://discord.gg/jXExyBdy).
