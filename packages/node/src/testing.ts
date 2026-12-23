import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { App, AppFunctionsOf, HolonFn, Sent } from "./app.js";
import type { Caller, IdentityClaims } from "./context.js";
import { endpointLink, patient } from "./link.js";
import { bindApps, type CallOptions, type RuntimeClient, type ToolCallOptions, type ToolResult } from "./runtime.js";
import { handle, type App as ServedApp } from "./serve.js";

export type { Sent } from "./app.js";

/** Identity claims for a principal in tests. */
export interface TestPrincipal {
  subject: string;
  issuer?: string;
  clientId?: string;
  scopes?: string[];
  claims?: IdentityClaims;
  actor?: Record<string, unknown>;
}

/** Caller and principal options for `testApp`. */
export interface TestOptions {
  /** Who the calls act for. Without one, calls are anonymous. */
  principal?: TestPrincipal;
  /** The calling app and session. */
  caller?: Caller;
}

/** Per-call options for `testApp(...).functions.*`, including expected confirmation prompt text. */
export interface TestCallOptions extends ToolCallOptions {
  /**
   * Expected confirmation question. Accepted only if the server asks this exact question; fails if a different
   * question (or none) is asked.
   */
  confirm?: string;
}

type CallWith<In, Out> = [In] extends [undefined]
  ? (input?: Record<string, never>, options?: TestCallOptions) => Promise<Sent<Out>>
  : undefined extends In
    ? (input?: Exclude<In, undefined>, options?: TestCallOptions) => Promise<Sent<Out>>
    : Record<string, never> extends In
      ? (input?: In, options?: TestCallOptions) => Promise<Sent<Out>>
      : (input: In, options?: TestCallOptions) => Promise<Sent<Out>>;

type Call<F> = F extends HolonFn<any, infer In, infer Out> ? CallWith<In, Out> : never;

/** A live HTTP + MCP test handle for an app. Supports `await using` (`Symbol.asyncDispose`) and `.close()`. */
export interface TestApp<F> {
  readonly functions: { readonly [K in keyof F]: Call<F[K]> };
  readonly callTool: RuntimeClient["callTool"];
  readonly listTools: RuntimeClient["listTools"];
  readonly read: (uri: string, options?: CallOptions) => Promise<unknown>;
  /** Connect as another principal (or anonymous with `null`), preserving `caller` unless explicitly overridden. */
  readonly as: (principal: TestPrincipal | null, options?: { caller?: Caller | null }) => Promise<TestApp<F>>;
  readonly close: () => Promise<void>;
  readonly [Symbol.asyncDispose]: () => Promise<void>;
}

const IDENTITY = { name: "holon-sh/testing", version: "0" };

/**
 * Serves an app over real local HTTP with `holon-sh/serve` (`platform: true`) and returns a typed MCP test client.
 * Supports `await using` (`Symbol.asyncDispose`) and `.as(principal, { caller? })`.
 */
export async function testApp<A extends App<any>>(app: A, options?: TestOptions): Promise<TestApp<AppFunctionsOf<A>>>;
export async function testApp(app: ServedApp["default"] & { frontend?: URL }, options?: TestOptions): Promise<TestApp<Record<string, never>>>;
export async function testApp<F = Record<string, never>>(
  app: ServedApp["default"] & { frontend?: URL },
  options: TestOptions = {},
): Promise<TestApp<F>> {
  const http = createServer({ maxHeaderSize: 65536 }, handle({ default: app, frontend: app.frontend }, { platform: true }));
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const endpoint = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;

  const children = new Set<() => Promise<void>>();
  let serverClosed = false;
  const stopServer = async (): Promise<void> => {
    if (serverClosed) return;
    serverClosed = true;
    await Promise.allSettled([...children].map(close => close()));
    children.clear();
    http.closeAllConnections();
    await new Promise<void>(resolve => http.close(() => resolve()));
  };

  const connect = async (admitted: TestOptions, isRoot: boolean): Promise<TestApp<F>> => {
    const headers = admit(admitted);
    const binding = {
      endpoint,
      fetch: ((input, init) =>
        fetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...headers } })) as typeof fetch,
    };
    const listing = bindApps(IDENTITY, { app: null }, { app: binding }).app;
    const { tools } = await listing.listTools().finally(() => listing.close());
    const client = bindApps(IDENTITY, { app: { tools } }, { app: binding }).app;
    const structured = new Set(tools.filter(t => t.outputSchema).map(t => t.name));

    const calls: Record<string, unknown> = Object.create(null);
    for (const { name } of tools) {
      calls[name] = async (input: Record<string, unknown> = {}, { confirm, ...callOptions }: TestCallOptions = {}) => {
        let asked: string | undefined;
        const elicit: ToolCallOptions["elicit"] =
          confirm === undefined
            ? callOptions.elicit
            : question => {
                asked = (question as { message?: string }).message;
                return asked === confirm ? { action: "accept", content: {} } : { action: "decline" };
              };
        const result = await client.tools[name]!(input, { ...callOptions, elicit }).catch((error: unknown) => {
          if (confirm !== undefined && asked !== confirm) {
            throw new Error(
              `${name} was expected to ask ${JSON.stringify(confirm)}, and ${asked === undefined ? "failed before asking" : `asked ${JSON.stringify(asked)}`}`,
              { cause: error },
            );
          }
          throw error;
        });
        if (confirm !== undefined && asked === undefined) {
          throw new Error(`${name} was expected to ask ${JSON.stringify(confirm)}, and ran without asking`);
        }
        if (structured.has(name)) return result;
        const { content } = result as ToolResult<unknown> & { content: { type: string; text?: string }[] };
        return content.length ? content.map(part => part.text).join("\n") : undefined;
      };
    }

    let closed = false;
    const closeSelf = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      children.delete(closeSelf);
      await client.close();
      if (isRoot) await stopServer();
    };
    if (!isRoot) children.add(closeSelf);

    return Object.freeze({
      functions: Object.freeze(calls) as TestApp<F>["functions"],
      callTool: client.callTool,
      listTools: client.listTools,
      read: async (uri: string, callOptions?: CallOptions) => {
        const link = endpointLink(IDENTITY, "app", () => ({ ...binding, scoped: true }));
        try {
          const [content] = (await link.session(callOptions, s => s.readResource({ uri }, patient(callOptions)))).contents;
          if (!content) throw new Error(`Invalid contents from app ${uri}: empty resource`);
          if (!("text" in content)) return content;
          const mime = content.mimeType?.split(";")[0]?.trim().toLowerCase();
          if (mime === "application/json" || mime?.endsWith("+json")) return JSON.parse(content.text);
          if (mime) return content.text;
          try {
            return JSON.parse(content.text);
          } catch {
            return content.text;
          }
        } finally {
          await link.close();
        }
      },
      as: (principal: TestPrincipal | null, opts?: { caller?: Caller | null }) =>
        connect(
          {
            principal: principal ?? undefined,
            caller: opts && "caller" in opts ? (opts.caller ?? undefined) : admitted.caller,
          },
          false,
        ),
      close: closeSelf,
      [Symbol.asyncDispose]: closeSelf,
    });
  };

  return connect(options, true).catch(async error => {
    await stopServer();
    throw error;
  });
}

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
