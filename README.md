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

[Events](https://github.com/modelcontextprotocol/experimental-ext-triggers-events/blob/main/docs/design-sketch-proposal.md) let a server tell its clients when something happens, such as a new message in a chat room.

```ts
import { createEvents } from "holon-sh/ext/events";

const events = createEvents();
const said = events.event("room.said", {
  description: "Someone said something in a room",
  inputSchema: z.object({ room: z.string() }),
  payloadSchema: z.object({ text: z.string() }),
  match: ({ room }, args) => room === args.room,
  transform: ({ text }) => ({ text }),
});

const server = new McpServer({ name: "rooms", version: "1.0.0" }, { extensions: [events] });

said.emit({ room: "lobby", text: "hello" });
```

A client subscribes and reads events as they arrive:

```ts
const subscription = await apps.rooms.ext.events.subscribe("room.said", { room: "lobby" });
for await (const { data } of subscription) console.log(data.text);
```

If the connection drops, the client reconnects and picks up where it left off.

An event type can also decide who may subscribe, and run setup code when a subscription starts. The function that `onSubscribe` returns runs when the subscription ends:

```ts
const said = events.event("room.said", {
  // ...
  authorize: ({ room }, context) => mayRead(getContext(context.http).principal, room),
  onSubscribe: ({ subscriptionId, arguments: { room } }) => {
    const listener = upstream.join(room, text => said.emit({ room, text }, { subscriptionId }));
    return () => listener.leave();
  },
});

said.terminate(subscriptionId);  // ends one subscription; said.terminate() ends them all
said.remove();                   // stops offering the event type
```

## Acting on behalf of a user or the app

Environment-bound clients (`apps.<name>`) inherit the caller of the active MCP request automatically. To call another app on behalf of a specific user (RFC 8693) or as the application itself—including from background work after a request ends—narrow the client view:

```ts
await apps.agent.actAs(subject, { actor: "scheduler" }).tools.run({ prompt });
await apps.agent.asApp().tools.health({});
```

## Run an app without Holon

`holon-sh/serve` runs your app as a plain Node server, so it works anywhere Node does:

```ts
import { serve } from "holon-sh/serve";

await serve(await import("./server.ts"));
```

It serves MCP at `/mcp` and your app's frontend at every other path. It listens on 127.0.0.1:3000 unless you set `PORT` or `HOST`.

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
