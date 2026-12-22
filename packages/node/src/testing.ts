import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { DefinedApp } from "./app.js";
import type { Caller, IdentityClaims } from "./context.js";
import { bindApps, type CallOptions, type RuntimeClient, type ToolCallOptions, type ToolResult } from "./runtime.js";
import { handle, type App } from "./serve.js";

/** Who a test calls an app as, in the claims Holon admits a caller by. */
export interface TestPrincipal { subject: string; issuer?: string; clientId?: string; scopes?: string[]; claims?: IdentityClaims; actor?: Record<string, unknown> }
export interface TestOptions {
  /** Who the calls act for. Without one, the calls are anonymous. */
  principal?: TestPrincipal;
  /** The app the calls come from, in its session. */
  caller?: Caller;
}

type Call<F> = F extends (...args: infer P) => infer R
  ? P extends [] ? (input?: Record<string, never>, options?: ToolCallOptions) => Promise<Awaited<R>> : (input: P[0], options?: ToolCallOptions) => Promise<Awaited<R>>
  : never;

/** An app under test, called as a client calls it. */
export interface TestApp<T> {
  /** The app's functions, typed as they are written. Each resolves to the function's result, and rejects with ToolCallError when it failed or asked a question the call did not answer. */
  readonly functions: { readonly [K in keyof T]: Call<T[K]> };
  /** The complete MCP result of a call, error results included. */
  readonly callTool: RuntimeClient["callTool"];
  /** Reads a JSON resource by its URI. */
  readonly read: (uri: string, options?: CallOptions) => Promise<unknown>;
  /** The same app, called as someone else, or as nobody. */
  readonly as: (principal: TestPrincipal | null) => Promise<TestApp<T>>;
  readonly close: () => Promise<void>;
}

/**
 * Serves an app the way Holon runs it, with `holon-sh/serve`, and calls it the way its clients do: over HTTP and MCP,
 * with the caller in the headers Holon sets. So a call meets the checks a deployed call meets, in the app and in the
 * MCP SDK. Holon's own access rules and network limits are not here.
 *
 * ```ts
 * const app = await testApp((await import("./server.ts")).default, { principal: { subject: "ada" } });
 * assert.deepEqual(await app.functions.greet({ name: "Ada" }), { result: "Hello, Ada!" });
 * ```
 */
export async function testApp<T = Record<string, never>>(app: DefinedApp<T> | App["default"], options: TestOptions = {}): Promise<TestApp<T>> {
  const http = createServer({ maxHeaderSize: 65536 }, handle({ default: app, frontend: (app as DefinedApp<T>).frontend }, { platform: true }));
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const endpoint = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  const stop = async () => {
    http.closeAllConnections();
    await new Promise(resolve => http.close(resolve));
  };
  const identity = { name: "holon-sh/testing", version: "0" };
  const calling = (admitted: TestOptions) => {
    const headers = admit(admitted);
    return { endpoint, fetch: ((input, init) => fetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...headers } })) as typeof fetch };
  };
  const connect = async (admitted: TestOptions, close: () => Promise<void>): Promise<TestApp<T>> => {
    const binding = calling(admitted);
    const listing = bindApps(identity, { app: null }, { app: binding }).app;
    const { tools } = await listing.listTools().finally(() => listing.close());
    const client: RuntimeClient = bindApps(identity, { app: { tools } }, { app: binding }).app;
    const structured = new Set(tools.filter(tool => tool.outputSchema).map(tool => tool.name));
    const calls: Record<string, unknown> = Object.create(null);
    for (const { name } of tools) {
      calls[name] = async (input: Record<string, unknown> = {}, callOptions?: ToolCallOptions) => {
        const result = await client.tools[name]!(input, callOptions);
        if (structured.has(name)) return result;
        const { content } = result as ToolResult<unknown> & { content: { type: string; text?: string }[] };
        return content.length ? content.map(part => part.text).join("\n") : undefined;
      };
    }
    const tested: TestApp<T> = {
      functions: Object.freeze(calls) as TestApp<T>["functions"],
      callTool: client.callTool,
      read: async (uri: string, callOptions?: CallOptions) => {
        const reader = bindApps(identity, { app: { tools, resources: [{ name: uri }] } }, { app: binding }).app;
        return reader.resources[uri]!.read(callOptions).finally(() => reader.close());
      },
      as: principal => connect({ ...admitted, principal: principal ?? undefined }, () => Promise.resolve()),
      close: async () => {
        await client.close();
        await close();
      },
    };
    return Object.freeze(tested);
  };
  return connect(options, stop).catch(async error => {
    await stop();
    throw error;
  });
}

// The headers Holon sets on a request it admitted: the caller's context, in a signed token's form, and the calling app.
function admit({ principal, caller }: TestOptions): Record<string, string> {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const context = principal && {
    principal: {
      iss: principal.issuer ?? "https://issuer.test",
      sub: principal.subject,
      client_id: principal.clientId ?? "test",
      scope: (principal.scopes ?? []).join(" "),
      claims: principal.claims ?? {},
      ...(principal.actor && { act: principal.actor }),
    },
  };
  return {
    ...(context && { "x-holon-context": `${part({ alg: "none" })}.${part(context)}.test` }),
    ...(caller && { "x-holon-caller": `${caller.session}/${caller.app}` }),
  };
}
