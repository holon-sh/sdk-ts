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
import type { HolonFn, Sent } from "./index.js";
import { callerIdentifier, type Caller, type Principal } from "./context.js";
import { fileFromResult } from "./ext/files.shared.js";
import { taskHandle } from "./ext/tasks.client.js";
import { bindApps, ToolCallError, type AppClient, type ToolCallOptions, type ToolResult, type Untyped } from "./runtime.js";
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
export interface TestApp extends Pick<AppClient<Untyped>, "tools" | "tasks">, AsyncDisposable {
  /** The app's MCP endpoint, for any MCP client. An app that requires this one as `reports` calls it there once the test sets `process.env.REPORTS_MCP_URL`. */
  readonly url: string;
  /**
   * Calls one of the app's functions over MCP, or runs one of its tasks to its end. Returns what the caller gets, and
   * throws a {@link ToolCallError} when the function refuses.
   */
  call<F extends HolonFn>(fn: F, ...args: Arguments<F["~holon.fn"]["input"]>): Promise<Sent<F["~holon.fn"]["output"]>>;
  /** Stops serving the app. */
  close(): Promise<void>;
}

const mintToken = (principal: Pick<Principal, "subject"> & Partial<Principal>): string => {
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
  const admitted = {
    ...(principal && { "txn-token": [mintToken(principal)] }),
    ...(caller && { "x-holon-caller": [`${caller.session}/${caller.app}`] }),
  };
  const http = createServer({ maxHeaderSize: 65536 }, req => {
    const subject = req.headersDistinct["x-holon-subject"]?.[0]?.trim();
    const actor = req.headersDistinct["x-holon-actor"]?.[0]?.trim();
    if (subject) {
      req.headersDistinct["txn-token"] = [mintToken({
        subject,
        issuer: principal?.issuer ?? "https://issuer.test",
        clientId: principal?.clientId ?? "test",
        ...(actor && { actor: { sub: actor } }),
      })];
    } else if (!req.headersDistinct["txn-token"] && !req.headersDistinct["x-holon-caller"] && admitted["txn-token"]) {
      req.headersDistinct["txn-token"] = admitted["txn-token"];
    }
    if (!req.headersDistinct["x-holon-caller"] && admitted["x-holon-caller"]) {
      req.headersDistinct["x-holon-caller"] = admitted["x-holon-caller"];
    }
  });
  http.on("request", handle({ default: app }, { platform: true }));
  http.listen(0, "127.0.0.1").unref();
  await once(http, "listening");
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  const client = bindApps({ name: "holon-sh/testing", version: "0" }, { app: null }, { app: { endpoint: url } }).app;

  const call = async ({ name, "~holon.value": value }: HolonFn & { "~holon.value"?: boolean }, input: Record<string, unknown> = {}, { confirm, typed, ...options }: TestCallOptions = {}) => {
    let asked: string | undefined;
    const started = await client.tasks.start({ name, arguments: input }, {
      ...options,
      ...(confirm !== undefined && {
        elicit: ({ message }) => {
          asked = message;
          return message === confirm ? { action: "accept", ...(typed !== undefined && { content: { confirmation: typed } }) } : { action: "decline" };
        },
      }),
    });
    const result = started.resultType === "task"
      ? await taskHandle({ name: "app", endpoint: () => ({ endpoint: url }) }, client.tasks, name, started.taskId, done => done, 0).result(options).catch((error: unknown) => {
          if (error instanceof ToolCallError) return error.result;
          throw error;
        }) as ToolResult<unknown>
      : started;
    const unexpected = asked !== confirm && `${name} was expected to ask ${JSON.stringify(confirm)}, and ${asked === undefined ? "did not ask" : `asked ${JSON.stringify(asked)}`}`;
    if (result.resultType === "input_required" || result.isError) {
      const failed = new ToolCallError("app", name, result);
      throw unexpected ? new Error(unexpected, { cause: failed }) : failed;
    }
    if (unexpected) throw new Error(unexpected);
    return value ? (result.structuredContent as { result?: unknown }).result : result.structuredContent ?? fileFromResult(result);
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
