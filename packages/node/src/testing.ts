/**
 * Calls an app's functions in a test the way Holon does: over MCP, with the types, checks, questions and errors that a
 * caller meets, as whichever person or app the test names.
 *
 * ```ts
 * import assert from "node:assert/strict";
 * import { test } from "node:test";
 * import { testApp } from "holon-sh/testing";
 * import app, { price_of, remove } from "./server.ts";
 *
 * test("the shop sells tea until it is removed", async (t) => {
 *   const ada = await testApp(app, { principal: { subject: "ada" } });
 *   t.after(() => ada.close());
 *
 *   assert.deepEqual(await ada.call(price_of, { item: "tea" }), { cents: 450 });
 *
 *   await ada.call(remove, { item: "tea" }, { confirm: "Stop selling tea?", typed: "tea" });
 *   await assert.rejects(ada.call(price_of, { item: "tea" }), /tea is not on sale/);
 * });
 * ```
 *
 * @module holon-sh/testing
 */
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { HolonFn, Sent, Signature, TaskFn } from "./index.js";
import { callerIdentifier, type Caller, type Principal } from "./context.js";
import { downloads } from "./ext/files.shared.js";
import { taskHandle } from "./ext/tasks.client.js";
import { CallError, type CompleteResult } from "./protocol.js";
import { bindApps, type AppClient, type ToolCallOptions, type Untyped } from "./runtime.js";
import { handle, type App } from "./serve.js";

export { CallError };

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

type Input<In> = [In] extends [undefined] ? Record<string, never> : Sent<Exclude<In, undefined>>;

type Arguments<In> = [Extract<Record<string, never> | undefined, In>] extends [never]
  ? [input: Input<In>, options?: TestCallOptions]
  : [input?: Input<In>, options?: TestCallOptions];

type Output<F extends HolonFn> = F extends TaskFn<any, any> ? any : Sent<F["~holon.fn"]["output"]>;

/** One person's client of an app that a test serves. Close it when the test ends. */
export interface TestApp extends Pick<AppClient<Untyped>, "tools" | "tasks">, AsyncDisposable {
  /** The app's MCP endpoint, for any MCP client. An app that requires this one as `reports` calls it there once the test sets `process.env.REPORTS_MCP_URL`. */
  readonly url: string;
  /**
   * Calls one of the app's functions over MCP, or runs one of its tasks to its end. Returns what the caller gets, and
   * throws a {@link CallError} when the function refuses.
   */
  call<F extends HolonFn>(fn: F, ...args: Arguments<F["~holon.fn"]["input"]>): Promise<Output<F>>;
  /** Stops serving the app. */
  close(): Promise<void>;
}

const mintToken = (principal: NonNullable<TestOptions["principal"]>): string => {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = {
    sub_id: { format: "iss_sub", iss: principal.issuer ?? "https://issuer.test", sub: principal.subject },
    client_id: principal.clientId ?? "test",
    scope: principal.scopes?.join(" ") ?? "",
    act: principal.actor,
    tctx: { claims: principal.claims },
  };
  return `${part({ alg: "none" })}.${part(body)}.test`;
};

/**
 * Serves an app over local HTTP as Holon does, and returns a client that calls it as the person and app in `options`.
 * Call it again for a second person.
 */
export async function testApp(app: App["default"], { principal, caller }: TestOptions = {}): Promise<TestApp> {
  if (caller) callerIdentifier(caller.app, caller.session);
  const token = principal && [mintToken(principal)];
  const from = caller && [`${caller.session}/${caller.app}`];
  const http = createServer({ maxHeaderSize: 65536 }, ({ headersDistinct: headers }) => {
    const subject = headers["x-holon-subject"]?.[0]?.trim();
    const actor = headers["x-holon-actor"]?.[0]?.trim();
    if (subject) headers["txn-token"] = [mintToken({ subject, issuer: principal?.issuer, clientId: principal?.clientId, ...(actor && { actor: { sub: actor } }) })];
    else if (token && !headers["x-holon-caller"]) headers["txn-token"] ??= token;
    if (from) headers["x-holon-caller"] ??= from;
  });
  http.on("request", handle({ default: app }, { platform: true }));
  http.listen(0, "127.0.0.1").unref();
  await once(http, "listening");
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  const client = bindApps({ name: "holon-sh/testing", version: "0" }, { app: null }, { app: { endpoint: url } }).app;

  const call = async ({ name, "~holon.signature": signature }: HolonFn & { "~holon.signature"?: Signature }, input: Record<string, unknown> = {}, { confirm, typed, ...options }: TestCallOptions = {}) => {
    let asked: string | undefined;
    if (confirm !== undefined) options.elicit = ({ message }) => {
      asked = message;
      return message === confirm ? { action: "accept", ...(typed !== undefined && { content: { confirmation: typed } }) } : { action: "decline" };
    };
    const mismatch = () => asked !== confirm
      ? `${name} was expected to ask ${JSON.stringify(confirm)}, and ${asked === undefined ? "did not ask" : `asked ${JSON.stringify(asked)}`}`
      : undefined;
    let result: CompleteResult<unknown>;
    try {
      const started = await client.tasks.start({ name, arguments: input }, options);
      if (started.resultType === "task") {
        result = await taskHandle({ name: "app", endpoint: () => ({ endpoint: url }) }, client.tasks, name, started.taskId, done => done, 0).result(options) as CompleteResult<unknown>;
      } else if (started.resultType === "input_required" || started.isError) {
        throw new CallError("app", name, started);
      } else {
        result = started;
      }
    } catch (error) {
      if (error instanceof CallError) {
        const unexpected = mismatch();
        if (unexpected && (asked !== undefined || error.result.resultType === "input_required")) throw new Error(unexpected, { cause: error });
      }
      throw error;
    }
    const unexpected = mismatch();
    if (unexpected) throw new Error(unexpected);
    if (signature?.file) return downloads(result)[0];
    return signature?.value ? (result.structuredContent as { result?: unknown }).result : signature?.outputSchema && result.structuredContent;
  };
  const close = async () => {
    http.closeAllConnections();
    await new Promise(resolve => http.close(resolve));
  };
  return {
    url,
    call: call as TestApp["call"],
    tools: client.tools,
    tasks: client.tasks,
    close,
    [Symbol.asyncDispose]: close,
  };
}
