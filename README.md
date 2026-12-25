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

await apps.huggingface.tools.hub_repo_search({ query: "llama" });

await apps.huggingface.tools.hub_repo_search({ limit: "3" });
// error TS2322: Type 'string' is not assignable to type 'number'.

await apps.huggingface.tools.hub_repo_details({});
// error TS2741: Property '"repo_ids"' is missing in type '{}' but required in type '{ ... }'.

await apps.huggingface.tools.hub_search({ query: "llama" });
// error TS2339: Property 'hub_search' does not exist on type '{ ... }'.
```

### Tool calls as data

Sometimes another app should run a tool later instead of you running it now, for example a scheduler. `prepare` builds the call without running it, so you can hand it over:

```ts
import { apps } from "#holon-sh";

const digest = apps.reports.tools.send_digest.prepare({ channel: "C1" });
await apps.scheduler.tools.schedule({ cron: "0 17 * * 1", call: digest });
```

Your app's own tools are under `apps` too, so you can hand another app a call to one of them, such as a scheduled job that runs your tool later. To run one of your own tools now, call your own code directly.

## Events

Register event types on your server with [`EventsExtension`](https://modelcontextprotocol.io) from `@modelcontextprotocol/server/ext/events`:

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

A client subscribes and reads events as they arrive:

```ts
const subscription = await apps.rooms.ext.events.subscribe("room.said", { room: "lobby" });
for await (const { data } of subscription) console.log(data.text);
```

If the connection drops, the client reconnects and picks up where it left off.

## Acting on behalf of a user or the app

Environment-bound clients (`apps.<name>`) inherit the caller of the active MCP request automatically while the request is live (the forwarded caller context expires after 5 minutes). For background work outside a request, work that outlives the request, or long-running calls beyond that 5-minute window, narrow the client view explicitly with `actAs(...)` or `asApp()`:

```ts
await apps.agent.actAs(subject).tools.run({ prompt });
await apps.agent.actAs(subject, { actor: "scheduler" }).tools.run({ prompt });
await apps.agent.asApp().tools.health();
```

Pass `actor` only when calling on behalf of another app whose `mayAct` lists this app (for example, a scheduler running a call prepared by another app).

## Run an app without Holon

`holon-sh/serve` runs your app as a plain Node server, so it works anywhere Node does:

```ts
import { serve } from "holon-sh/serve";

await serve(await import("./server.ts"));
```

It serves MCP at `/mcp` and your app's frontend at every other path. It listens on 127.0.0.1:3000 unless you set `PORT` or `HOST`.

## The caller and the origin

A function's `Context` tells it who called and which address the app was reached at. Use the address to build links that work wherever the app runs:

```ts
import { App, type Context } from "holon-sh/app";

const app = new App();
export default app;

/** Link to the page. */
export const share = app.fn.read(({ principal, origin }: Context): string => `${origin}/?by=${principal?.subject ?? "guest"}`);
```

`principal` is the signed-in user, or null when there is none. Outside a function, such as in a resource, `getContext` from `holon-sh/context` reads both from the MCP SDK's `ctx.http`.

## A page in MCP Apps hosts

An MCP Apps host can show your app's page next to a function's result. Give the app the page that [`holon-ui`](https://github.com/holon-sh/sdk-ui#building-the-page) built, and `page: true` to the functions that should open it:

```ts
const app = new App({ page: new URL("./dist/", import.meta.url) });
export default app;

/** List the orders. */
export const list_orders = app.fn.read((): { orders: Order[] } => ({ orders }), { page: true });
```

With `page: { visibility: ["app"] }`, hosts keep the function from their model and leave it to the page. Other clients can still call it.

## Community

Ask questions and share what you're building on the [Holon Discord](https://discord.gg/jXExyBdy).
