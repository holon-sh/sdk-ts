import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Client } from "@modelcontextprotocol/client";
import type { HolonFn, Sent } from "./app.js";
import { downloads } from "./ext/files.js";
import { callerIdentifier, type Caller, type Principal } from "./context.js";
import { endpointLink } from "./link.js";
import { bindApps, ToolCallError, type AppClient, type EndpointBinding, type ToolCallOptions, type Untyped } from "./runtime.js";
import { handle, type App } from "./serve.js";

/** Whose calls a test makes. */
export interface TestOptions {
  /** Who the calls act for. Without one, calls are anonymous. */
  principal?: Pick<Principal, "subject"> & Partial<Principal>;
  /** The app the calls come from, within its session. Without one, no app made them. */
  caller?: Pick<Caller, "app" | "session">;
}

/** How a test calls one function. */
export type TestCallOptions = ToolCallOptions & {
  /** The question the function has to ask. It is accepted, and the call fails if the function asks another question or none. */
  confirm?: string;
  /** The text to type when accepting that question. */
  typed?: string;
};

type Input<In> = [In] extends [undefined] ? Record<string, never> : Exclude<In, undefined>;

type Arguments<In> = [Extract<Record<string, never> | undefined, In>] extends [never]
  ? [input: Input<In>, options?: TestCallOptions]
  : [input?: Input<In>, options?: TestCallOptions];

/** One person's client of an app that a test serves. Close it when the test ends. */
export interface TestApp extends Pick<AppClient<Untyped>, "tools">, Pick<Client, "readResource" | "getPrompt">, AsyncDisposable {
  /** Calls one of the app's functions over MCP: returns what the function sent, and throws a `ToolCallError` when it failed. */
  call<F extends HolonFn>(fn: F, ...args: Arguments<F["~holon.fn"]["input"]>): Promise<Sent<F["~holon.fn"]["output"]>>;
  /** Stops serving the app. */
  close(): Promise<void>;
}

/** Serves an app over local HTTP as Holon does, and returns a client whose calls `options` attributes. Call it again for a second person. */
export async function testApp(app: App["default"], { principal, caller }: TestOptions = {}): Promise<TestApp> {
  if (caller) callerIdentifier(caller.app, caller.session);
  const http = createServer({ maxHeaderSize: 65536 }, handle({ default: app }, { platform: true }));
  http.listen(0, "127.0.0.1").unref();
  await once(http, "listening");

  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const context = principal && {
    iss: principal.issuer ?? "https://issuer.test",
    sub: principal.subject,
    client_id: principal.clientId ?? "test",
    scope: principal.scopes?.join(" ") ?? "",
    claims: principal.claims,
    act: principal.actor,
  };
  const admitted = {
    ...(context && { "x-holon-context": `${part({ alg: "none" })}.${part({ principal: context })}.test` }),
    ...(caller && { "x-holon-caller": `${caller.session}/${caller.app}` }),
  };
  const binding: EndpointBinding = {
    endpoint: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`,
    fetch: (input, init) => fetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...admitted } }),
  };
  const identity = { name: "holon-sh/testing", version: "0" };
  const client = bindApps(identity, { app: null }, { app: binding }).app;
  const link = endpointLink(identity, "app", () => binding);

  let listed: ReturnType<typeof client.tools.list> | undefined;
  const call = async ({ name }: HolonFn, input: Record<string, unknown> = {}, { confirm, typed, ...options }: TestCallOptions = {}) => {
    let asked: string | undefined;
    const result = await client.tools.call({ name, arguments: input }, {
      ...options,
      ...(confirm !== undefined && {
        elicit: ({ message }) => {
          asked = message;
          return message === confirm ? { action: "accept", ...(typed !== undefined && { content: { confirmation: typed } }) } : { action: "decline" };
        },
      }),
    });
    const unexpected = asked !== confirm && `${name} was expected to ask ${JSON.stringify(confirm)}, and ${asked === undefined ? "did not ask" : `asked ${JSON.stringify(asked)}`}`;
    if (result.resultType === "input_required" || result.isError) {
      const failed = new ToolCallError("app", name, result);
      throw unexpected ? new Error(unexpected, { cause: failed }) : failed;
    }
    if (unexpected) throw new Error(unexpected);
    const mark = (await (listed ??= client.tools.list())).find(tool => tool.name === name)?._meta?.["sh.holon/fn"] as { output?: string } | undefined;
    return mark?.output === "value" ? (result.structuredContent as { result?: unknown }).result : result.structuredContent ?? downloads(result)[0];
  };
  const close = async () => {
    http.closeAllConnections();
    await new Promise(resolve => http.close(resolve));
  };
  return {
    call: call as TestApp["call"],
    tools: client.tools,
    readResource: (params, options) => link.connected(options, ({ client }) => client.readResource(params, options)),
    getPrompt: (params, options) => link.connected(options, ({ client }) => client.getPrompt(params, options)),
    close,
    [Symbol.asyncDispose]: close,
  };
}
