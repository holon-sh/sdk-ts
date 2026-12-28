/**
 * What an app's server imports: {@link App}, on which it declares its functions, tasks and events, {@link context},
 * which says who is calling, and the types that limit what a function takes.
 *
 * ```ts
 * import { App, ToolError, ask, type MaxLength } from "holon-sh";
 *
 * const app = new App({ name: "com.example/shop", version: "0.1.0", description: "A shop" });
 * export default app;
 *
 * const prices = new Map([["tea", 450]]);
 *
 * /** Look up what an item costs. *\/
 * export const price_of = app.fn.read(
 *   ({ item }: { item: string & MaxLength<80> }): { cents: number } => {
 *     const cents = prices.get(item);
 *     if (!cents) throw new ToolError(`${item} is not on sale.`);
 *     return { cents };
 *   },
 * );
 *
 * /** Stop selling an item. *\/
 * export const remove = app.fn.write(
 *   ({ item }: { item: string }): void => {
 *     prices.delete(item);
 *   },
 *   { confirm: ({ item }) => ask(`Stop selling ${item}?`, { typed: item }) },
 * );
 * ```
 *
 * A declaration is an exported `const` at the top level of its file. Callers see the name of that `const`, its doc
 * comment, and the types of what it takes and returns, so write the return type out.
 *
 * @module holon-sh
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getCallSites, inspect, isDeepStrictEqual } from "node:util";
import { CLIENT_CAPABILITIES_META_KEY, createMcpHandler, createRequestStateCodec, DEFAULT_MAX_REQUEST_BODY_SIZE, fromJsonSchema, inputRequired, inputResponse, isCallToolResult, McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { CallToolResult, ClientCapabilities, ContentBlock, CreateMcpHandlerOptions, Implementation, InputResponses, JsonSchemaType, JsonSchemaValidator, jsonSchemaValidator, McpHttpHandler, McpRequestContext, McpServerOptions, RequestStateCodec, ServerContext, ToolErrorResult } from "@modelcontextprotocol/server";
import { EventsError, EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { declaresTasksExtension } from "@modelcontextprotocol/server/ext/tasks";
import { activeSignal, context, getContext, withContext, type AddressClaims, type Caller, type Context, type IdentityClaims, type Principal, type RequestContext } from "./context.js";
import { embedded, filesExtension, received, refusal, unread } from "./ext/files.server.js";
import type { FileInput, FileRules } from "./ext/files.shared.js";
import { created, tasksExtension, type TaskSource } from "./ext/tasks.server.js";
import { after, checkCall, holder, refuse, runAs, type Effect } from "./holder.js";
import { scopedSignal, sleep, untilAborted } from "./link.js";
import { createPage, type Page } from "./page.js";
import { CHANGES, ToolCallError, ToolError, isRecord, type Constraint, type Task, type TaskState } from "./protocol.js";
import { derive, findUp, hashOf, keyOf, readServerDefaults, type DerivedBundle } from "./signatures.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";

export { context, getContext, ToolError };
export type { AddressClaims, Caller, Context, IdentityClaims, Principal, RequestContext, Task, TaskState };

/**
 * The platform's own `File`. A function takes one as an argument that also states its {@link MaxSize}, and returns one
 * by itself, as its whole result.
 *
 * ```ts
 * import { File, type Accept, type MaxSize } from "holon-sh";
 *
 * type Photo = File & Accept<"image/*"> & MaxSize<5_000_000>;
 *
 * /** Return a photo without its name. *\/
 * export const anonymous = app.fn.read(
 *   async ({ photo }: { photo: Photo }): Promise<File> => new File([await photo.bytes()], "photo", { type: photo.type }),
 * );
 * ```
 *
 * @category Files
 */
export const File: typeof globalThis.File = globalThis.File;
/** @category Files */
export type File = globalThis.File;

/**
 * Restricts a `File` a function takes to media types, such as `"image/*"`, or to names that end as given, such as
 * `".pdf"`. A union takes any of them: `Accept<"image/*" | ".pdf">`.
 *
 * @category Files
 */
export type Accept<T extends string> = Constraint<"accept", T>;
/**
 * Restricts a `File` a function takes to at most `N` bytes. No function takes a `File` without it.
 *
 * @category Files
 */
export type MaxSize<N extends number> = Constraint<"maxSize", N>;

/**
 * An outbound TCP destination a bound app may reach.
 *
 * @category Bindings
 */
export interface EgressDestination { host: string; ports: number[] }
/**
 * Environment variables and outbound network access returned by a binding provider's bind tool.
 *
 * @category Bindings
 */
export interface Binding { env?: Record<string, string>; egress?: EgressDestination[] }

type Awaitable<T> = T | Promise<T>;

/**
 * Constrains a `number` to whole numbers (`"type": "integer"`).
 *
 * @category Limits on what a function takes
 */
export type Integer = Constraint<"integer">;
/**
 * Constrains a `number` to values greater than or equal to `N`.
 *
 * @category Limits on what a function takes
 */
export type Minimum<N extends number> = Constraint<"minimum", N>;
/**
 * Constrains a `number` to values less than or equal to `N`.
 *
 * @category Limits on what a function takes
 */
export type Maximum<N extends number> = Constraint<"maximum", N>;
/**
 * Constrains a `number` to values greater than `N`.
 *
 * @category Limits on what a function takes
 */
export type ExclusiveMinimum<N extends number> = Constraint<"exclusiveMinimum", N>;
/**
 * Constrains a `number` to values less than `N`.
 *
 * @category Limits on what a function takes
 */
export type ExclusiveMaximum<N extends number> = Constraint<"exclusiveMaximum", N>;
/**
 * Constrains a `string` to length greater than or equal to `N`.
 *
 * @category Limits on what a function takes
 */
export type MinLength<N extends number> = Constraint<"minLength", N>;
/**
 * Constrains a `string` to length less than or equal to `N`.
 *
 * @category Limits on what a function takes
 */
export type MaxLength<N extends number> = Constraint<"maxLength", N>;
/**
 * Constrains a `string` to match an ECMA-262 regular expression.
 *
 * @category Limits on what a function takes
 */
export type Pattern<S extends string> = Constraint<"pattern", S>;
/**
 * The formats that {@link Format} takes, as JSON Schema 2020-12 names them.
 *
 * @category Limits on what a function takes
 */
export type StringFormat = "date-time" | "date" | "time" | "duration" | "email" | "hostname" | "ipv4" | "ipv6" | "uri" | "uri-reference" | "uuid";
/**
 * Constrains a `string` to a format, such as `Format<"email">`.
 *
 * @category Limits on what a function takes
 */
export type Format<F extends StringFormat> = Constraint<"format", F>;
/**
 * Constrains an array to at least `N` items.
 *
 * @category Limits on what a function takes
 */
export type MinItems<N extends number> = Constraint<"minItems", N>;
/**
 * Constrains an array to at most `N` items.
 *
 * @category Limits on what a function takes
 */
export type MaxItems<N extends number> = Constraint<"maxItems", N>;
/**
 * Any JSON value, for an argument or a result whose shape the app does not know.
 *
 * @category Limits on what a function takes
 */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

const questionBrand: unique symbol = Symbol("holon.question");

/**
 * The question a `confirm` callback asks, made by {@link ask}.
 *
 * @category Declarations
 */
export interface Question { readonly [questionBrand]: true; readonly question: string; readonly typed?: string }

/**
 * Builds the question a `confirm` callback asks. With `typed`, the caller accepts by typing that text.
 *
 * ```ts
 * { confirm: ({ item }) => ask(`Stop selling ${item}?`, { typed: item }) }
 * ```
 *
 * @category Declarations
 */
export function ask(question: string, { typed }: { typed?: string } = {}): Question {
  return { [questionBrand]: true, question, typed };
}

/**
 * A function or task declared with `app.fn` or `app.task`, as {@link "holon-sh/testing".TestApp.call | testApp} takes it.
 *
 * @category Types of declarations
 */
export interface HolonFn<In = unknown, Out = unknown, E extends Effect = Effect> {
  /** The name of its tool. */
  readonly name: string;
  readonly "~holon.fn": { readonly input: In; readonly output: Out; readonly effect: E; readonly task?: true };
}

/**
 * A task declared with `app.task`.
 *
 * @category Types of declarations
 */
export interface HolonTask<In = unknown, Out = unknown, E extends Effect = Effect> extends HolonFn<In, Out, E> {
  readonly "~holon.fn": { readonly input: In; readonly output: Out; readonly effect: E; readonly task: true };
  /** Its `status`, by the id that `start` returned. */
  readonly status: (id: string) => Promise<TaskState<Out> | null>;
  /** Its `cancel`, if it has one. */
  readonly cancel?: ((id: string) => Promise<void>) & { readonly "~holon.fn": { readonly effect: E } };
}

/**
 * An event source declared with `app.event`.
 *
 * @category Types of declarations
 */
export interface HolonEvent<In = unknown, Row = unknown> {
  /** The name of the event. */
  readonly name: string;
  readonly "~holon.event": { readonly input: In; readonly row: Row };
}

type AppFunction = (() => unknown) | ((input: never) => unknown);
type StartFunction = (() => Awaitable<string>) | ((input: never) => Awaitable<string>);
type FunctionInput<F> = F extends (...args: infer P) => unknown ? (Required<P> extends [] ? undefined : P[0]) : never;
type FunctionOutput<F> = F extends (...args: never[]) => infer R ? Awaited<R> : never;
type FunctionArgs<F> = F extends (...args: infer P) => unknown ? P : never;
type Asked = Awaitable<string | Question | null>;
type ConfirmCallback<F> = [FunctionInput<F>] extends [undefined] ? () => Asked : (input: NoInfer<FunctionInput<F>>) => Asked;
type Content<T> = (output: Sent<NoInfer<T>>) => [T] extends [string | void | undefined | File] ? never : Awaitable<string | ContentBlock[]>;

/**
 * What a caller gets of a function's result: a `Date` as its ISO string, constrained types as plain ones, and a file as
 * a `File`.
 *
 * @category Types of declarations
 */
export type Sent<T> =
  T extends string ? (`${T}` extends `${infer S}` ? S : string) :
  T extends number ? (number extends T ? number : `${T}` extends `${infer N extends number}` ? N : number) :
  T extends true ? true :
  T extends false ? false :
  T extends Date ? string :
  T extends File ? File :
  T extends readonly (infer E)[] ? Sent<E>[] :
  T extends object ? { [K in keyof T]: Sent<T[K]> } :
  T;

/** @inline */
interface Options<Out> {
  /** A name for people, which clients may show in place of the function's own. */
  title?: string;
  /**
   * Shows the app's page with the result in hosts that have MCP Apps. `visibility` says who may call the function: the
   * `"model"`, the page (`"app"`), or both, which is what `true` means. The app needs a `page`.
   */
  page?: boolean | { visibility: ("model" | "app")[] };
  /**
   * What a model reads of the result: text, or MCP content blocks. Without it, a model reads the result as JSON. Clients
   * that take structured results get the same as ever. Not for a function that returns text, a file, or nothing.
   */
  content?: Content<Out>;
}
/** @inline */
interface WriteOptions<Out, D extends boolean = true> extends Options<Out> {
  /**
   * Whether the function may delete or overwrite something. Clients may ask the person first, and a function that is not
   * itself destructive cannot call it.
   *
   * @defaultValue `true`
   */
  destructive?: D;
  /** Whether calling the function again with the same input changes nothing more. */
  idempotent?: boolean;
}
type Writes<D extends boolean> = [D] extends [false] ? "write" : "destructive";
type Declared<F, E extends Effect> = HolonFn<FunctionInput<F>, FunctionOutput<F>, E>;

/** @inline */
type CallableTask<F extends StartFunction, Out, E extends Effect> =
  ((...args: FunctionArgs<F>) => Promise<Out>)
  & HolonTask<FunctionInput<F>, Out, E>
  & { readonly start: ((...args: FunctionArgs<F>) => Promise<string>) & { readonly "~holon.fn": { readonly effect: E } } };

/** @inline */
interface TaskBase<F extends StartFunction, Out> extends Options<Out> {
  /** Starts the work and returns an id for it that nobody can guess, such as `randomUUID()`. */
  start: F;
  /**
   * Says where the work with that id is, or `null` if there is none, or none that is the caller's. Anyone who may call
   * the task can ask about any id, so compare {@link Context.owner}. It runs often, so it should only look.
   */
  status: (id: string) => Awaitable<TaskState<Out> | null>;
  /** Stops the work. It runs only while `status` says that the caller's task is not at its end. */
  cancel?: (id: string) => Awaitable<void>;
  /** Gets the answers to what a task with the status `input_required` asked. It runs only while `status` says that the caller's task waits for them. */
  update?: (id: string, inputResponses: InputResponses) => Awaitable<void>;
}

interface WriteFn {
  /**
   * Declares a function that may change something, and that asks its caller first. It runs only as a tool call: the
   * app's own code cannot call it.
   *
   * @param run Takes the function's input, one object, and returns its result.
   * @param options `confirm` gets the same input and returns the question to ask, as text or from {@link ask}, or `null`
   * to ask nothing. It may only read, it sees of a file no more than its name, type and size, and it runs again once the
   * caller has answered. A client that cannot ask the person gets an error, and the function does not run.
   */
  <F extends AppFunction, D extends boolean = true>(run: F, options: WriteOptions<FunctionOutput<F>, D> & { confirm: ConfirmCallback<F> }): Declared<F, Writes<D>>;
  /**
   * Declares a function that may change something. When it ends, whoever watches one of the app's reads reads again.
   *
   * @param run Takes the function's input, one object, and returns its result.
   * @returns The function, which the app's own code can call like any other.
   */
  <F extends AppFunction, D extends boolean = true>(run: F, options?: WriteOptions<FunctionOutput<F>, D>): F & Declared<F, Writes<D>>;
}
interface WriteTask {
  /**
   * Declares a task that may change something, and that asks its caller before it starts.
   *
   * @param spec The task. `confirm` gets the input of `start` and works as it does for a function.
   */
  <F extends StartFunction, Out, D extends boolean = true>(spec: TaskBase<F, Out> & WriteOptions<Out, D> & { confirm: ConfirmCallback<F> }): HolonTask<FunctionInput<F>, Out, Writes<D>>;
  /**
   * Declares a task that may change something.
   *
   * @returns The task. The app's own code can call it, which waits for the result, or call its `start`, which returns
   * the id.
   */
  <F extends StartFunction, Out, D extends boolean = true>(spec: TaskBase<F, Out> & WriteOptions<Out, D>): CallableTask<F, Out, Writes<D>>;
}

/**
 * Declares the functions of an {@link App}, as `app.fn`. Each is a tool that agents, pages and other apps call.
 *
 * ```ts
 * /** List the caller's orders. *\/
 * export const orders = app.fn.read(async (): Promise<Order[]> => ordersOf(context().owner));
 *
 * /** Place an order. *\/
 * export const order = app.fn.write(
 *   async ({ item }: { item: string }): Promise<void> => addOrder(item, context().owner),
 *   { destructive: false },
 * );
 * ```
 *
 * `app.fn(...)` is short for `app.fn.write(...)`.
 *
 * What a function throws reaches its caller only as a {@link ToolError}. Any other error goes to the app's logs, and the
 * caller gets a reference to look it up by.
 *
 * @category Declarations
 */
export interface FnDeclarator extends WriteFn {
  /**
   * Declares a function that changes nothing. Callers can also watch it, which gives them its answer again whenever that
   * changes. A read that calls a write of the app, or of another app, fails.
   *
   * @param run Takes the function's input, one object, and returns its result.
   * @returns The function, which the app's own code can call like any other.
   */
  readonly read: <F extends AppFunction>(run: F, options?: Options<FunctionOutput<F>>) => F & Declared<F, "read">;
  /** Declares a function that may change something. It has the two forms that `app.fn(...)` has. */
  readonly write: WriteFn;
}

/**
 * Declares the tasks of an {@link App}, as `app.task`: work that goes on after the call that started it, such as an
 * export or an agent's run. Callers see a function that returns what `status` completes with, and may start it and come
 * back for the result.
 *
 * ```ts
 * /** Export the caller's orders as CSV. *\/
 * export const export_orders = app.task.write({
 *   destructive: false,
 *   start: async (): Promise<string> => {
 *     const id = randomUUID();
 *     await addExport(id, context().owner);
 *     return id;
 *   },
 *   status: async (id): Promise<TaskState<{ csv: string }> | null> => findExport(id, context().owner),
 *   cancel: async (id) => stopExport(id),
 * });
 * ```
 *
 * A task that needs a person says so with the status `input_required` and its `inputRequests`, and gets the answers
 * through `update`. A client without MCP's tasks cannot answer. Its call ends with the `value` that goes with the status,
 * or with an error that says what the task waits for.
 *
 * The work is the app's own. Neither Holon nor this package keeps a record of it, starts it again after a deploy, or
 * ends it, so keep what must survive in a database.
 *
 * A client that knows MCP's tasks gets the id at once. For any other client the call waits up to 45 seconds for the
 * result, and then answers with the error `Still running. It goes on; do not start it again.` The call answers that
 * early when the app is told to stop, and the work goes on for as long as the app keeps it going.
 *
 * `app.task(...)` is short for `app.task.write(...)`.
 *
 * @category Declarations
 */
export interface TaskDeclarator extends WriteTask {
  /**
   * Declares a task that changes nothing.
   *
   * @returns The task. The app's own code can call it, which waits for the result, or call its `start`, which returns
   * the id.
   */
  readonly read: <F extends StartFunction, Out>(spec: TaskBase<F, Out>) => CallableTask<F, Out, "read">;
  /** Declares a task that may change something. It has the two forms that `app.task(...)` has. */
  readonly write: WriteTask;
}

/**
 * Declares the event sources of an {@link App}, as `app.event`: rows that keep coming, which other apps and agents
 * subscribe to. Each row has an `id`, a string or a whole number, and that `id` is also the cursor to go on from.
 *
 * ```ts
 * /** Orders placed in a store, oldest first. *\/
 * export const order_placed = app.event({
 *   now: async ({ store }: { store: string }): Promise<number | null> => newestOrderId(store),
 *   poll: async ({ store }, since): Promise<Order[]> => ordersAfter(store, since),
 * });
 * ```
 *
 * `now` returns the id of the newest row, where a new subscriber starts, or `null` if there is none yet. `poll` returns
 * the rows after `since`, oldest first, and all of them from the first when `since` is `null`. It may return them in
 * parts, because subscribers ask again. Both may only read.
 *
 * Subscribers ask again when the app says that something {@link App.changed | changed}, which each write does by itself.
 *
 * @category Declarations
 */
export interface EventDeclarator {
  /** Declares an event source that takes no input. */
  <Row extends { id: string | number }>(spec: {
    now: () => Awaitable<string | number | null>;
    poll: (since: string | null) => Awaitable<Row[]>;
  }): HolonEvent<undefined, Row>;
  /** Declares an event source that takes an input, such as which store's orders to follow. */
  <In, Row extends { id: string | number }>(spec: {
    now: (input: In) => Awaitable<string | number | null>;
    poll: (input: In, since: string | null) => Awaitable<Row[]>;
  }): HolonEvent<In, Row>;
}

/**
 * What a function, task, or event's types say: its description, schemas, kind, and file limits. The CLI reads it.
 *
 * @category Types of declarations
 */
export interface Signature {
  description: string;
  task?: boolean;
  event?: boolean;
  inputSchema?: JsonSchemaType;
  outputSchema?: JsonSchemaType;
  maxInlineBytes?: number;
  value?: boolean;
  file?: boolean;
}

/**
 * The signatures of one file's declarations, by name, in source order.
 *
 * @category Types of declarations
 */
export type Signatures = Readonly<Record<string, Signature>>;

/**
 * What an app is, and what its MCP server offers besides functions:
 *
 * - `name`, `version`, `description`, `title`, `websiteUrl`: what callers see of the app. What is left out comes from the
 *   `server.json` in the directory of the file that makes the app, or else in the nearest one above.
 * - `icons`: pictures of the app, as `{ src, mimeType, sizes }`.
 * - `instructions`: what an agent should know before it uses any of the app's functions.
 * - every other option of the MCP SDK's
 *   [`McpServer`](https://ts.sdk.modelcontextprotocol.io/v2/api/@modelcontextprotocol/server/server/mcp.html#mcpserveroptions).
 *
 * ```ts
 * const app = new App({ instructions: "Prices are in cents.", page: new URL("./dist/", import.meta.url) });
 * ```
 *
 * @category Declarations
 */
export interface AppConfig extends Partial<Implementation>, McpServerOptions {
  /**
   * The app's page: the directory of its files or its one HTML file, as a file URL, or a `Page` of
   * {@link "holon-sh/page".createPage | createPage}. A directory's files are served on the app's own address too.
   */
  page?: Page | URL;
  /** Adds resources, prompts, tools of the MCP SDK's own, or middleware to each request's server. It cannot be async. */
  setup?: (server: McpServer, extra: { page?: Page; request?: McpRequestContext }) => void;
  /** Options of the MCP SDK's `createMcpHandler`, such as `maxRequestBodySize`. */
  handler?: CreateMcpHandlerOptions;
}

type Run = (...args: unknown[]) => unknown;
type Declaration = WriteOptions<unknown, boolean> & { confirm?: (...args: unknown[]) => Asked };
type TaskDeclaration = Declaration & {
  start: (...args: unknown[]) => Awaitable<string>;
  status: (id: string) => Awaitable<TaskState<unknown> | null>;
  cancel?: (id: string) => Awaitable<void>;
  update?: (id: string, inputResponses: InputResponses) => Awaitable<void>;
};
type EventDeclaration = {
  now: (...args: unknown[]) => Awaitable<string | number | null>;
  poll: (...args: unknown[]) => Awaitable<unknown[]>;
};

const HOLD_MS = 45_000;
const HOLD_POLL_MS = 250;
const STILL_RUNNING = "Still running. It goes on; do not start it again.";
const START = "start";

function calledFrom() {
  const { scriptName = "", lineNumber, columnNumber } = getCallSites({ sourceMap: false }).find(({ scriptName }) => scriptName && scriptName !== import.meta.url) ?? {};
  return { file: scriptName.startsWith("file:") ? fileURLToPath(scriptName) : scriptName, line: columnNumber ? `${lineNumber}:${columnNumber}` : undefined };
}

const givenBundle = (): DerivedBundle | undefined => Reflect.get(globalThis, Symbol.for("holon.signatures"));
const frozen = new Map<string, { text: string; signatures: Signatures }>();
const placesOf = new WeakMap<Signatures, (string | undefined)[]>();

function signaturesOf(file: string): Signatures {
  const given = givenBundle();
  if (given) return given.files[keyOf(process.cwd(), file)] ?? {};
  const text = readFileSync(file, "utf8");
  const held = frozen.get(file);
  if (held?.text === text) return held.signatures;
  const root = findUp(dirname(file), ".holon", "signatures.json");
  const bundle: DerivedBundle | undefined = root ? JSON.parse(readFileSync(join(root, ".holon", "signatures.json"), "utf8")) : undefined;
  const key = root && keyOf(root, file);
  if (!key || bundle?.hashes?.[key] !== hashOf(text)) return derive(file);
  const signatures = bundle.files[key]!;
  return frozen.set(file, { text, signatures }), signatures;
}

function signatureHere(): [name: string, signature: Signature] {
  const { file, line } = calledFrom();
  const signatures = signaturesOf(file);
  const places = placesOf.get(signatures) ?? [];
  placesOf.set(signatures, places);
  const nth = line && places.includes(line) ? places.indexOf(line) : places.push(line) - 1;
  const read = Object.entries(signatures)[nth];
  if (!read) throw new TypeError(`${file} declares an entry that was not read from its types; write each as export const name = app.fn.read(...), at the top level of a file that the app's own tsconfig.json includes`);
  return read;
}

const sorted = (_: string, value: unknown): unknown =>
  isRecord(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : value;

const confirming = Symbol("holon.confirming");
const crashing = Symbol("holon.crashing");

function confirmations() {
  let codec: RequestStateCodec<string> | undefined;
  return async (name: string, input: unknown, { question, typed }: Question, accepted: boolean, raw: ServerContext, { server }: McpServer) => {
    codec ??= createRequestStateCodec<string>({
      key: crypto.getRandomValues(new Uint8Array(32)),
      bind: ({ http = {} }) => {
        const { principal, caller } = getContext(http);
        return JSON.stringify([principal?.issuer, principal?.subject, principal?.clientId, principal?.actor, caller]);
      },
    });
    const current = hashOf(JSON.stringify([name, input, question, typed], sorted));
    const state = raw.mcpReq.requestState<unknown>();
    const asked = typeof state === "string" ? await codec.verify(state, raw).catch(() => undefined) : undefined;
    if (asked === current && accepted) {
      const sent = raw.mcpReq.inputResponses?.confirm;
      const content = sent instanceof Object && "content" in sent ? sent.content : undefined;
      if (isDeepStrictEqual(content ?? {}, typed === undefined ? {} : { confirmation: typed })) return true;
      return failure(`${name} was not confirmed, so it did nothing.${typed === undefined ? "" : ` Type ${typed} to confirm.`}`);
    }
    const envelope: { [CLIENT_CAPABILITIES_META_KEY]?: ClientCapabilities } | undefined = raw.mcpReq.envelope;
    const { elicitation } = ((server.getNegotiatedProtocolVersion() ?? "") < "2026-07-28" ? server.getClientCapabilities() : envelope?.[CLIENT_CAPABILITIES_META_KEY]) ?? {};
    if (!elicitation || (elicitation.url && !elicitation.form)) return failure(`${name} asks its caller to confirm first, which this client cannot do.`);
    return inputRequired({
      inputRequests: { confirm: inputRequired.elicit({ message: question, requestedSchema: { type: "object", properties: typed === undefined ? {} : { confirmation: { type: "string", title: `Type ${typed} to confirm` } }, ...(typed !== undefined && { required: ["confirmation"] }) } }) },
      requestState: await codec.mint(current, raw),
    });
  };
}

const wire = (value: unknown): unknown => JSON.parse(JSON.stringify(value, function (this: Record<string, unknown>, key, member) {
  if (typeof member === "number" && !Number.isFinite(member)) throw new Error(`${key} is ${member}, which is not JSON`);
  if (member === null && this[key] instanceof Date) throw new Error(`${key} is an invalid Date, which is not JSON`);
  if (member === undefined && Array.isArray(this)) throw new Error(`${key} is undefined, which is not JSON`);
  return member;
}));

const validator = new CfWorkerJsonSchemaValidator();
const branches = new WeakMap<object, JsonSchemaValidator<unknown>>();
const deref = (schema: JsonSchemaType, defs: JsonSchemaType["$defs"]) => defs?.[schema.$ref!.slice("#/$defs/".length)];
const propOf = ({ properties = {}, additionalProperties }: JsonSchemaType, key: string) => (Object.hasOwn(properties, key) ? properties[key] : additionalProperties);

const readable = (message: string): string =>
  message
    .split(/; (?=#[/:])/)
    .filter(part => !/((does|did) not match (additional properties )?schema|A subschema had errors)\.$/.test(part))
    .map(part => part.replace(/^#[^:]*/, decodeURI).replace(/\/([^/]*): False boolean schema\.$/, (_, name: string) => `: Unexpected argument "${name.replaceAll("~1", "/").replaceAll("~0", "~")}"`).replace(/^#(\/|: )/, ""))
    .join("; ");

const explaining: jsonSchemaValidator = {
  getValidator<T>(schema: JsonSchemaType): JsonSchemaValidator<T> {
    const check = validator.getValidator<T>(schema);
    return value => { const checked = check(value); return checked.valid ? checked : { ...checked, errorMessage: readable(checked.errorMessage) }; };
  },
};

const checkOf = (branch: JsonSchemaType, defs: JsonSchemaType["$defs"]) =>
  branches.get(branch) ?? branches.set(branch, validator.getValidator({ ...branch, $defs: defs })).get(branch)!;

const holds = (whole: unknown, part: unknown): boolean =>
  isDeepStrictEqual(whole, part) ||
  (typeof whole === "object" && typeof part === "object" && whole !== null && part !== null &&
    Object.entries(part).every(([key, member]) => Object.hasOwn(whole, key) && holds(whole[key as never], member)));

function declaredOnly(value: unknown, schema: JsonSchemaType, defs: JsonSchemaType["$defs"] = schema.$defs): unknown {
  const reduced = (member: unknown, held: JsonSchemaType | boolean | undefined) => (typeof held === "object" ? declaredOnly(member, held, defs) : member);
  if (schema.$ref) return reduced(value, deref(schema, defs));
  if (schema.anyOf) {
    if (value === undefined) return value;
    const fitting: unknown[] = [], reasons: string[] = [];
    for (const branch of schema.anyOf) {
      if (typeof branch !== "object") continue;
      try {
        const sent = wire(reduced(value, branch));
        const { valid, errorMessage } = checkOf(branch, defs)(sent);
        if (!valid) reasons.push(readable(errorMessage));
        else if (!fitting.some(other => isDeepStrictEqual(other, sent))) fitting.push(sent);
      } catch (error) {
        reasons.push(error instanceof Error ? error.message : String(error));
      }
    }
    const fullest = fitting.find(sent => fitting.every(other => holds(sent, other)));
    if (fullest !== undefined) return fullest;
    throw new Error(fitting.length ? "ambiguous union result with multiple matching branches; add a discriminant or return only declared fields" : `a value fits no type of its union: ${reasons.join("; ")}`);
  }
  if (Array.isArray(value)) return schema.type === "array" ? value.map(item => reduced(item, schema.items)) : value;
  if (schema.type !== "object" || typeof value !== "object" || value === null || value instanceof Date) return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, member]) => {
    const held = propOf(schema, key);
    return held ? [[key, reduced(member, held)]] : [];
  }));
}

function withFiles(value: unknown, schema: JsonSchemaType, take: (file: FileInput, rules: FileRules) => unknown, defs: JsonSchemaType["$defs"] = schema.$defs): unknown {
  const within = (member: unknown, held: JsonSchemaType | boolean | undefined) => (typeof held === "object" ? withFiles(member, held, take, defs) : member);
  if (schema.$ref) return within(value, deref(schema, defs));
  if (schema.anyOf) return within(value, schema.anyOf.find(branch => typeof branch === "object" && checkOf(branch, defs)(value).valid));
  if ("x-mcp-file" in schema) return take(value as FileInput, schema["x-mcp-file"] as FileRules);
  if (Array.isArray(value)) return value.map(item => within(item, schema.items));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, within(member, propOf(schema, key))]));
}

const blocks = (value: string | ContentBlock[]): ContentBlock[] => (typeof value === "string" ? [{ type: "text", text: value }] : value);
const failure = (message: string): ToolErrorResult => ({ isError: true, content: blocks(message) });
const indented = (text: string): string =>
  text.slice(0, 4096).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`).replaceAll("\n", "\n  ");

/** Logs an error that a function did not mean, and returns what its caller hears of it. */
function crashed(name: string, error: unknown): ProtocolError {
  const reference = crypto.randomUUID();
  console.error(`${name} failed (${reference})\n  ${indented(inspect(error))}`);
  return new ProtocolError(ProtocolErrorCode.InternalError, `${name} failed. The app's logs have the cause, under ${reference}.`);
}

function failed(name: string, error: unknown, raw: ServerContext): ToolErrorResult {
  try {
    if (error instanceof ToolError) return { ...failure(error.message), ...(error.data && { structuredContent: wire(error.data) }) };
    if (error instanceof ToolCallError) return failure(error.message);
  } catch (unsent) {
    error = unsent;
  }
  const crash = crashed(name, error);
  Reflect.get(raw.mcpReq, crashing).error = crash;
  return failure(crash.message);
}

/** The request that polls an event source, which the events extension does not pass on. */
const polling = new AsyncLocalStorage<ServerContext>();
const isPosition = (id: unknown): boolean => (typeof id === "string" ? id !== "" : Number.isSafeInteger(id));

function fileSupport(name: string, { inputSchema, maxInlineBytes }: Signature) {
  const taking = maxInlineBytes ? inputSchema : undefined;
  const given = (arg: unknown, take: (file: FileInput) => File) => (inputSchema ? [taking ? withFiles(arg, taking, take) : arg] : []);
  const checkFiles = (input: unknown) => {
    if (!taking) return;
    const files: [FileInput, FileRules][] = [];
    withFiles(input, taking, (...each) => files.push(each));
    const refused = refusal(files);
    if (refused) throw new ToolError(`${name} did nothing: ${refused}.`);
  };
  return { given, checkFiles };
}

function tool(
  name: string,
  effect: Effect,
  run: Run,
  options: Declaration,
  signature: Signature,
  page: Page | undefined,
  confirmed: ReturnType<typeof confirmations>,
  closing: AbortSignal,
  taskSpec?: Pick<TaskDeclaration, "status" | "cancel" | "update"> & { changing: (run: Run) => Run; tasks: Map<string, TaskSource> },
): (server: McpServer) => void {
  const { title, content, destructive, idempotent, confirm, page: shown, ...unknown } = options;
  const bad = [...Object.keys(unknown), ...(effect === "read" ? (["destructive", "idempotent", "confirm"] as const).filter(k => options[k] !== undefined) : [])];
  if (bad.length) throw new TypeError(`${name}: app.${taskSpec ? "task" : "fn"}.${effect === "read" ? "read" : "write"} has no option ${bad[0]}`);
  const { description, inputSchema, outputSchema, value, file } = signature;
  if (shown && !page) throw new TypeError(`${name} uses page, but its app has none; give new App a page`);
  const { given, checkFiles } = fileSupport(name, signature);
  const output = outputSchema && fromJsonSchema<Record<string, unknown>>(outputSchema, explaining);
  const render = async (returned: unknown): Promise<CallToolResult> => {
    if (!output) return file ? embedded(returned as File) : { content: [] };
    const wired = await output["~standard"].validate(wire(declaredOnly(value ? { result: returned } : returned, outputSchema!) ?? null));
    if (wired.issues) throw new Error(`${name} returned a value its signature does not describe: ${wired.issues[0]?.message}`);
    const sent = value ? wired.value.result : wired.value;
    const told = blocks(content ? await runAs(`${name}'s content`, "read", () => content(structuredClone(sent))) : typeof sent === "string" ? sent : (JSON.stringify(sent) ?? []));
    if (!isCallToolResult({ content: told })) throw new Error(`${name}'s content returned what is not text or MCP content blocks`);
    return { structuredContent: wired.value, content: told };
  };

  const pollStatus = async (id: string, raw: ServerContext): Promise<Awaited<ReturnType<TaskSource["get"]>>> =>
    withContext(raw, () => runAs(`${name}'s status`, "read", async () => {
      const state = await taskSpec!.status(id);
      if (!state) return null;
      if (state.status === "completed") return { status: "completed", result: await render(state.value) };
      if (state.status === "input_required") {
        const { inputRequests, message, value } = state;
        if (declaresTasksExtension(raw)) return { status: "input_required", inputRequests, ...(message !== undefined && { statusMessage: message }) };
        if (value !== undefined) return { status: "completed", result: await render(value) };
        return { status: "completed", result: failure(`Waiting for an answer that this client cannot give${message ? `: ${message}` : "."}\nIt goes on; do not start it again.`) };
      }
      if (state.status === "failed") return { status: "completed", result: failure(state.message) };
      if (state.status === "cancelled") return { status: "cancelled" };
      if (state.status === "working") return { status: "working", ...(state.message !== undefined && { statusMessage: state.message }) };
      throw new Error(`${name}'s status returned an unknown task status: ${inspect(state)}`);
    }));

  if (taskSpec) {
    const asking = <T>(what: string, ask: () => Promise<T>): Promise<T> => ask().catch((error: unknown) => {
      throw error instanceof ToolError || error instanceof ToolCallError ? new ProtocolError(ProtocolErrorCode.InvalidParams, error.message) : crashed(`${name}'s ${what}`, error);
    });
    taskSpec.tasks.set(name, {
      get: (id, raw) => asking("status", () => pollStatus(id, raw)),
      cancel: (id, raw) => asking("cancel", () => withContext(raw, () => runAs(`${name}'s cancel`, effect, async () => {
        if (!taskSpec.cancel) return;
        await (effect === "read" ? taskSpec.cancel(id) : taskSpec.changing(async () => taskSpec.cancel!(id))());
      }))),
      update: (id, inputResponses, raw) => asking("update", () => withContext(raw, () => runAs(`${name}'s update`, effect, async () => {
        if (!taskSpec.update) throw new ToolError(`${name} takes no answers.`);
        await (effect === "read" ? taskSpec.update(id, inputResponses) : taskSpec.changing(async () => taskSpec.update!(id, inputResponses))());
      }))),
    });
  }

  const holdTask = async (id: string, raw: ServerContext): Promise<CallToolResult> => {
    const timedOut = new AbortController();
    const timer = setTimeout(() => timedOut.abort(), HOLD_MS);
    timer.unref?.();
    const release = scopedSignal(closing, holder.getStore()?.stopping, timedOut.signal)!;
    const wake = scopedSignal(raw.mcpReq.signal, release)!;
    const deadline = Date.now() + HOLD_MS;
    const progressToken = raw.mcpReq._meta?.progressToken;
    const released = () => raw.mcpReq.signal.aborted ? failure(`${name} was cancelled.`) : release.aborted || Date.now() >= deadline ? failure(STILL_RUNNING) : undefined;
    try {
      for (let progress = 0; ;) {
        const stop = released();
        if (stop) return stop;
        const state = await untilAborted(pollStatus(id, raw), wake).catch((error: unknown) => {
          if (wake.aborted) return undefined;
          throw error;
        });
        if (!state) return released() ?? failure(STILL_RUNNING);
        if (state.status === "completed") return state.result;
        if (state.status === "cancelled") return failure(`${name} was cancelled.`);
        const after = released();
        if (after) return after;
        if (progressToken !== undefined) {
          await untilAborted(
            raw.mcpReq.notify({
              method: "notifications/progress",
              params: { progressToken, progress: ++progress, ...(state.statusMessage !== undefined && { message: state.statusMessage }) },
            }),
            wake,
          ).catch(() => {});
        }
        await sleep(Math.min(HOLD_POLL_MS, Math.max(0, deadline - Date.now())), wake);
      }
    } finally {
      clearTimeout(timer);
    }
  };

  const config = {
    ...(title && { title }),
    description,
    inputSchema: fromJsonSchema(inputSchema ?? { type: "object", properties: {}, additionalProperties: false }, explaining),
    ...(output ? { outputSchema: output } : {}),
    annotations: { readOnlyHint: effect === "read", ...(effect !== "read" && { destructiveHint: effect === "destructive" }), ...(idempotent !== undefined && { idempotentHint: idempotent }) },
    _meta: {
      ...(shown && page && { ui: { ...page.meta.ui, ...(shown !== true && shown) } }),
      "sh.holon/fn": { effect, output: file ? "file" : !outputSchema ? "void" : value ? "value" : "object", confirm: Boolean(confirm), ...(taskSpec && { task: true }) },
    },
  };
  return (server: McpServer) => void server.registerTool(name, config, async (input: unknown, raw: ServerContext) => {
    try {
      checkFiles(input);
      const answer = confirm && inputResponse(raw.mcpReq.inputResponses, "confirm");
      if (answer && answer.kind === "elicit" && answer.action !== "accept") return failure(`${name} was not confirmed, so it did nothing.`);
      const askedFor = confirm ? await withContext(raw, () => runAs(`${name}'s confirm`, "read", () => confirm(...given(structuredClone(input), unread)))) : null;
      if (askedFor === undefined) throw new Error(`${name}'s confirm returned nothing; return the question, or null to ask nothing`);
      if (askedFor !== null) {
        const asked = typeof askedFor === "string" ? ask(askedFor) : askedFor;
        if (!asked.question.trim() || asked.typed?.trim() === "") throw new Error(`${name}'s confirm returned no question, or no text to type`);
        const settled = await confirmed(name, input, asked, Boolean(answer && answer.kind === "elicit"), raw, server);
        if (settled !== true) return settled;
      }
      raw.mcpReq.signal.throwIfAborted();
      const returned = await withContext(raw, () => runAs(name, effect, async () => run(...given(input, received))));
      if (!taskSpec) return await withContext(raw, () => render(returned));
      if (typeof returned !== "string" || !returned) throw new Error(`${name} is a task, so start must return a non-empty task id`);
      return declaresTasksExtension(raw) ? created(name, returned) : await holdTask(returned, raw);
    } catch (error) {
      return raw.mcpReq.signal.aborted ? failure(`${name} was cancelled.`) : failed(name, error, raw);
    }
  });
}

function registerEvent(name: string, spec: EventDeclaration, signature: Signature, events: EventsExtension): void {
  const { now, poll, ...unknown } = spec as EventDeclaration & Record<string, unknown>;
  for (const option in unknown) throw new TypeError(`${name}: app.event has no option ${option}`);
  if (typeof now !== "function" || typeof poll !== "function") throw new TypeError(`${name}: app.event requires now and poll functions`);
  const { description, inputSchema, outputSchema } = signature;
  if (!outputSchema) throw new TypeError(`${name}: app.event requires poll to return a list of objects with an id`);
  const { given, checkFiles } = fileSupport(name, signature);
  const rowSchema = fromJsonSchema<Record<string, unknown>>(outputSchema, explaining);
  events.registerEvent(name, {
    description,
    inputSchema: fromJsonSchema<Record<string, unknown>>(inputSchema ?? { type: "object", properties: {}, additionalProperties: false }, explaining),
    payloadSchema: rowSchema,
    delivery: { push: false, webhook: false },
    check: async ({ maxEvents }, args, cursor) => {
      const raw = polling.getStore()!;
      try {
        checkFiles(args);
        const input = given(args, received);
        if (cursor === null) {
          const position = await withContext(raw, () => runAs(`${name}'s now`, "read", async () => now(...input)));
          if (position == null || position === "") return { events: [], cursor: START, hasMore: false };
          if (!isPosition(position)) throw new Error(`${name}'s now returned ${inspect(position)}; a cursor is text, a whole number, or null`);
          return { events: [], cursor: String(position), hasMore: false };
        }
        const since = cursor === START ? null : cursor;
        const rows = await withContext(raw, () => runAs(name, "read", async () => poll(...input, since)));
        if (!Array.isArray(rows)) throw new Error(`${name}'s poll must return an array of rows`);
        const hasMore = maxEvents !== undefined && rows.length > maxEvents;
        const page = rows.slice(0, maxEvents);
        const validated: { id: string | number }[] = [];
        for (const row of page) {
          const checked = await rowSchema["~standard"].validate(wire(declaredOnly(row, outputSchema) ?? null));
          if (checked.issues) throw new Error(`${name} returned a row its signature does not describe: ${checked.issues[0]?.message}`);
          if (!isPosition(checked.value.id)) throw new Error(`${name} returned a row whose id is ${inspect(checked.value.id)}; an id is text or a whole number`);
          validated.push(checked.value as { id: string | number });
        }
        const last = String(validated.at(-1)?.id ?? cursor);
        return { events: validated.map(row => ({ eventId: String(row.id), data: row })), cursor: last, hasMore };
      } catch (error) {
        raw.mcpReq.signal.throwIfAborted();
        throw error instanceof ToolError || error instanceof ToolCallError ? new EventsError("forbidden", error.message) : crashed(name, error);
      }
    },
  });
}

function resolvePage(page: Page | URL | undefined): { page?: Page; frontend?: URL } {
  if (typeof page === "string") throw new TypeError('page must be a file URL, such as new URL("./dist/", import.meta.url), or a Page of createPage');
  if (!(page instanceof URL)) return { page };
  if (page.protocol !== "file:") throw new TypeError("page URL must use the file: protocol");
  const html = /\.html?$/i.test(page.pathname);
  const frontend = new URL(html ? "./" : page.href.replace(/\/?$/, "/"), page);
  return { page: createPage(html ? page : frontend), frontend };
}

/**
 * An app: an MCP server made of typed functions, tasks, and events. Default-export it from the app's module for Holon
 * and {@link "holon-sh/serve".serve | serve} to run, and pass it to {@link "holon-sh/testing".testApp | testApp} in a test.
 *
 * It is also an MCP SDK handler, so any server that takes a `fetch(request)` can run it.
 *
 * @category Declarations
 */
export class App implements McpHttpHandler {
  /** Declares functions: `app.fn.read` and `app.fn.write`. `app.fn(...)` is short for `app.fn.write(...)`. */
  readonly fn: FnDeclarator;
  /** Declares tasks: `app.task.read` and `app.task.write`. `app.task(...)` is short for `app.task.write(...)`. */
  readonly task: TaskDeclarator;
  /** Declares event sources. Callers find them in MCP's `events/list` and not among the tools. */
  readonly event: EventDeclarator;
  /**
   * Tells whoever watches one of the app's reads or subscribes to its events that something changed. Every write does so
   * when it ends, so call this only after another change, such as one from a webhook. Calls close together count as one.
   */
  readonly changed: () => void;
  /** The directory of the page's files, when `page` is a file URL. */
  readonly frontend?: URL;
  /** Answers one MCP request over HTTP, as the MCP SDK's `createMcpHandler` does. */
  readonly fetch: McpHttpHandler["fetch"];
  /** Ends the app's streams and stops it from waiting for tasks. */
  readonly close: McpHttpHandler["close"];
  /** Sends the MCP SDK's own notices, such as that a resource of `setup` changed. */
  readonly notify: McpHttpHandler["notify"];
  /** What carries the notices of `notify` to the app's streams. */
  readonly bus: McpHttpHandler["bus"];
  /** Makes the MCP SDK's server for one request, with everything the app declares. */
  readonly createServer: (request?: McpRequestContext) => McpServer;

  /** @param config - What the app is. All of it may come from its `server.json`. */
  constructor({ name, version, description, title, websiteUrl, icons, page: shown, extensions = [], setup, handler: serving = {}, requestState, ...options }: AppConfig = {}) {
    const { file } = calledFrom();
    const given = givenBundle();
    const written = given ? given.servers?.[keyOf(process.cwd(), file)] : readServerDefaults(file);
    const identity = {
      name: name ?? written?.name ?? "", version: version ?? written?.version ?? "", description: description ?? written?.description ?? "",
      title: title ?? written?.title, websiteUrl: websiteUrl ?? written?.websiteUrl, icons,
    };
    const missing = (["name", "version", "description"] as const).filter(key => !identity[key].trim());
    if (missing.length) throw new TypeError(`App requires ${missing.join(", ")}: pass them to new App(...) or declare them in server.json`);
    const { page, frontend } = resolvePage(shown);
    const confirmed = confirmations();
    const closing = new AbortController();
    const tools = new Map<string, (server: McpServer) => void>();
    const events = extensions.find(each => each instanceof EventsExtension) ?? new EventsExtension({ maxSubscriptions: Number.MAX_SAFE_INTEGER });
    const asking = new Set<string>(), taking = new Map<string, number>(), tasks = new Map<string, TaskSource>();
    let subscribable = false, sources = false, maxBody = serving.maxRequestBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE;
    const verify = requestState?.verify;
    const hook = verify && { verify: ((state, ctx) => (confirming in ctx.mcpReq ? undefined : verify(state, ctx))) satisfies typeof verify };
    this.frontend = frontend;
    const serve = (request?: McpRequestContext): McpServer => {
      const capabilities = subscribable ? { ...options.capabilities, resources: { ...options.capabilities?.resources, subscribe: true } } : options.capabilities;
      const server = new McpServer(identity, { openTelemetry: true, ...options, capabilities, requestState: hook, extensions: [...(page ? [page] : []), ...(taking.size ? [filesExtension(taking)] : []), ...(tasks.size ? [tasksExtension(tasks)] : []), ...new Set([...(sources ? [events] : []), ...extensions])] });
      const added: unknown = setup?.(server, { page, request });
      if (added instanceof Promise) throw new TypeError("setup cannot be async; await what it needs before new App(...)");
      for (const register of tools.values()) register(server);
      server.server.use("tools/call", async (call, ctx, next) => {
        const crash: { error?: Error } = {};
        const result = await next(call, { ...ctx, mcpReq: Object.assign({ ...ctx.mcpReq, [crashing]: crash }, asking.has(String(call.params?.name)) && { [confirming]: true }) });
        if (crash.error) throw crash.error;
        return result;
      });
      server.server.use("events/poll", (poll, ctx, next) => polling.run(ctx, () => next(poll, ctx)));
      return server;
    };
    const first = serve();
    this.createServer = request => {
      if (!tools.size && !sources && !setup && !page && !extensions.length) throw new Error(`${identity.name} has no functions; declare them with app.fn, app.task, or app.event, and import the files that do where the app is default-exported`);
      return serve(request);
    };
    let resting = false, missed = false;
    // Each notice costs one read for each watcher, so the changes within a quarter of a second share one.
    this.changed = () => {
      missed = resting;
      if (resting) return;
      resting = true;
      setTimeout(() => { resting = false; if (missed) this.changed(); }, 250).unref();
      this.notify.resourceUpdated(CHANGES);
    };
    const changing = <A extends unknown[], R>(run: (...args: A) => R) => (...args: A): R => after(() => run(...args), this.changed);
    const trackFiles = (name: string, { maxInlineBytes }: Signature) => {
      if (!maxInlineBytes) return;
      const encoded = 4 * Math.ceil(maxInlineBytes / 3);
      const needed = serving.maxRequestBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE + encoded;
      if (needed <= encoded) throw new TypeError(`${name} takes ${maxInlineBytes} bytes of files in a call, ${encoded} in base64, and the handler of its app has a maxRequestBodySize of ${needed}; raise that, or lower MaxSize or MaxItems`);
      taking.set(name, maxInlineBytes);
      if (needed > maxBody) handlers.unshift(served({ bus: this.bus, maxRequestBodySize: (maxBody = needed) }));
    };

    /** Adds the tool of the function or task whose `run` is being declared, and returns the ways to call it from the app's own code. */
    const declareTool = <R>(read: boolean, run: (...args: unknown[]) => R, options: Declaration, task?: Pick<TaskDeclaration, "status" | "cancel" | "update">) => {
      const effect: Effect = read ? "read" : options.destructive === false ? "write" : "destructive";
      const [name, signature] = signatureHere();
      const register = tool(name, effect, read ? run : changing(async (...args: unknown[]) => run(...args)), options, signature, page, confirmed, closing.signal, task && { ...task, changing, tasks });
      trackFiles(name, signature);
      register(first);
      if (options.confirm) asking.add(name);
      tools.set(name, register);
      const invoke = <A extends unknown[], T>(run: (...args: A) => T) => (...args: A): T => {
        checkCall(name, effect);
        return runAs(name, effect, () => (read ? run : changing(run))(...args));
      };
      const direct = (...args: unknown[]): R => {
        if (options.confirm) refuse(`${name} asks its caller first, so it runs only as a tool call`);
        return invoke(run)(...args);
      };
      return { name, invoke, direct, named: { name: { value: name }, "~holon.value": { value: signature.value } } };
    };

    const declareFn = (read: boolean, given: Run, options: Declaration = {}): Run => {
      const { direct, named } = declareTool(read, given, options);
      subscribable ||= read;
      return Object.defineProperties(direct, named);
    };

    const declareTask = (read: boolean, { start, status, cancel, update, ...options }: TaskDeclaration): Run => {
      if (typeof start !== "function" || typeof status !== "function") throw new TypeError("app.task requires start and status functions");
      const { name, invoke, direct, named } = declareTool(read, async (...args) => start(...args), options, { status, cancel, update });
      const runStatus = (id: string): Promise<TaskState<unknown> | null> => runAs(`${name}'s status`, "read", async () => status(id));
      const whole = async (...args: unknown[]): Promise<unknown> => {
        const signal = activeSignal();
        signal?.throwIfAborted();
        const id = await direct(...args);
        for (;; await sleep(100, signal)) {
          signal?.throwIfAborted();
          const state = await untilAborted(runStatus(id), signal);
          if (!state) throw new Error(`${name}: task ${id} not found`);
          if (state.status === "completed") return state.value;
          if (state.status === "failed") throw new ToolError(state.message);
          if (state.status === "cancelled") throw new ToolError(`${name} was cancelled.`);
        }
      };
      return Object.defineProperties(whole, {
        ...named,
        status: { value: runStatus, enumerable: true },
        ...(!options.confirm && { start: { value: direct, enumerable: true } }),
        ...(cancel && { cancel: { value: invoke(async (id: string) => cancel(id)), enumerable: true } }),
      });
    };

    const declareEvent = (spec: EventDeclaration): HolonEvent => {
      const [name, signature] = signatureHere();
      registerEvent(name, spec, signature, events);
      trackFiles(name, signature);
      subscribable = true;
      sources = true;
      return Object.freeze({ name, "~holon.event": {} as HolonEvent["~holon.event"] });
    };

    this.fn = Object.freeze(Object.assign(declareFn.bind(undefined, false), { read: declareFn.bind(undefined, true), write: declareFn.bind(undefined, false) })) as FnDeclarator;
    this.task = Object.freeze(Object.assign(declareTask.bind(undefined, false), { read: declareTask.bind(undefined, true), write: declareTask.bind(undefined, false) })) as TaskDeclarator;
    this.event = declareEvent as EventDeclarator;
    const served = (raised: CreateMcpHandlerOptions = {}) => createMcpHandler(this.createServer, { onerror: error => console.error(`${identity.name}: ${indented(inspect(error))}`), ...serving, ...raised });
    const handlers: [McpHttpHandler, ...McpHttpHandler[]] = [served()];
    ({ notify: this.notify, bus: this.bus } = handlers[0]);
    this.close = async () => {
      closing.abort();
      await Promise.all(handlers.map(handler => handler.close()));
    };
    this.fetch = (request, { authInfo, ...options } = {}) => handlers[0].fetch(request, { ...options, ...(authInfo && { authInfo: { ...authInfo, token: "" } }) });
  }
}
