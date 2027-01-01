/**
 * What an app's server imports: {@link App}, on which it declares its functions, tasks and events, {@link context},
 * which says who is calling, and the types that limit what a function takes.
 *
 * ```ts
 * import { App, FnError, ask, type MaxLength } from "holon-sh";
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
 *     if (!cents) throw new FnError(`${item} is not on sale.`);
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
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getCallSites, inspect, isDeepStrictEqual } from "node:util";
import { createMcpHandler, createRequestStateCodec, DEFAULT_MAX_REQUEST_BODY_SIZE, fromJsonSchema, inputRequired as requireInput, inputResponse, isCallToolResult, McpServer } from "@modelcontextprotocol/server";
import type { CallToolResult, ContentBlock, CreateMcpHandlerOptions, ElicitRequestFormParams, Implementation, InputRequiredResult, JSONObject, JsonSchemaType, JsonSchemaValidator, jsonSchemaValidator, McpHttpHandler, McpRequestContext, McpServerOptions, RequestStateCodec, ServerContext, ServerExtension } from "@modelcontextprotocol/server";
import { EventsError, EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { declaresTasksExtension } from "@modelcontextprotocol/server/ext/tasks";
import { context, getContext, withContext, type AddressClaims, type Caller, type Context, type IdentityClaims, type Principal, type RequestContext } from "./context.js";
import { embedded, filesExtension, received, refusal, unread } from "./ext/files.server.js";
import { downloads, type FileInput, type FileRules } from "./ext/files.shared.js";
import { tasksExtension } from "./ext/tasks.server.js";
import { classify, failure, fnErrorData, safeInspect, wire } from "./failures.js";
import { refuse, type Effect } from "./holder.js";
import { checkTaskId, inputRequired, Jobs, keyOf as questionKey, newTaskId, shows, type Asked, type Awaitable, type Job, type Offered, type TaskFn, type TaskId, type TaskState, type Waits } from "./jobs.js";
import { createPage, type Page } from "./page.js";
import { CallError, CHANGES, FnError, isRecord, type Constraint } from "./protocol.js";
import { derive, findUp, hashOf, keyOf, TASK_ID, type DerivedBundle } from "./signatures.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";

export { CallError, context, downloads, FnError, getContext, inputRequired, newTaskId };
export type { AddressClaims, Caller, Context, IdentityClaims, Principal, RequestContext, TaskFn, TaskId, TaskState, Waits };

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
 * An outbound TCP destination an app may reach, which {@link AppConfig} takes and a `bind` function returns under `egress`.
 *
 * @category Bindings
 */
export interface EgressDestination { host: string; ports: number[] }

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
 * A function declared with `app.fn`, or a task declared with `app.task`, as {@link "holon-sh/testing".TestApp.call | testApp} takes it.
 *
 * @category Types of declarations
 */
export interface HolonFn<In = unknown, Out = unknown, E extends Effect = Effect> {
  /** The name of its tool. */
  readonly name: string;
  readonly "~holon.fn": { readonly input: In; readonly output: Out; readonly effect: E };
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
type FunctionInput<F> = F extends (...args: infer P) => unknown ? (Required<P> extends [] ? undefined : P[0]) : never;
type FunctionOutput<F> = F extends (...args: never[]) => infer R ? Awaited<R> : never;
type Asks = Awaitable<string | Question | null>;
type ConfirmCallback<F> = [FunctionInput<F>] extends [undefined] ? () => Asks : (input: NoInfer<FunctionInput<F>>) => Asks;
type Content<T> = (output: Sent<NoInfer<T>>) => [T] extends [string | void | undefined | File] ? never : Awaitable<string | ContentBlock[]>;

/**
 * What a caller gets of a function's result: a `Date` as its ISO string, constrained types as plain ones, and a file as
 * a `File`.
 *
 * @category Types of declarations
 */
export type Sent<T> =
  T extends TaskId ? string :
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
   * Whether the function may delete or overwrite something. Clients may ask the person first, and `holon check` refuses a
   * function that is not itself destructive and calls it.
   *
   * @defaultValue `true`
   */
  destructive?: D;
  /** Whether calling the function again with the same input changes nothing more. */
  idempotent?: boolean;
}
type Writes<D extends boolean> = [D] extends [false] ? "write" : "destructive";
type Declared<F, E extends Effect> = HolonFn<FunctionInput<F>, FunctionOutput<F>, E>;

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
 * What a function throws reaches its caller only as a {@link FnError}. Any other error goes to the app's logs, and the
 * caller gets a reference to look it up by.
 *
 * @category Declarations
 */
export interface FnDeclarator extends WriteFn {
  /**
   * Declares a function that changes nothing. Callers can also watch it, which gives them its answer again whenever that
   * changes. `holon check` refuses a read that calls a write of the app, or of another app.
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
 * export or an agent's run. Wrap the function that starts the work. It returns the job at once, and `get` finds that job
 * again:
 *
 * ```ts
 * interface Run { run_id: TaskId; workflow: string; state: TaskState; shipped?: boolean }
 *
 * /** Look at a run. *\/
 * export const get_run = app.fn.read(({ run_id }: { run_id: TaskId }): Promise<Run | null> => findRun(run_id));
 *
 * /** Run a workflow once a person approves it. *\/
 * export const run_workflow = app.task(
 *   app.fn.write(async ({ workflow }: { workflow: string }): Promise<Run> => {
 *     const run = { run_id: newTaskId(), workflow, state: inputRequired("Ship it?") };
 *     await saveRun(run);
 *     return run;
 *   }),
 *   { get: get_run },
 * );
 *
 * /** Answer a run that waits. *\/
 * export const answer_run = run_workflow.update((run, { ship }: { ship: boolean }) =>
 *   saveRun({ ...run, shipped: ship, state: { status: "completed" } }));
 *
 * /** Cancel a run. *\/
 * export const cancel_run = run_workflow.cancel(run => saveRun({ ...run, state: { status: "cancelled" } }));
 * ```
 *
 * A client that knows MCP's tasks starts `run_workflow`, and the SDK answers its `tasks/get` with `get_run`, its
 * `tasks/update` with `answer_run` and its `tasks/cancel` with `cancel_run`. Any other client gets the job, and calls the
 * same functions by their names.
 *
 * The work is the app's own. Neither Holon nor this package keeps a record of it, starts it again after a deploy, or
 * ends it, so keep what must survive in a database. Two calls may change a job at once: save only where its `state` is
 * still the one that the function got.
 *
 * A task belongs to the caller that started it. For a job that several people share, declare ordinary functions.
 *
 * @category Declarations
 */
export interface TaskDeclarator {
  /**
   * Declares a task on the function that starts its work.
   *
   * @param start An `app.fn(...)` or `app.fn.read(...)`, written here, that returns the job.
   * @param options `get` is the `app.fn.read` that returns a job by its {@link TaskId}, or `null` when there is none. A job
   * has that id, under the same name, and `state`, a {@link TaskState}. Tasks with the same `get` share their `update`,
   * `cancel` and `result`.
   * @returns The function, with the ways to declare those that belong to the task.
   */
  <F, Id extends Record<string, TaskId>, Job extends Id & { state: TaskState }, E extends Effect>(start: F & HolonFn<unknown, Job, E>, options: { get: HolonFn<Id, NoInfer<Job> | null, "read"> }): F & TaskFn<Job, Id, E>;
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
  event?: boolean;
  inputSchema?: JsonSchemaType;
  outputSchema?: JsonSchemaType;
  maxInlineBytes?: number;
  value?: boolean;
  file?: boolean;
  /** The argument that a person answers, and MCP's form for it. With `whole`, the form's fields make up the argument. */
  answer?: { name: string; whole: boolean; form: ElicitRequestFormParams["requestedSchema"] };
}

/**
 * The signatures of one file's declarations, by name, in source order.
 *
 * @category Types of declarations
 */
export type Signatures = Readonly<Record<string, Signature>>;

/**
 * What an app is and needs, and what its MCP server offers besides functions:
 *
 * - `name`, `version`, `description`, `title`, `websiteUrl`: what callers see of the app.
 * - `icons`: pictures of the app, as `{ src, mimeType, sizes }`.
 * - `instructions`: what an agent should know before it uses any of the app's functions.
 * - every other option of the MCP SDK's
 *   [`McpServer`](https://ts.sdk.modelcontextprotocol.io/v2/api/@modelcontextprotocol/server/server/mcp.html#mcpserveroptions).
 *
 * ```ts
 * const app = new App({
 *   name: "com.example/shop", version: "0.1.0", description: "A shop",
 *   instructions: "Prices are in cents.",
 *   page: new URL("./dist/", import.meta.url),
 *   settings: [{ name: "PAYMENTS_KEY", description: "The key of the payments API.", isRequired: true, isSecret: true }],
 *   egress: [{ host: "api.payments.example", ports: [443] }],
 * });
 * ```
 *
 * @category Declarations
 */
export interface AppConfig extends Implementation, McpServerOptions {
  description: string;
  /** The environment variables that the app reads, for whoever runs it to set. */
  settings?: { name: string; description?: string; isRequired?: boolean; isSecret?: boolean; default?: string }[];
  /**
   * The destinations that the app may reach. `{NAME}` in a host stands for a setting that is not secret. Without `egress`
   * the app may reach any public host, and with `[]` none.
   */
  egress?: EgressDestination[];
  /**
   * The apps that this one calls, by the name that `#holon-sh` gives their clients: `{}` for an app of the project or the
   * installation, a `name` and `version` of the MCP Registry, or the `url` of an MCP server. One with `mayAct` may make
   * calls for this app.
   */
  requires?: Record<string, { name?: string; version?: string; registry?: string; url?: string; mayAct?: boolean }>;
  /** The names of the apps whose `bind` gives this one its credentials and egress. */
  bindings?: string[];
  /** The well-known URIs that the app answers itself, such as `oauth-protected-resource`, when it is mounted at `/`. */
  wellKnown?: string[];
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
type Declaration = WriteOptions<unknown, boolean> & { confirm?: (...args: unknown[]) => Asks };
type EventDeclaration = {
  now: (...args: unknown[]) => Awaitable<string | number | null>;
  poll: (...args: unknown[]) => Awaitable<unknown[]>;
};

const START = "start";

const SERVER_OPTIONS = {
  supportedProtocolVersions: true, enforceStrictCapabilities: true, debouncedNotificationMethods: true, openTelemetry: true,
  capabilities: true, instructions: true, jsonSchemaValidator: true, cacheHints: true, inputRequired: true, requestState: true,
  extensions: true, logger: true, maxToolInputElements: true,
} satisfies Record<keyof McpServerOptions, true>;

const frozen = new Map<string, { text: string; signatures: Signatures }>();
const placesOf = new WeakMap<Signatures, (string | undefined)[]>();

function signaturesOf(file: string): Signatures {
  const given: DerivedBundle | undefined = Reflect.get(globalThis, Symbol.for("holon.signatures"));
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
  const { scriptName = "", lineNumber, columnNumber } = getCallSites({ sourceMap: false }).find(({ scriptName }) => scriptName && scriptName !== import.meta.url) ?? {};
  const file = scriptName.startsWith("file:") ? fileURLToPath(scriptName) : scriptName;
  const line = columnNumber ? `${lineNumber}:${columnNumber}` : undefined;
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
  return async (name: string, input: unknown, { question, typed }: Question, accepted: boolean, raw: ServerContext, server: McpServer) => {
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
    if (!shows("form", raw, server)) return failure(`${name} asks its caller to confirm first, which this client cannot do.`);
    return requireInput({
      inputRequests: { confirm: requireInput.elicit({ message: question, requestedSchema: { type: "object", properties: typed === undefined ? {} : { confirmation: { type: "string", title: `Type ${typed} to confirm` } }, ...(typed !== undefined && { required: ["confirmation"] }) } }) },
      requestState: await codec.mint(current, raw),
    });
  };
}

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

/** Replaces each part of a value whose schema has the keyword `mark` with what `take` returns for it. */
function replaced(value: unknown, schema: JsonSchemaType, mark: string, take: (part: unknown, rules: unknown) => unknown, defs: JsonSchemaType["$defs"] = schema.$defs): unknown {
  const within = (member: unknown, held: JsonSchemaType | boolean | undefined) => (typeof held === "object" ? replaced(member, held, mark, take, defs) : member);
  if (schema.$ref) return within(value, deref(schema, defs));
  if (schema.anyOf) return within(value, schema.anyOf.find(branch => typeof branch === "object" && checkOf(branch, defs)(value).valid));
  if (mark in schema) return take(value, schema[mark as keyof JsonSchemaType]);
  if (Array.isArray(value)) return value.map(item => within(item, schema.items));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, within(member, propOf(schema, key))]));
}

/** A schema as callers see it, who don't need to know which strings are the ids of tasks. */
const listed = <S extends JsonSchemaType | undefined>(schema: S): S => schema && JSON.parse(JSON.stringify(schema, (key, held) => (key === TASK_ID ? undefined : held)));

const NOTHING: JsonSchemaType = { type: "object", properties: { result: { type: "null" } }, required: ["result"] };

const blocks = (value: string | ContentBlock[]): ContentBlock[] => (typeof value === "string" ? [{ type: "text", text: value }] : value);

const isPosition = (id: unknown): boolean => (typeof id === "string" ? id !== "" : Number.isSafeInteger(id));

function takes(name: string, { inputSchema, maxInlineBytes }: Signature) {
  const taking = maxInlineBytes ? inputSchema : undefined;
  const naming = JSON.stringify(inputSchema)?.includes(`"${TASK_ID}"`) ? inputSchema : undefined;
  const given = (arg: unknown, take: (file: FileInput) => File) => (inputSchema ? [taking ? replaced(arg, taking, "x-mcp-file", file => take(file as FileInput)) : arg] : []);
  const check = (input: unknown) => {
    if (naming) replaced(input, naming, TASK_ID, id => checkTaskId(id as string));
    if (!taking) return;
    const files: [FileInput, FileRules][] = [];
    replaced(input, taking, "x-mcp-file", (...each) => files.push(each as [FileInput, FileRules]));
    const refused = refusal(files);
    if (refused) throw new FnError(`${name} did nothing: ${refused}.`);
  };
  return { given, check, schema: fromJsonSchema<Record<string, unknown>>(listed(inputSchema) ?? { type: "object", properties: {}, additionalProperties: false }, explaining) };
}

/** Calls `run`, and `changed` once it has ended, however it ends, unless it is a read. */
function telling<T>(effect: Effect, run: () => T, changed: () => void): T {
  if (effect === "read") return run();
  let returned: T | undefined;
  try {
    returned = run();
    return (returned instanceof Promise ? returned.finally(changed) : returned) as T;
  } finally {
    if (!(returned instanceof Promise)) changed();
  }
}

/** What makes a tool. */
interface Made {
  readonly name: string;
  readonly effect: Effect;
  readonly run: Run;
  readonly options: Declaration;
  readonly signature: Signature;
  readonly jobs?: Jobs;
  /** Turns the result of a function that returns a job into what its caller gets. */
  readonly told?: (job: Job, result: CallToolResult) => Awaitable<CallToolResult>;
  /** Puts the question that the job asks to the person, where the client can show a form. The agent can't answer it then. */
  readonly answering?: (input: unknown, raw: ServerContext) => Promise<CallToolResult | InputRequiredResult>;
}

function tool({ name, effect, run, options, signature, jobs, told, answering }: Made, page: Page | undefined, confirmed: ReturnType<typeof confirmations>, changed: () => void): Offered {
  const { title, content, destructive, idempotent, confirm, page: shown, ...unknown } = options;
  const bad = [...Object.keys(unknown), ...(effect === "read" ? (["destructive", "idempotent", "confirm"] as const).filter(k => options[k] !== undefined) : [])];
  if (bad.length) throw new TypeError(`${name}: app.fn.${effect === "read" ? "read" : "write"} has no option ${bad[0]}`);
  const { description, value, file } = signature;
  const outputSchema = listed(signature.outputSchema);
  if (shown && !page) throw new TypeError(`${name} uses page, but its app has none; give new App a page`);
  const { given, check, schema } = takes(name, signature);
  const output = file ? undefined : fromJsonSchema<Record<string, unknown>>(outputSchema ?? NOTHING, explaining);
  const render = async (returned: unknown): Promise<CallToolResult> => {
    if (file) return embedded(returned as File);
    if (!outputSchema) return { structuredContent: { result: null }, content: [] };
    const wired = await output!["~standard"].validate(wire(declaredOnly(value ? { result: returned } : returned, outputSchema) ?? null));
    if (wired.issues) throw new Error(`${name} returned a value its signature does not describe: ${wired.issues[0]?.message}`);
    const sent = value ? wired.value.result : wired.value;
    const said = blocks(content ? await content(structuredClone(sent)) : typeof sent === "string" ? sent : (JSON.stringify(sent) ?? []));
    if (!isCallToolResult({ content: said })) throw new Error(`${name}'s content returned what is not text or MCP content blocks`);
    return { structuredContent: wired.value, content: said };
  };
  const answer = async (input: unknown, ...found: Job[]): Promise<CallToolResult> => {
    context().signal.throwIfAborted();
    const args = [...given(input, received), ...found];
    const returned = await telling(effect, async () => run(...args), changed);
    const result = await render(returned);
    return told ? told(returned as Job, result) : result;
  };
  const checked = async (input: unknown): Promise<unknown> => {
    const read = await schema["~standard"].validate(input);
    if (read.issues) throw new FnError(`Input validation error: Invalid arguments for tool ${name}: ${read.issues[0]?.message}`);
    check(read.value);
    return read.value;
  };

  const config = {
    ...(title && { title }),
    description,
    inputSchema: answering ? { "~standard": { ...schema["~standard"], validate: (value: unknown) => ({ value }) } } : schema,
    ...(output ? { outputSchema: output } : {}),
    annotations: { readOnlyHint: effect === "read", ...(effect !== "read" && { destructiveHint: effect === "destructive" }), ...(idempotent !== undefined && { idempotentHint: idempotent }) },
    ...(shown && page && { _meta: { ui: { ...page.meta.ui, ...(shown !== true && shown) } } }),
  };
  const register = (server: McpServer) => void server.registerTool(name, config, (input: unknown, raw: ServerContext) => withContext(raw, async () => {
    try {
      if (answering) return shows("form", raw, server) ? await answering(input, raw) : await answer(await checked(input));
      check(input);
      const confirming = confirm && inputResponse(raw.mcpReq.inputResponses, "confirm");
      if (confirming && confirming.kind === "elicit" && confirming.action !== "accept") return failure(`${name} was not confirmed, so it did nothing.`);
      const askedFor = confirm ? await withContext(raw, () => confirm(...given(structuredClone(input), unread))) : null;
      if (askedFor === undefined) throw new Error(`${name}'s confirm returned nothing; return the question, or null to ask nothing`);
      if (askedFor !== null) {
        const asked = typeof askedFor === "string" ? ask(askedFor) : askedFor;
        if (!asked.question.trim() || asked.typed?.trim() === "") throw new Error(`${name}'s confirm returned no question, or no text to type`);
        const settled = await confirmed(name, input, asked, Boolean(confirming && confirming.kind === "elicit"), raw, server);
        if (settled !== true) return settled;
      }
      return await answer(input);
    } catch (error) {
      const outcome = classify(name, error, raw.mcpReq.signal);
      if (outcome.kind === "refusal") return failure(outcome.message, outcome.data);
      if (outcome.kind === "crash") Reflect.get(raw.mcpReq, crashing).error = outcome.error;
      return failure(outcome.error.message);
    }
  }));
  return { name, signature, jobs, render, call: async (input, job) => answer(await checked(input), job), register };
}

function registerEvent(name: string, spec: EventDeclaration, signature: Signature, events: EventsExtension): void {
  const { now, poll, ...unknown } = spec as EventDeclaration & Record<string, unknown>;
  for (const option in unknown) throw new TypeError(`${name}: app.event has no option ${option}`);
  const { description } = signature, outputSchema = listed(signature.outputSchema);
  if (!outputSchema) throw new TypeError(`${name}: app.event requires poll to return a list of objects with an id`);
  const { given, check, schema } = takes(name, signature);
  const rowSchema = fromJsonSchema<Record<string, unknown>>(outputSchema, explaining);
  events.registerEvent(name, {
    description,
    inputSchema: schema,
    payloadSchema: rowSchema,
    delivery: { push: false, webhook: false },
    check: async ({ maxEvents }, args, cursor) => {
      try {
        check(args);
        const input = given(args, received);
        if (cursor === null) {
          const position = await now(...input);
          if (position == null || position === "") return { events: [], cursor: START, hasMore: false };
          if (!isPosition(position)) throw new Error(`${name}'s now returned ${inspect(position)}; a cursor is text, a whole number, or null`);
          return { events: [], cursor: String(position), hasMore: false };
        }
        const since = cursor === START ? null : cursor;
        const rows = await poll(...input, since);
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
        const outcome = classify(name, error, context().signal);
        if (outcome.kind === "refusal") throw new EventsError("forbidden", outcome.message, fnErrorData(outcome.data));
        throw outcome.error;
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
  /** Declares tasks, around the function that starts their work. */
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
  /** Ends the app's streams. */
  readonly close: McpHttpHandler["close"];
  /** Sends the MCP SDK's own notices, such as that a resource of `setup` changed. */
  readonly notify: McpHttpHandler["notify"];
  /** What carries the notices of `notify` to the app's streams. */
  readonly bus: McpHttpHandler["bus"];
  /** Makes the MCP SDK's server for one request, with everything the app declares. */
  readonly createServer: (request?: McpRequestContext) => McpServer;

  /** @param config - What the app is and needs. */
  constructor({ name, version, description, title, websiteUrl, icons, settings, egress, requires, bindings, wellKnown, page: shown, extensions = [], setup, handler: serving = {}, requestState, ...options }: AppConfig) {
    const identity = { name, version, description, title, websiteUrl, icons };
    const missing = (["name", "version", "description"] as const).filter(key => !identity[key]?.trim());
    if (missing.length) throw new TypeError(`App requires ${missing.join(", ")}: pass them to new App(...)`);
    const unknown = Object.keys(options).find(key => !Object.hasOwn(SERVER_OPTIONS, key));
    if (unknown) throw new TypeError(`App has no option ${unknown}`);
    const { needs } = wire({ ...identity, instructions: options.instructions, needs: { settings, egress, requires, bindings, wellKnown } }) as { needs: JSONObject };
    const needing: ServerExtension[] = Object.keys(needs).length ? [{ id: "sh.holon/app", setup: ctx => ctx.capability(needs) }] : [];
    const { page, frontend } = resolvePage(shown);
    const confirmed = confirmations();
    const tools = new Map<string, Offered>(), declared = new WeakMap<Run, Made>(), kinds = new WeakMap<Run, Jobs>();
    const events = extensions.find(each => each instanceof EventsExtension) ?? new EventsExtension({ maxSubscriptions: Number.MAX_SAFE_INTEGER });
    const asking = new Set<string>(), taking = new Map<string, number>();
    const tasks = tasksExtension(tools);
    let subscribable = false, sources = false, tasked = false, maxBody = serving.maxRequestBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE;
    const verify = requestState?.verify;
    const hook = verify && { verify: ((state, ctx) => (confirming in ctx.mcpReq ? undefined : verify(state, ctx))) satisfies typeof verify };
    this.frontend = frontend;
    const serve = (request?: McpRequestContext): McpServer => {
      const capabilities = subscribable ? { ...options.capabilities, resources: { ...options.capabilities?.resources, subscribe: true } } : options.capabilities;
      const server = new McpServer(identity, { openTelemetry: true, ...options, capabilities, requestState: hook, extensions: [...needing, ...(page ? [page] : []), ...(taking.size ? [filesExtension(taking)] : []), ...(tasked ? [tasks] : []), ...new Set([...(sources ? [events] : []), ...extensions])] });
      const added: unknown = setup?.(server, { page, request });
      if (added instanceof Promise) throw new TypeError("setup cannot be async; await what it needs before new App(...)");
      for (const { register } of tools.values()) register(server);
      server.server.use("tools/call", async (call, ctx, next) => {
        const crash: { error?: Error } = {};
        const result = await next(call, { ...ctx, mcpReq: Object.assign({ ...ctx.mcpReq, [crashing]: crash }, asking.has(String(call.params?.name)) && { [confirming]: true }) });
        if (crash.error) throw crash.error;
        return result;
      });
      for (const method of ["events/poll", "tasks/get", "tasks/update", "tasks/cancel"]) server.server.use(method, (request, ctx, next) => withContext(ctx, () => next(request, ctx)));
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
    const trackFiles = (name: string, { maxInlineBytes }: Signature) => {
      if (!maxInlineBytes) return;
      const encoded = 4 * Math.ceil(maxInlineBytes / 3);
      const needed = serving.maxRequestBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE + encoded;
      if (needed <= encoded) throw new TypeError(`${name} takes ${maxInlineBytes} bytes of files in a call, ${encoded} in base64, and the handler of its app has a maxRequestBodySize of ${needed}; raise that, or lower MaxSize or MaxItems`);
      taking.set(name, maxInlineBytes);
      if (needed > maxBody) handlers.unshift(served({ bus: this.bus, maxRequestBodySize: (maxBody = needed) }));
    };

    const offer = (fn: Run, made: Made): Offered => {
      const offered = tool(made, page, confirmed, () => this.changed());
      tools.set(made.name, offered);
      declared.set(fn, made);
      Object.defineProperty(fn, "~holon.signature", { get: () => offered.jobs?.result?.signature ?? made.signature, configurable: true });
      return offered;
    };

    /** Offers `run` as a tool, or what `as` makes of it, and returns it for the app's own code to call. */
    const declare = (effect: Effect, run: Run, options: Declaration, as?: (name: string) => Pick<Made, "run" | "answering">) => {
      const [name, signature] = signatureHere();
      const direct = (...args: unknown[]): unknown => {
        if (options.confirm) refuse(`${name} asks its caller first, so it runs only as a tool call`);
        return telling(effect, () => run(...args), this.changed);
      };
      Object.defineProperty(direct, "name", { value: name });
      const offered = offer(direct, { name, effect, options, signature, run, ...as?.(name) });
      trackFiles(name, signature);
      offered.register(first);
      if (options.confirm) asking.add(name);
      subscribable ||= effect === "read";
      return { name, direct, offered };
    };

    const declareFn = (read: boolean, run: Run, options: Declaration = {}): Run =>
      declare(read ? "read" : options.destructive === false ? "write" : "destructive", run, options).direct;

    const jobsOf = (get: Run): Jobs => {
      const reads = declared.get(get)!;
      const [id] = Object.keys(reads.signature.inputSchema!.properties!) as [string];
      const jobs = new Jobs(get, id);
      const { signature: { outputSchema: { $defs, properties } = {}, value } } = reads;
      const held = value ? (properties!.result as JsonSchemaType).anyOf!.filter(part => !isDeepStrictEqual(part, { type: "null" })) as JsonSchemaType[] : [];
      const [only = {}, ...others] = held;
      const found = value && { value: false, outputSchema: { $defs, ...(others.length ? { type: "object", anyOf: held } : only.$ref ? deref(only, $defs) as JsonSchemaType : only) } };
      offer(get, { ...reads, run: input => jobs.find((input as Record<string, string>)[id]!), signature: { ...reads.signature, ...found }, told: (job, result) => jobs.told(job, result) });
      return jobs;
    };

    const declareTask = (start: Run, { get }: { get: Run }) => {
      const starts = declared.get(start)!;
      const { name, effect } = starts;
      const jobs = kinds.get(get) ?? jobsOf(get);
      kinds.set(get, jobs);
      tasked = true;
      offer(start, {
        ...starts,
        jobs,
        told: async (job, result) => {
          const { mcp } = context();
          if (!declaresTasksExtension(mcp)) return jobs.told(job, result);
          const id = String(job[jobs.id]);
          await jobs.find(id).catch((cause: unknown) => { throw new Error(`${jobs.get.name} does not find the job that ${name} returned`, { cause }); });
          return tasks.create(mcp, { ttlMs: null, context: { taskId: `${name}:${id}` } });
        },
      });
      const find = (input: unknown, job?: unknown) => job as Job | undefined ?? jobs.find(String((input as Record<string, unknown>)[jobs.id]));
      const only = (part: "cancel" | "result", effect: Effect, run: Run, call: (job: Job) => Promise<unknown>) => {
        if (jobs[part]) throw new TypeError(`the task has a ${part}, ${jobs[part].name}`);
        const { direct, offered } = declare(effect, run, {}, () => ({ run: async (input, job) => call(await find(input, job)) }));
        jobs[part] = offered;
        return direct;
      };
      return Object.assign(start, {
        update: (run: Run) => {
          const { name, direct, offered } = declare(effect, run, {}, name => ({
            answering: async (input, raw) => {
              const job = await find(input), state = jobs.asked(name, job), key = questionKey(state);
              const said = inputResponse(raw.mcpReq.inputResponses, key);
              if (said.kind !== "elicit") return requireInput({ inputRequests: { [key]: jobs.asks(state) } });
              return await jobs.answer(job, state, said) ?? failure("Nobody answered, so it still waits.");
            },
            run: async (input, given) => {
              const { [jobs.id]: _, question_id, question, ...answer } = input as Asked & Record<string, unknown>;
              const job = await find(input, given);
              jobs.asked(name, job, { question_id, question });
              await run(job, answer);
              return jobs.taken;
            },
          }));
          jobs.updates.set(name, offered);
          return direct;
        },
        cancel: (run: Run) => only("cancel", effect, run, async job => {
          if (job.state.status !== "working" && job.state.status !== "input_required") throw new FnError("It has already ended.");
          await run(job);
          return jobs.taken;
        }),
        result: (run: Run) => only("result", "read", run, async job => {
          const { state } = job;
          if (state.status === "completed") return run(job);
          throw new FnError(jobs.waits(state) ?? (state.status === "failed" ? state.message : "It was cancelled."));
        }),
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
    this.task = declareTask as unknown as TaskDeclarator;
    this.event = declareEvent as EventDeclarator;
    const served = (raised: CreateMcpHandlerOptions = {}) => createMcpHandler(this.createServer, { onerror: error => console.error(`${identity.name}: ${safeInspect(error)}`), ...serving, ...raised });
    const handlers: [McpHttpHandler, ...McpHttpHandler[]] = [served()];
    ({ notify: this.notify, bus: this.bus } = handlers[0]);
    this.close = async () => void await Promise.all(handlers.map(handler => handler.close()));
    this.fetch = (request, { authInfo, ...options } = {}) => handlers[0].fetch(request, { ...options, ...(authInfo && { authInfo: { ...authInfo, token: "" } }) });
  }
}
