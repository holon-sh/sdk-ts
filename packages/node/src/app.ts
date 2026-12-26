import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { getCallSites, inspect, isDeepStrictEqual } from "node:util";
import { CLIENT_CAPABILITIES_META_KEY, createMcpHandler, createRequestStateCodec, DEFAULT_MAX_REQUEST_BODY_SIZE, fromJsonSchema, inputRequired, inputResponse, isCallToolResult, McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type {
  CallToolResult,
  ClientCapabilities,
  ContentBlock,
  CreateMcpHandlerOptions,
  Implementation,
  InputRequiredResult,
  JsonSchemaType,
  JsonSchemaValidator,
  jsonSchemaValidator,
  McpHttpHandler,
  McpRequestContext,
  McpServerOptions,
  RequestStateCodec,
  ServerContext,
  ToolErrorResult,
} from "@modelcontextprotocol/server";
import { EventsError, EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";
import { getContext, type RequestContext } from "./context.js";
import { embedded, filesExtension, received, refusal, unread } from "./ext/files.server.js";
import { created, tasksExtension, type TaskSource } from "./ext/tasks.server.js";
import type { File } from "./ext/files.js";
import type { FileInput, FileRules } from "./ext/files.shared.js";
import { checkCall, refuse, runAs, type Effect } from "./holder.js";
import { readServerDefaults } from "./manifest.js";
import { createPage, type Page } from "./page.js";
import { CHANGES, ToolError, type Constraint } from "./protocol.js";
import { derive, hashOf, type DerivedBundle } from "./signatures.js";

export { ToolError };

type Awaitable<T> = T | Promise<T>;

/** Constrains a `number` to whole numbers (`"type": "integer"`). */
export type Integer = Constraint<"integer">;
/** Constrains a `number` to values greater than or equal to `N`. */
export type Minimum<N extends number> = Constraint<"minimum", N>;
/** Constrains a `number` to values less than or equal to `N`. */
export type Maximum<N extends number> = Constraint<"maximum", N>;
/** Constrains a `number` to values greater than `N`. */
export type ExclusiveMinimum<N extends number> = Constraint<"exclusiveMinimum", N>;
/** Constrains a `number` to values less than `N`. */
export type ExclusiveMaximum<N extends number> = Constraint<"exclusiveMaximum", N>;
/** Constrains a `string` to length greater than or equal to `N`. */
export type MinLength<N extends number> = Constraint<"minLength", N>;
/** Constrains a `string` to length less than or equal to `N`. */
export type MaxLength<N extends number> = Constraint<"maxLength", N>;
/** Constrains a `string` to match an ECMA-262 regular expression. */
export type Pattern<S extends string> = Constraint<"pattern", S>;
/** JSON Schema 2020-12 string formats enforced on the wire. */
export type StringFormat =
  | "date-time"
  | "date"
  | "time"
  | "duration"
  | "email"
  | "hostname"
  | "ipv4"
  | "ipv6"
  | "uri"
  | "uri-reference"
  | "uuid";
/** Constrains a `string` to a known JSON Schema string format. */
export type Format<F extends StringFormat> = Constraint<"format", F>;
/** Where a reader of an event source stopped: the `id` of the last row it got, as text. Written as `since?: Cursor`, the parameter of a read that returns the rows after it. */
export type Cursor = string & Constraint<"cursor">;
/** Constrains an array to at least `N` items. */
export type MinItems<N extends number> = Constraint<"minItems", N>;
/** Constrains an array to at most `N` items. */
export type MaxItems<N extends number> = Constraint<"maxItems", N>;

/** Explicit free-form JSON value. */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** The caller and request context passed to an app function. */
export interface Context extends Readonly<RequestContext> {
  /** Aborted when the caller cancels the call or goes away. */
  readonly signal: AbortSignal;
  /** The MCP SDK's own context of the request. */
  readonly mcp: ServerContext;
}

const questionBrand: unique symbol = Symbol("holon.question");

/** The question a `confirm` callback asks, made by `ask`. */
export interface Question {
  readonly [questionBrand]: true;
  readonly question: string;
  readonly typed?: string;
}

/** Builds the question a `confirm` callback asks. With `typed`, the caller accepts by typing that text. */
export function ask(question: string, { typed }: { typed?: string } = {}): Question {
  return { [questionBrand]: true, question, typed };
}

/** Rethrows a `ToolCallError` that has text as a `ToolError` with the same text and data, so that the caller reads what the other app said, and any other error as it is. */
export function relay(error: unknown): never {
  if (!(error instanceof Error && error.name === "ToolCallError" && "text" in error && typeof error.text === "string")) throw error;
  const data = "data" in error && error.data instanceof Object && !Array.isArray(error.data) ? { ...error.data } : undefined;
  throw new ToolError(error.text, { data, cause: error });
}

/** A function declared with `app.fn`, `app.fn.read`, or `app.fn.write`. */
export interface HolonFn<In = unknown, Out = unknown, E extends Effect = Effect, Run = unknown> {
  /** The name of its tool. */
  readonly name: string;
  readonly "~holon.fn": { readonly input: In; readonly output: Out; readonly effect: E; readonly run: Run };
}

type AppFunction = (() => unknown) | ((input: never, ctx: Context) => unknown);

type FunctionInput<F> = F extends (...args: infer P) => unknown ? (Required<P> extends [] | [Context] ? undefined : P[0]) : never;

type FunctionOutput<F> = F extends (...args: never[]) => infer R ? Awaited<R> : never;

type Asked = Awaitable<string | Question | null>;

type ConfirmCallback<F> = [FunctionInput<F>] extends [undefined] ? (ctx: Context) => Asked : (input: FunctionInput<F>, ctx: Context) => Asked;

/** What a caller gets of a function's result: a `Date` as its ISO string, constrained types as plain ones, and a file as a `File`. */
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

/** Where a task is, as the function that started it reports from its own store. */
export type TaskState<T> =
  | { status: "working"; message?: string }
  | { status: "completed"; value: T }
  | { status: "failed"; message: string }
  | { status: "cancelled" };

type Content<T> = (output: Sent<NoInfer<T>>) => [T] extends [string | void | undefined | File] ? never : Awaitable<string | ContentBlock[]>;

interface Tasks<T> {
  get: (id: string, ctx: Context) => Awaitable<TaskState<T> | null>;
  cancel?: (id: string, ctx: Context) => Awaitable<void>;
  content?: Content<T>;
}

interface Options<F extends AppFunction> {
  title?: string;
  page?: boolean | { visibility: ("model" | "app")[] };
  content?: Content<FunctionOutput<F>>;
}

type Positioned<In, Whole = Exclude<In, undefined>> = "since" extends keyof Whole ? (input: Omit<Whole, "since">, ctx: Context) => Awaitable<string | number | null> : never;

interface ReadOptions<F extends AppFunction> extends Options<F> {
  now?: Positioned<FunctionInput<F>>;
}

interface WriteOptions<F extends AppFunction, D extends boolean = boolean> extends Options<F> {
  destructive?: D;
  idempotent?: boolean;
}

type Writes<D extends boolean> = [D] extends [false] ? "write" : "destructive";

type Declared<F, E extends Effect> = HolonFn<FunctionInput<F>, FunctionOutput<F>, E, F>;

interface Write {
  <F extends AppFunction, D extends boolean = true>(run: F, options: WriteOptions<F, D> & { confirm: ConfirmCallback<F> }): Declared<F, Writes<D>>;
  <F extends AppFunction, D extends boolean = true>(run: F, options?: WriteOptions<F, D>): F & Declared<F, Writes<D>>;
}

interface Fn extends Write {
  read<F extends AppFunction>(run: F, options?: ReadOptions<F>): F & Declared<F, "read">;
  write: Write;
}

const starting = new WeakMap<object, (tasks: Tasks<unknown>) => void>();

/**
 * Says that a function declared with `app.fn` starts work and returns an id for it that nobody can guess. The app does that
 * work and keeps its state itself: `get` returns the state, or `null` when this caller has no such task, and `cancel` stops
 * the work. What callers get of the function is the `value` of the completed task, sent as any other return value.
 */
export function task<In, E extends Effect, F, T>(declared: F & HolonFn<In, string, E, F>, tasks: Tasks<T>): F & HolonFn<In, T, E, F>;
export function task<In, E extends Effect, F, T>(declared: HolonFn<In, string, E, F>, tasks: Tasks<T>): HolonFn<In, T, E, F>;
export function task(declared: object, tasks: Tasks<unknown>): object {
  const start = starting.get(declared);
  if (!start) throw new TypeError("task takes a function that app.fn has declared; write task(app.fn.write(...), { get })");
  start(tasks);
  return declared;
}

/** What a function's types say: its description, its schemas, whether it takes a `Cursor`, whether `task` goes around it, the most bytes of files a call of it carries, and whether it returns a file, or a value that is no object and is sent as `result`. */
export interface Signature {
  description: string;
  /** Whether every form of its input takes `since?: Cursor`. */
  cursor?: boolean;
  /** Whether its declaration stands in a call of `task`, so that its output is that of the completed task. */
  task?: boolean;
  inputSchema?: JsonSchemaType;
  outputSchema?: JsonSchemaType;
  maxInlineBytes?: number;
  value?: boolean;
  file?: boolean;
}

/** The signatures of one file's functions, by name, in the order it declares them. */
export type Signatures = Readonly<Record<string, Signature>>;

/** An app's identity, the options of its MCP server, and what that server offers besides functions. */
export interface AppConfig extends Partial<Implementation>, McpServerOptions {
  /** The app's page: the directory of its files or its one HTML file, as a file URL, or a `Page` of `createPage`. */
  page?: Page | URL;
  /**
   * Adds what is not a function, such as a resource, to the server made for each request, and once without a request when
   * the app is made. A tool registered here is the MCP SDK's alone: nothing reduces its results to a type, keeps the
   * text of its errors from callers, asks for confirmation, or holds it to its annotations.
   * `server.server.use("tools/call", ...)` sees the calls of functions too.
   */
  setup?: (server: McpServer, extra: { page?: Page; request?: McpRequestContext }) => void;
  /** Options of the MCP SDK's `createMcpHandler`, such as the largest request it takes. Without that one, an app that takes files raises the default to hold them. */
  handler?: CreateMcpHandlerOptions;
}

type Run = (...args: unknown[]) => unknown;

interface Declaration extends WriteOptions<() => unknown> {
  confirm?: (...args: unknown[]) => Asked;
  now?: (...args: unknown[]) => unknown;
}

interface Place {
  file: string;
  line?: string;
}

function calledFrom(): Place {
  const site = getCallSites({ sourceMap: false }).find(({ scriptName }) => scriptName && scriptName !== import.meta.url);
  const { scriptName = "", lineNumber, columnNumber } = site ?? {};
  return { file: scriptName.startsWith("file:") ? fileURLToPath(scriptName) : scriptName, line: columnNumber ? `${lineNumber}:${columnNumber}` : undefined };
}

const keyOf = (root: string, file: string): string => relative(root, file).split(sep).join("/");
const givenBundle = (): DerivedBundle | undefined => Reflect.get(globalThis, Symbol.for("holon.signatures"));

const frozen = new Map<string, { text: string; signatures: Signatures }>();

function signaturesOf(file: string): Signatures {
  const given = givenBundle();
  if (given) return given.files[keyOf(process.cwd(), file)] ?? {};
  const text = readFileSync(file, "utf8");
  const held = frozen.get(file);
  if (held?.text === text) return held.signatures;
  let root = dirname(file);
  while (!existsSync(join(root, ".holon", "signatures.json")) && dirname(root) !== root) root = dirname(root);
  const built = join(root, ".holon", "signatures.json");
  const bundle: DerivedBundle | undefined = existsSync(built) ? JSON.parse(readFileSync(built, "utf8")) : undefined;
  if (bundle?.hashes?.[keyOf(root, file)] !== hashOf(text)) return derive(file);
  const signatures = bundle.files[keyOf(root, file)]!;
  frozen.set(file, { text, signatures });
  return signatures;
}

const placesOf = new WeakMap<Signatures, (string | undefined)[]>();

function signatureHere(): [name: string, signature: Signature] {
  const { file, line } = calledFrom();
  const signatures = signaturesOf(file);
  const places = placesOf.get(signatures) ?? [];
  placesOf.set(signatures, places);
  const nth = line && places.includes(line) ? places.indexOf(line) : places.push(line) - 1;
  const read = Object.entries(signatures)[nth];
  if (!read) throw new TypeError(`${file} declares a function that was not read from its types; write each as export const name = app.fn.read(...), at the top level of a file that the app's own tsconfig.json includes`);
  return read;
}

const sorted = (_: string, value: unknown): unknown =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : value;

const confirming = Symbol("holon.confirming");
const crashing = Symbol("holon.crashing");

type Confirm = (name: string, input: unknown, asked: Question, raw: ServerContext, server: McpServer) => Promise<true | ToolErrorResult | InputRequiredResult>;

function confirmations(): Confirm {
  let codec: RequestStateCodec<string> | undefined;
  return async (name, input, { question, typed }, raw, { server }) => {
    codec ??= createRequestStateCodec<string>({
      key: crypto.getRandomValues(new Uint8Array(32)),
      bind: ({ http = {} }) => {
        const { principal, caller } = getContext(http);
        return JSON.stringify([principal?.issuer, principal?.subject, principal?.clientId, principal?.actor, caller]);
      },
    });
    const call = new TextEncoder().encode(JSON.stringify([name, input, question, typed], sorted));
    const current = Buffer.from(await crypto.subtle.digest("SHA-256", call)).toString("base64url");
    const state = raw.mcpReq.requestState<unknown>();
    const asked = typeof state === "string" ? await codec.verify(state, raw).catch(() => undefined) : undefined;
    const answer = inputResponse(raw.mcpReq.inputResponses, "confirm");
    if (asked === current && answer.kind === "elicit") {
      const sent = raw.mcpReq.inputResponses?.confirm;
      const content = sent instanceof Object && "content" in sent ? sent.content : undefined;
      if (isDeepStrictEqual(content ?? {}, typed === undefined ? {} : { confirmation: typed })) return true;
      return failure(`${name} was not confirmed, so it did nothing.${typed === undefined ? "" : ` Type ${typed} to confirm.`}`);
    }
    const envelope: { [CLIENT_CAPABILITIES_META_KEY]?: ClientCapabilities } | undefined = raw.mcpReq.envelope;
    const { elicitation } = ((server.getNegotiatedProtocolVersion() ?? "") < "2026-07-28" ? server.getClientCapabilities() : envelope?.[CLIENT_CAPABILITIES_META_KEY]) ?? {};
    if (!elicitation || (elicitation.url && !elicitation.form)) return failure(`${name} asks its caller to confirm first, which this client cannot do.`);
    const properties: Record<string, { type: "string"; title: string }> = typed === undefined ? {} : { confirmation: { type: "string", title: `Type ${typed} to confirm` } };
    return inputRequired({
      inputRequests: { confirm: inputRequired.elicit({ message: question, requestedSchema: { type: "object", properties, ...(typed !== undefined && { required: ["confirmation"] }) } }) },
      requestState: await codec.mint(current, raw),
    });
  };
}

function wire(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, function (this: Record<string, unknown>, key: string, member: unknown) {
      if (typeof member === "number" && !Number.isFinite(member)) throw new Error(`${key} is ${member}, which is not JSON`);
      if (member === null && this[key] instanceof Date) throw new Error(`${key} is an invalid Date, which is not JSON`);
      if (member === undefined && Array.isArray(this)) throw new Error(`${key} is undefined, which is not JSON`);
      return member;
    }),
  );
}

const validator = new CfWorkerJsonSchemaValidator();
const branches = new WeakMap<object, JsonSchemaValidator<unknown>>();

const readable = (message: string): string =>
  message
    .split(/; (?=#[/:])/)
    .filter(part => !/((does|did) not match (additional properties )?schema|A subschema had errors)\.$/.test(part))
    .map(part => part.replace(/^#[^:]*/, decodeURI).replace(/\/([^/]*): False boolean schema\.$/, (_, name: string) => `: Unexpected argument "${name.replaceAll("~1", "/").replaceAll("~0", "~")}"`).replace(/^#(\/|: )/, ""))
    .join("; ");

const explaining: jsonSchemaValidator = {
  getValidator<T>(schema: JsonSchemaType): JsonSchemaValidator<T> {
    const check = validator.getValidator<T>(schema);
    return value => {
      const checked = check(value);
      return checked.valid ? checked : { ...checked, errorMessage: readable(checked.errorMessage) };
    };
  },
};

function checkOf(branch: JsonSchemaType, defs: JsonSchemaType["$defs"]): JsonSchemaValidator<unknown> {
  const check = branches.get(branch) ?? validator.getValidator({ ...branch, $defs: defs });
  branches.set(branch, check);
  return check;
}

const holds = (whole: unknown, part: unknown): boolean =>
  isDeepStrictEqual(whole, part) ||
  (typeof whole === "object" && typeof part === "object" && whole !== null && part !== null &&
    Object.entries(part).every(([key, member]) => Object.hasOwn(whole, key) && holds(whole[key as never], member)));

function declaredOnly(value: unknown, schema: JsonSchemaType, defs: JsonSchemaType["$defs"] = schema.$defs): unknown {
  const reduced = (member: unknown, held: JsonSchemaType | boolean | undefined) => (typeof held === "object" ? declaredOnly(member, held, defs) : member);
  if (schema.$ref) return reduced(value, defs?.[schema.$ref.slice("#/$defs/".length)]);
  if (schema.anyOf) {
    if (value === undefined) return value;
    const fitting: unknown[] = [];
    const reasons: string[] = [];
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
    if (!fitting.length) throw new Error(`a value fits no type of its union: ${reasons.join("; ")}`);
    const fullest = fitting.find(sent => fitting.every(other => holds(sent, other)));
    if (fullest !== undefined) return fullest;
    throw new Error("ambiguous union result with multiple matching branches; add a discriminant or return only declared fields");
  }
  if (Array.isArray(value)) return schema.type === "array" ? value.map(item => reduced(item, schema.items)) : value;
  if (schema.type !== "object" || typeof value !== "object" || value === null || value instanceof Date) return value;
  const { properties = {}, additionalProperties } = schema;
  const kept: [string, unknown][] = [];
  for (const [key, member] of Object.entries(value)) {
    const held = Object.hasOwn(properties, key) ? properties[key] : additionalProperties;
    if (held) kept.push([key, reduced(member, held)]);
  }
  return Object.fromEntries(kept);
}

function withFiles(value: unknown, schema: JsonSchemaType, take: (file: FileInput, rules: FileRules) => unknown, defs: JsonSchemaType["$defs"] = schema.$defs): unknown {
  const within = (member: unknown, held: JsonSchemaType | boolean | undefined) => (typeof held === "object" ? withFiles(member, held, take, defs) : member);
  if (schema.$ref) return within(value, defs?.[schema.$ref.slice("#/$defs/".length)]);
  if (schema.anyOf) return within(value, schema.anyOf.find(branch => typeof branch === "object" && checkOf(branch, defs)(value).valid));
  if ("x-mcp-file" in schema) return take(value as FileInput, schema["x-mcp-file"] as FileRules);
  if (Array.isArray(value)) return value.map(item => within(item, schema.items));
  if (typeof value !== "object" || value === null) return value;
  const { properties = {}, additionalProperties } = schema;
  return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, within(member, Object.hasOwn(properties, key) ? properties[key] : additionalProperties)]));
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
  } catch (unsent) {
    error = unsent;
  }
  const crash = crashed(name, error);
  Reflect.get(raw.mcpReq, crashing).error = crash;
  return failure(crash.message);
}

interface Source {
  list: string;
  /** The schema of its rows. */
  row: JsonSchemaType;
  now: (...args: unknown[]) => unknown;
}

/** The request that polls an event source, which the events extension does not pass on. */
const polling = new AsyncLocalStorage<ServerContext>();
/** The cursor before the first row. Every other cursor is the id of a row. */
const START = "start";

/** Whether a schema allows only strings and numbers. */
function isTextOrNumber(schema: JsonSchemaType | boolean | undefined): boolean {
  if (typeof schema !== "object") return false;
  if (schema.anyOf) return schema.anyOf.every(isTextOrNumber);
  if (schema.type) return ["string", "number", "integer"].includes(String(schema.type));
  return (schema.enum ?? [schema.const]).every(value => typeof value === "string" || typeof value === "number");
}

function sourceOf(name: string, now: Source["now"], { cursor, outputSchema }: Signature): Source {
  if (!cursor) throw new TypeError(`${name} has now, so it takes the place to go on from as since?: Cursor`);
  const members = Object.entries(outputSchema?.properties ?? {});
  const lists = members.filter(([, held]) => typeof held === "object" && held.type === "array");
  const [[list, { items }] = ["", {}]] = lists as [string, JsonSchemaType][];
  const row = typeof items === "object" && items.$ref ? outputSchema?.$defs?.[items.$ref.slice("#/$defs/".length)] : items;
  const id = typeof row === "object" && row.required?.includes("id") && row.properties?.id;
  const [always, ...others] = outputSchema?.required ?? [];
  if (lists.length !== 1 || always !== list || others.length) throw new TypeError(`${name} has now, so it always returns one list and requires nothing beside it, such as { orders: Order[] }`);
  if (!isTextOrNumber(id)) throw new TypeError(`${name} has now, so each row of ${list} has an id, which is a string or a whole number`);
  return { list, row: { ...(row as JsonSchemaType), $defs: outputSchema?.$defs }, now };
}

const contextOf = (raw: ServerContext): Context => ({ ...getContext(raw.http ?? {}), signal: raw.mcpReq.signal, mcp: raw });

const isPosition = (id: unknown): boolean => (typeof id === "string" ? id !== "" : Number.isSafeInteger(id));

function tool(name: string, effect: Effect, run: Run, options: Declaration, signature: Signature, page: Page | undefined, confirmed: Confirm, events: EventsExtension, tasks: Map<string, TaskSource>): { register: (server: McpServer) => void; start: (tasks: Tasks<unknown>) => void } {
  const { title, content, destructive, idempotent, confirm, now, page: shown, ...unknown } = options;
  if (now && effect !== "read") throw new TypeError(`${name}: app.fn.write has no option now, because only a read can be an event source`);
  for (const option in unknown) throw new TypeError(`${name}: app.fn.${effect === "read" ? "read" : "write"} has no option ${option}`);
  const { description, inputSchema, outputSchema, maxInlineBytes, value, file } = signature;
  if (shown && !page) throw new TypeError(`${name} uses page, but its app has none; give new App a page`);
  const taking = maxInlineBytes ? inputSchema : undefined;
  const source = now && sourceOf(name, now, signature);

  const given = (value: unknown, take: (file: FileInput) => File) => (inputSchema ? [taking ? withFiles(value, taking, take) : value] : []);
  const checkFiles = (input: unknown) => {
    const files: [FileInput, FileRules][] = [];
    if (taking) withFiles(input, taking, (...each) => files.push(each));
    const refused = refusal(files);
    if (refused) throw new ToolError(`${name} did nothing: ${refused}.`);
  };
  const answering = <R>(render: (returned: unknown) => Awaitable<R>) => (server: McpServer) => async (input: unknown, raw: ServerContext): Promise<R | ToolErrorResult | InputRequiredResult> => {
    try {
      checkFiles(input);
      const answer = confirm && inputResponse(raw.mcpReq.inputResponses, "confirm");
      if (answer && answer.kind === "elicit" && answer.action !== "accept") return failure(`${name} was not confirmed, so it did nothing.`);
      const returned = confirm ? await runAs(`${name}'s confirm`, "read", () => confirm(...given(structuredClone(input), unread), contextOf(raw))) : null;
      if (returned === undefined) throw new Error(`${name}'s confirm returned nothing; return the question, or null to ask nothing`);
      if (returned !== null) {
        const asked = typeof returned === "string" ? ask(returned) : returned;
        if (!asked.question.trim() || asked.typed?.trim() === "") throw new Error(`${name}'s confirm returned no question, or no text to type`);
        const settled = await confirmed(name, input, asked, raw, server);
        if (settled !== true) return settled;
      }
      raw.mcpReq.signal.throwIfAborted();
      return await render(await runAs(name, effect, async () => run(...given(input, received), contextOf(raw))));
    } catch (error) {
      return raw.mcpReq.signal.aborted ? failure(`${name} was cancelled.`) : failed(name, error, raw);
    }
  };

  const config = {
    ...(title && { title }),
    description,
    inputSchema: fromJsonSchema(inputSchema ?? { type: "object", properties: {}, additionalProperties: false }, explaining),
    annotations: {
      readOnlyHint: effect === "read",
      ...(effect !== "read" && { destructiveHint: effect === "destructive" }),
      ...(idempotent !== undefined && { idempotentHint: idempotent }),
    },
  };
  const meta = () => ({
    ...(shown && page && { ui: { ...page.meta.ui, ...(shown !== true && shown) } }),
    "sh.holon/fn": { effect, output: file ? "file" : !outputSchema ? "void" : value ? "value" : "object", confirm: Boolean(confirm), ...(tasks.has(name) && { task: true }), ...(source && { now: true }) },
  });
  const output = outputSchema && fromJsonSchema<Record<string, unknown>>(outputSchema, explaining);
  const checked = async (returned: unknown) => {
    const wired = await output!["~standard"].validate(wire(declaredOnly(value ? { result: returned } : returned, outputSchema!) ?? null));
    if (wired.issues) throw new Error(`${name} returned a value its signature does not describe: ${wired.issues[0]?.message}`);
    const lost = source && (wired.value[source.list] as { id: unknown }[]).find(({ id }) => !isPosition(id));
    if (lost) throw new Error(`${name} returned a row whose id is ${inspect(lost.id)}; an id is text or a whole number`);
    return wired.value;
  };
  if (source) {
    const { since: _, ...properties } = inputSchema!.properties ?? {};
    events.registerEvent(name, {
      description,
      inputSchema: fromJsonSchema<Record<string, unknown>>({ ...inputSchema!, properties }, explaining),
      payloadSchema: fromJsonSchema<Record<string, unknown>>(source.row, explaining),
      delivery: { push: false, webhook: false },
      check: async ({ maxEvents }, args, cursor) => {
        const context = contextOf(polling.getStore()!);
        const since = cursor !== null && cursor !== START && { since: cursor };
        try {
          checkFiles(args);
          const input = [...given({ ...args, ...since }, received), context];
          if (cursor === null) return { events: [], cursor: String(await runAs(`${name}'s now`, "read", async () => source.now(...input)) ?? "") || START };
          const read = await checked(await runAs(name, effect, async () => run(...input)));
          const rows = (read[source.list] as { id: string | number }[]).slice(0, maxEvents);
          const last = String(rows.at(-1)?.id ?? cursor);
          return { events: rows.map(row => ({ eventId: String(row.id), data: row })), cursor: last, hasMore: last !== cursor };
        } catch (error) {
          context.signal.throwIfAborted();
          throw error instanceof ToolError ? new EventsError("forbidden", error.message) : crashed(name, error);
        }
      },
    });
  }
  const render = async (returned: unknown, content?: Content<unknown>): Promise<CallToolResult> => {
    if (!output) return file ? embedded(returned as File) : { content: [] };
    const structuredContent = await checked(returned);
    const sent = value ? structuredContent.result : structuredContent;
    const told = blocks(content ? await runAs(`${name}'s content`, "read", () => content(structuredClone(sent))) : typeof sent === "string" ? sent : (JSON.stringify(sent) ?? []));
    if (!isCallToolResult({ content: told })) throw new Error(`${name}'s content returned what is not text or MCP content blocks`);
    return { structuredContent, content: told };
  };
  const start = (task: Tasks<unknown>): void => {
    if (!signature.task) throw new TypeError(`${name}: task goes around the call that declares its function; write task(app.fn.write(...), { get })`);
    if (now) throw new TypeError(`${name} has now, so it returns rows at once and not the id of a task`);
    const asking = async <T>(what: string, effect: Effect, ask: () => Awaitable<T>): Promise<T> => {
      try {
        return await runAs(`${name}'s ${what}`, effect, ask);
      } catch (error) {
        throw error instanceof ToolError ? new ProtocolError(ProtocolErrorCode.InvalidParams, error.message) : crashed(`${name}'s ${what}`, error);
      }
    };
    tasks.set(name, {
      get: (id, raw) => asking("get", "read", async () => {
        const state = await task.get(id, contextOf(raw));
        if (state?.status === "completed") return { status: state.status, result: await render(state.value, task.content) };
        if (state?.status === "failed") return { status: "completed", result: failure(state.message) };
        return state && { status: state.status, ...("message" in state && { statusMessage: state.message }) };
      }),
      cancel: (id, raw) => asking("cancel", "destructive", async () => task.cancel?.(id, contextOf(raw))),
    });
  };
  const answer = answering(returned => (tasks.has(name) ? created(name, returned) : render(returned, content)));
  return { start, register: server => void server.registerTool(name, { ...config, _meta: meta(), ...(output && { outputSchema: output }) }, answer(server)) };
}

function resolvePage(page: Page | URL | undefined): { page?: Page; frontend?: URL } {
  if (typeof page === "string") throw new TypeError('page must be a file URL, such as new URL("./dist/", import.meta.url), or a Page of createPage');
  if (!(page instanceof URL)) return { page };
  if (page.protocol !== "file:") throw new TypeError("page URL must use the file: protocol");
  if (/\.html?$/i.test(page.pathname)) return { page: createPage(page), frontend: new URL("./", page) };
  const frontend = new URL(page.href.replace(/\/?$/, "/"));
  return { page: createPage(frontend), frontend };
}

/**
 * An app: an MCP server made of typed functions. Default-export it from the app's module for `holon-serve` and Holon to run,
 * or pass it to `testApp`. What runs in it gets `authInfo` without the token.
 */
export class App implements McpHttpHandler {
  /**
   * Declares the app's functions: `read` one that changes nothing and `write` one that changes something, for which
   * `app.fn(...)` is short. Each is a `const` at the top level of its file, and its tool has the name of that `const`.
   * Callers see its effect as MCP's `readOnlyHint` and `destructiveHint`: a write may destroy something unless it says
   * `destructive: false`. The doc comment above a function is its description, and its written types are its schemas.
   * `confirm` returns the question to ask first: text for yes or no, `ask(question, { typed })` to have the caller type
   * that text, or `null` to ask nothing.
   *
   * To declare functions in several files, make the app in a file of its own that each of them imports, and import them all
   * where the app is default-exported: a file that is not imported offers nothing.
   *
   * `content` replaces the JSON text that a caller reads beside the result, `page` shows the app's page with it, and
   * `idempotent` says that repeating a call changes nothing more.
   *
   * `now` makes a read an event source, whose new rows callers subscribe to under the function's name. The read takes
   * `since?: Cursor` and returns the rows after it, oldest first, in its one list, each with an `id` that rises in the order
   * rows become visible. `now` gets the other arguments and returns the `id` of the newest row, or `null` when there is none.
   * A new subscription starts there, and one that `now` refuses with a `ToolError` does not start.
   *
   * Callers can watch every read: when a write function ends, they are told that something changed and call it again. For
   * a change that no write function made, call `changed`.
   *
   * While a function runs, calling a function or another app's tool of a stronger effect is refused, in work that it
   * started in its own thread too. A tool without MCP annotations is let through. Work that goes on after the function returned, and a
   * function that changes data itself or through an ordinary function, are not noticed: only its author can keep that
   * promise.
   *
   * `confirm`, `content`, `now` and a task's `get` run as read functions. `confirm` runs again once the caller accepts, and the answer counts only
   * for the same question, so name in the question whatever must not change in between. A function with `confirm` runs
   * only as a tool call; code it shares goes in an ordinary function.
   */
  readonly fn: Fn;
  /**
   * Tells whoever watches one of the app's reads to call it again. An app calls it after a change that no write function
   * made, such as one that a payment provider's webhook reported.
   */
  readonly changed: () => void;
  /** The directory of the page's files, when `page` is a file URL. */
  readonly frontend?: URL;
  readonly fetch: McpHttpHandler["fetch"];
  readonly close: McpHttpHandler["close"];
  readonly notify: McpHttpHandler["notify"];
  readonly bus: McpHttpHandler["bus"];
  readonly createServer: (request?: McpRequestContext) => McpServer;

  constructor({ name, version, description, title, websiteUrl, icons, page: shown, extensions = [], setup, handler: serving = {}, requestState, ...options }: AppConfig = {}) {
    const { file } = calledFrom();
    const given = givenBundle();
    const written = given ? given.servers?.[keyOf(process.cwd(), file)] : readServerDefaults(file);
    const identity = {
      name: name ?? written?.name ?? "",
      version: version ?? written?.version ?? "",
      description: description ?? written?.description ?? "",
      title: title ?? written?.title,
      websiteUrl: websiteUrl ?? written?.websiteUrl,
      icons,
    };
    const missing = (["name", "version", "description"] as const).filter(key => !identity[key].trim());
    if (missing.length) throw new TypeError(`App requires ${missing.join(", ")}: pass them to new App(...) or declare them in server.json`);
    const { page, frontend } = resolvePage(shown);
    const confirmed = confirmations();
    const tools = new Map<string, (server: McpServer) => void>();
    const events = extensions.find(each => each instanceof EventsExtension) ?? new EventsExtension({ maxSubscriptions: Number.MAX_SAFE_INTEGER });
    let sources = false;
    const tasks = new Map<string, TaskSource>();
    let reads = false;
    const asking = new Set<string>();
    const taking = new Map<string, number>();
    const verify = requestState?.verify;
    const hook = verify && { verify: ((state, ctx) => (confirming in ctx.mcpReq ? undefined : verify(state, ctx))) satisfies typeof verify };
    this.frontend = frontend;
    const serve = (request?: McpRequestContext): McpServer => {
      const capabilities = reads ? { ...options.capabilities, resources: { ...options.capabilities?.resources, subscribe: true } } : options.capabilities;
      const server = new McpServer(identity, { openTelemetry: true, ...options, capabilities, requestState: hook, extensions: [...(page ? [page] : []), ...(taking.size ? [filesExtension(taking)] : []), ...(tasks.size ? [tasksExtension(tasks)] : []), ...new Set([...(sources ? [events] : []), ...extensions])] });
      const added: unknown = setup?.(server, { page, request });
      if (added instanceof Promise) throw new TypeError("setup cannot be async; await what it needs before new App(...)");
      for (const register of tools.values()) register(server);
      server.server.use("tools/call", async (call, ctx, next) => {
        const crash: { error?: Error } = {};
        const result = await next(call, { ...ctx, mcpReq: Object.assign({ ...ctx.mcpReq, [crashing]: crash }, asking.has(String(call.params?.name)) && { [confirming]: true }) });
        if (crash.error) throw crash.error; // from here, because McpServer makes a result of what a tool throws
        return result;
      });
      server.server.use("events/poll", (poll, ctx, next) => polling.run(ctx, () => next(poll, ctx)));
      server.server.use("tasks/cancel", (cancel, ctx, next) => next(cancel, ctx).finally(this.changed));
      return server;
    };
    const first = serve();
    this.createServer = request => {
      if (!tools.size && !setup && !page && !extensions.length) throw new Error(`${identity.name} has no functions; declare them with app.fn, and import the files that do where the app is default-exported`);
      return serve(request);
    };
    let resting = false;
    let missed = false;
    // Each notice costs one read for each watcher, so the changes within a quarter of a second share one.
    this.changed = () => {
      missed = resting;
      if (resting) return;
      resting = true;
      setTimeout(() => {
        resting = false;
        if (missed) this.changed();
      }, 250).unref();
      this.notify.resourceUpdated(CHANGES);
    };
    const changing = (run: Run): Run => (...args) => {
      let returned: unknown;
      try {
        returned = run(...args);
        return returned instanceof Promise ? returned.finally(this.changed) : returned;
      } finally {
        if (!(returned instanceof Promise)) this.changed();
      }
    };
    const declare = (read: boolean, given: Run, options: Declaration = {}): Run => {
      const run = read ? given : changing(given);
      const effect: Effect = read ? "read" : options.destructive === false ? "write" : "destructive";
      const [name, signature] = signatureHere();
      // The query of some database clients is no Promise and runs when it is awaited, which a tool call always does and an app that calls the function may not.
      const { register, start } = tool(name, effect, read ? given : changing(async (...args) => given(...args)), options, signature, page, confirmed, events, tasks);
      if (signature.maxInlineBytes) {
        taking.set(name, signature.maxInlineBytes);
        const encoded = 4 * Math.ceil(Math.max(...taking.values()) / 3);
        const { maxRequestBodySize = DEFAULT_MAX_REQUEST_BODY_SIZE + encoded } = serving;
        if (maxRequestBodySize <= encoded) throw new TypeError(`${name} takes ${signature.maxInlineBytes} bytes of files in a call, ${encoded} in base64, and the handler of its app has a maxRequestBodySize of ${maxRequestBodySize}; raise that, or lower MaxSize or MaxItems`);
        handlers.unshift(served({ bus: this.bus, maxRequestBodySize }));
      }
      register(first);
      reads ||= read;
      sources ||= Boolean(options.now);
      tools.set(name, register);
      if (options.confirm) asking.add(name);
      const declared: Run = (...args) => {
        if (asking.has(name)) refuse(`${name} asks its caller first, so it runs only as a tool call`);
        checkCall(name, effect);
        return runAs(name, effect, () => run(...args));
      };
      starting.set(declared, start);
      return Object.defineProperties(declared, { name: { value: name }, "~holon.value": { value: signature.value } });
    };
    this.fn = Object.assign(declare.bind(undefined, false), { read: declare.bind(undefined, true), write: declare.bind(undefined, false) }) as Fn;
    const served = (raised: CreateMcpHandlerOptions = {}) => createMcpHandler(this.createServer, { onerror: error => console.error(`${identity.name}: ${indented(inspect(error))}`), ...serving, ...raised });
    const handlers: [McpHttpHandler, ...McpHttpHandler[]] = [served()];
    ({ notify: this.notify, bus: this.bus } = handlers[0]);
    this.close = async () => void await Promise.all(handlers.map(handler => handler.close()));
    this.fetch = (request, { authInfo, ...options } = {}) => handlers[0].fetch(request, { ...options, ...(authInfo && { authInfo: { ...authInfo, token: "" } }) });
  }
}
