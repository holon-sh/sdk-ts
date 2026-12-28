# Holon TypeScript SDK

[![CI](https://github.com/holon-sh/sdk-ts/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/holon-sh/sdk-ts/actions/workflows/ci.yml)
[![Docs](https://img.shields.io/badge/docs-holonlabs.ai-blue)](https://holonlabs.ai/docs/)
[![Reference](https://img.shields.io/badge/reference-TypeDoc-blue)](https://holon-sh.github.io/sdk-ts/)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-5FA04E?logo=node.js&logoColor=white)](https://nodejs.org/en/download)
[![Apache 2.0 License](https://img.shields.io/badge/license-Apache--2.0-green)](https://github.com/holon-sh/sdk-ts/blob/main/LICENSE)

Holon allows functions to be usable by both agents (e.g. Claude, ChatGPT) *and* web apps and other services.

```ts
// server.ts
import { App, ToolError } from "holon-sh";

const app = new App({ name: "com.example/shop", version: "0.1.0", description: "A shop" });
export default app;

const prices = new Map([["tea", 450]]);

/** Look up what an item costs, in cents. */
export const price_of = app.fn.read(({ item }: { item: string }): number => {
  const cents = prices.get(item);
  if (cents === undefined) throw new ToolError(`${item} is not on sale.`);
  return cents;
});

/** Order an item. */
export const order = app.fn(({ item }: { item: string }): void => {
  if (!prices.has(item)) throw new ToolError(`${item} is not on sale.`);
  console.log(`New order: ${item}`);
});
```

That is a whole app. Holon describes each function to its callers from its name, comment and types, and checks what they send against those types.

## Get started

```sh
npx create-holon-app shop
cd shop
npx holon login https://<team>.holon.tools
npx holon dev
```

This makes an app with one function and a web page, and runs it in the cloud. `<team>.holon.tools` is your address in Holon Cloud, which is in early access: [request yours](https://holon.tools/). An app is also a standard [MCP](https://modelcontextprotocol.io) server, so you can run it yourself with `npx holon-serve server.ts`.

In a project you already have, run `npm install holon-sh` and `npm install -D holon-types typescript`. `holon-types` is the `holon` command.

## Call it from anywhere

Holon exposes `https://<team>.holon.tools/mcp`, which any agent can use.

**A web page** calls the same functions through [`holon-ui`](https://github.com/holon-sh/sdk-ui):

```ts
import { connect } from "#holon-ui";

const { app } = await connect();
const cents = await app.price_of({ item: "tea" });
```

**Another app or service** gets a typed client, in TypeScript, Python or Go:

```ts
import { apps } from "#holon-sh";

const cents = await apps.shop.price_of({ item: "tea" });
await apps.shop.order({ item: "tea" });
```

`holon check` [generates clients](https://holonlabs.ai/docs/types/) and checks every call. This works for any MCP server, not only for Holon apps.

## Run it in the cloud

`holon dev` runs your app in the cloud and gives it a URL. `holon deploy` puts it in production.

## What else a function can do

- **[Know who is calling](https://holonlabs.ai/docs/identity-and-authorization/).** Holon signs people in and tells the function which person or app called. Calls to other apps are made for the same person.
- **[Ask before it runs](https://holonlabs.ai/docs/#ask-before-running).** The person confirms, in the agent or in the browser.
- **[Keep callers up to date](https://holonlabs.ai/docs/#live-updates).** Callers can watch a read or subscribe to events instead of asking again and again.
- **[Work in the background](https://holonlabs.ai/docs/#tasks).** Callers can start a long task, leave, and come back for the result.
- **[Take and return files](https://holonlabs.ai/docs/#files).**
- **[Be tested](https://holonlabs.ai/docs/#tests)** as any person or app you name, without a server.
