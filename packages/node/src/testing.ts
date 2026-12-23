import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { App, HolonFn, Sent } from "./app.js";
import type { Caller, Principal } from "./context.js";
import { bindApps, ToolCallError, type EndpointBinding, type RuntimeClient, type ToolCallOptions } from "./runtime.js";
import { handle } from "./serve.js";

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
};

type Input<In> = [In] extends [undefined] ? Record<string, never> : Exclude<In, undefined>;

type Call<F> = F extends HolonFn<infer In, infer Out>
  ? [Extract<Record<string, never> | undefined, In>] extends [never]
    ? (input: Input<In>, options?: TestCallOptions) => Promise<Sent<Out>>
    : (input?: Input<In>, options?: TestCallOptions) => Promise<Sent<Out>>
  : never;

/** One person's client of an app that a test serves. Close it when the test ends. */
export interface TestApp<F> extends Pick<RuntimeClient, "callTool" | "listTools" | "close">, AsyncDisposable {
  /** The app's functions, called over MCP: each returns what the function sent, and throws a `ToolCallError` when it failed. */
  readonly functions: { readonly [K in keyof F]: Call<F[K]> };
}

/** Serves an app over local HTTP as Holon does, and returns a client whose calls `options` attributes. Call it again for a second person. */
export async function testApp<F extends App["functions"]>(app: App<F>, { principal, caller }: TestOptions = {}): Promise<TestApp<F>> {
  const http = createServer({ maxHeaderSize: 65536 }, handle({ default: app }, { platform: true }));
  http.listen(0, "127.0.0.1");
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
  const client = bindApps({ name: "holon-sh/testing", version: "0" }, { app: null }, { app: binding }).app;

  const call = async (name: string, input: Record<string, unknown> = {}, { confirm, ...options }: TestCallOptions = {}) => {
    let asked: string | undefined;
    const result = await client.callTool({ name, arguments: input }, {
      ...options,
      ...(confirm !== undefined && {
        elicit: ({ message }) => {
          asked = message;
          return { action: message === confirm ? "accept" : "decline" };
        },
      }),
    });
    const unexpected = asked !== confirm && `${name} was expected to ask ${JSON.stringify(confirm)}, and ${asked === undefined ? "did not ask" : `asked ${JSON.stringify(asked)}`}`;
    if (result.resultType === "input_required" || result.isError) {
      const failed = new ToolCallError("app", name, result);
      throw unexpected ? new Error(unexpected, { cause: failed }) : failed;
    }
    if (unexpected) throw new Error(unexpected);
    return result.structuredContent ?? (result.content.length ? result.content.map(part => ("text" in part ? part.text : "")).join("\n") : undefined);
  };
  const close = async () => {
    await client.close();
    await new Promise(resolve => http.close(resolve));
  };
  return {
    functions: Object.fromEntries(Object.keys(app.functions).map(name => [name, call.bind(undefined, name)])) as TestApp<F>["functions"],
    callTool: client.callTool,
    listTools: client.listTools,
    close,
    [Symbol.asyncDispose]: close,
  };
}
