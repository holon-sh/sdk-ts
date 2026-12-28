import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getCallSites, inspect, isDeepStrictEqual } from "node:util";
import { CLIENT_CAPABILITIES_META_KEY, createMcpHandler, createRequestStateCodec, DEFAULT_MAX_REQUEST_BODY_SIZE, fromJsonSchema, inputRequired, inputResponse, isCallToolResult, McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { CallToolResult, ClientCapabilities, ContentBlock, CreateMcpHandlerOptions, Implementation, JsonSchemaType, JsonSchemaValidator, jsonSchemaValidator, McpHttpHandler, McpRequestContext, McpServerOptions, RequestStateCodec, ServerContext, ToolErrorResult } from "@modelcontextprotocol/server";
import { EventsError, EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { declaresTasksExtension } from "@modelcontextprotocol/server/ext/tasks";
import { activeSignal, context, getContext, withContext, type AddressClaims, type Caller, type Context, type IdentityClaims, type Principal, type RequestContext } from "./context.js";
import { embedded, filesExtension, received, refusal, unread } from "./ext/files.server.js";
import type { FileInput, FileRules } from "./ext/files.shared.js";
import { created, tasksExtension, type TaskSource } from "./ext/tasks.server.js";
import { after, checkCall, holder, refuse, runAs, type Effect } from "./holder.js";
import { scopedSignal, sleep, untilAborted } from "./link.js";
import { createPage, type Page } from "./page.js";
import { CHANGES, ToolError, isRecord, type Constraint, type Task, type TaskState } from "./protocol.js";
import { derive, findUp, hashOf, keyOf, readServerDefaults, type DerivedBundle } from "./signatures.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";

export { context, getContext, ToolError };
export type { AddressClaims, Caller, Context, IdentityClaims, Principal, RequestContext, Task, TaskState };

/** Platform `File` constructor and type, re-exported for generated clients and file-taking functions. */
export const File: typeof globalThis.File = globalThis.File;
export type File = globalThis.File;

/** Restricts a `File` a function takes to media types, such as `"image/*"`, or to names that end as given, such as `".pdf"`. */
export type Accept<T extends string> = Constraint<"accept", T>;
/** Restricts a `File` a function takes to at most `N` bytes. No function takes a `File` without it. */
export type MaxSize<N extends number> = Constraint<"maxSize", N>;

/** An outbound TCP destination a bound app may reach. */
export interface EgressDestination { host: string; ports: number[] }
/** Environment variables and outbound network access returned by a binding provider's bind tool. */
export interface Binding { env?: Record<string, string>; egress?: EgressDestination[] }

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
export type StringFormat = "date-time" | "date" | "time" | "duration" | "email" | "hostname" | "ipv4" | "ipv6" | "uri" | "uri-reference" | "uuid";
/** Constrains a `string` to a known JSON Schema string format. */
export type Format<F extends StringFormat> = Constraint<"format", F>;
/** Constrains an array to at least `N` items. */
export type MinItems<N extends number> = Constraint<"minItems", N>;
/** Constrains an array to at most `N` items. */
export type MaxItems<N extends number> = Constraint<"maxItems", N>;
/** Explicit free-form JSON value. */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

const questionBrand: unique symbol = Symbol("holon.question");

/** The question a `confirm` callback asks, made by `ask`. */
export interface Question { readonly [questionBrand]: true; readonly question: string; readonly typed?: string }

/** Builds the question a `confirm` callback asks. With `typed`, the caller accepts by typing that text. */
export function ask(question: string, { typed }: { typed?: string } = {}): Question {
  return { [questionBrand]: true, question, typed };
}

/** A function or task declared with `app.fn.{read,write}` or `app.task.{read,write}`. */
export interface HolonFn<In = unknown, Out = unknown, E extends Effect = Effect> {
  /** The name of its tool. */
  readonly name: string;
  readonly "~holon.fn": { readonly input: In; readonly output: Out; readonly effect: E; readonly task?: true };
}

/** A task declared with `app.task.{read,write}`. */
export interface HolonTask<In = unknown, Out = unknown, E extends Effect = Effect> extends HolonFn<In, Out, E> {
  readonly "~holon.fn": { readonly input: In; readonly output: Out; readonly effect: E; readonly task: true };
  readonly status: (id: string) => Promise<TaskState<Out> | null>;
  readonly cancel?: ((id: string) => Promise<void>) & { readonly "~holon.fn": { readonly effect: E } };
}

/** An event source declared with `app.event`. */
export interface HolonEvent<In = unknown, Row = unknown> {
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

interface Options<Out> {
  title?: string;
  page?: boolean | { visibility: ("model" | "app")[] };
  content?: Content<Out>;
}
interface WriteOptions<Out, D extends boolean = true> extends Options<Out> {
  destructive?: D;
  idempotent?: boolean;
}
type Writes<D extends boolean> = [D] extends [false] ? "write" : "destructive";
type Declared<F, E extends Effect> = HolonFn<FunctionInput<F>, FunctionOutput<F>, E>;

type CallableTask<F extends StartFunction, Out, E extends Effect> =
  ((...args: FunctionArgs<F>) => Promise<Out>)
  & HolonTask<FunctionInput<F>, Out, E>
  & { readonly start: ((...args: FunctionArgs<F>) => Promise<string>) & { readonly "~holon.fn": { readonly effect: E } } };

interface TaskBase<F extends StartFunction, Out> extends Options<Out> {
  start: F;
  status: (id: string) => Awaitable<TaskState<Out> | null>;
  cancel?: (id: string) => Awaitable<void>;
}

interface WriteFn {
  <F extends AppFunction, D extends boolean = true>(run: F, options: WriteOptions<FunctionOutput<F>, D> & { confirm: ConfirmCallback<F> }): Declared<F, Writes<D>>;
  <F extends AppFunction, D extends boolean = true>(run: F, options?: WriteOptions<FunctionOutput<F>, D>): F & Declared<F, Writes<D>>;
}
interface WriteTask {
  <F extends StartFunction, Out, D extends boolean = true>(spec: TaskBase<F, Out> & WriteOptions<Out, D> & { confirm: ConfirmCallback<F> }): HolonTask<FunctionInput<F>, Out, Writes<D>>;
  <F extends StartFunction, Out, D extends boolean = true>(spec: TaskBase<F, Out> & WriteOptions<Out, D>): CallableTask<F, Out, Writes<D>>;
}

/** Declares functions on an `App`. */
export interface FnDeclarator extends WriteFn {
  readonly read: <F extends AppFunction>(run: F, options?: Options<FunctionOutput<F>>) => F & Declared<F, "read">;
  readonly write: WriteFn;
}

/** Declares app-owned tasks on an `App`. */
export interface TaskDeclarator extends WriteTask {
  readonly read: <F extends StartFunction, Out>(spec: TaskBase<F, Out>) => CallableTask<F, Out, "read">;
  readonly write: WriteTask;
}

/** Declares event sources on an `App`. */
export interface EventDeclarator {
  <Row extends { id: string | number }>(spec: {
    now: () => Awaitable<string | number | null>;
    poll: (since: string | null) => Awaitable<Row[]>;
  }): HolonEvent<undefined, Row>;
  <In, Row extends { id: string | number }>(spec: {
    now: (input: In) => Awaitable<string | number | null>;
    poll: (input: In, since: string | null) => Awaitable<Row[]>;
  }): HolonEvent<In, Row>;
}

/** What a function, task, or event's types say: its description, schemas, kind, and file limits. */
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

/** The signatures of one file's declarations, by name, in source order. */
export type Signatures = Readonly<Record<string, Signature>>;

/** An app's identity, the options of its MCP server, and what that server offers besides functions. */
export interface AppConfig extends Partial<Implementation>, McpServerOptions {
  /** The app's page: the directory of its files or its one HTML file, as a file URL, or a `Page` of `createPage`. */
  page?: Page | URL;
  /** Adds resources, prompts, or middleware to each request's server. */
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
  taskSpec?: { status: TaskDeclaration["status"]; cancel?: TaskDeclaration["cancel"]; changing: (run: Run) => Run; tasks: Map<string, TaskSource> },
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
      if (state.status === "failed") return { status: "completed", result: failure(state.message) };
      if (state.status === "cancelled") return { status: "cancelled" };
      if (state.status === "working") return { status: "working", ...(state.message !== undefined && { statusMessage: state.message }) };
      throw new Error(`${name}'s status returned an unknown task status: ${inspect(state)}`);
    }));

  if (taskSpec) {
    const asking = <T>(what: string, ask: () => Promise<T>): Promise<T> => ask().catch((error: unknown) => {
      throw error instanceof ToolError ? new ProtocolError(ProtocolErrorCode.InvalidParams, error.message) : crashed(`${name}'s ${what}`, error);
    });
    taskSpec.tasks.set(name, {
      get: (id, raw) => asking("status", () => pollStatus(id, raw)),
      cancel: (id, raw) => asking("cancel", () => withContext(raw, () => runAs(`${name}'s cancel`, effect, async () => {
        if (!taskSpec.cancel) return;
        await (effect === "read" ? taskSpec.cancel(id) : taskSpec.changing(async () => taskSpec.cancel!(id))());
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
        throw error instanceof ToolError ? new EventsError("forbidden", error.message) : crashed(name, error);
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
 * An app: an MCP server made of typed functions, tasks, and events. Default-export it from the app's module for
 * `holon-serve` and Holon to run, or pass it to `testApp`.
 */
export class App implements McpHttpHandler {
  /** Declares read and write functions (`app.fn.read`, `app.fn.write`). `app.fn(...)` is short for `app.fn.write(...)`. */
  readonly fn: FnDeclarator;
  /** Declares app-owned read and write tasks (`app.task.read`, `app.task.write`). `app.task(...)` is short for `app.task.write(...)`. */
  readonly task: TaskDeclarator;
  /** Declares event sources (`app.event`). Events are listed only in `events/list`, never `tools/list`. */
  readonly event: EventDeclarator;
  /** Tells whoever watches one of the app's reads or subscribes to its events that something changed. */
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
    const changing = (run: Run): Run => (...args) => after(() => run(...args), this.changed);
    const trackFiles = (name: string, { maxInlineBytes }: Signature) => {
      if (!maxInlineBytes) return;
      const encoded = 4 * Math.ceil(maxInlineBytes / 3);
      const needed = serving.maxRequestBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE + encoded;
      if (needed <= encoded) throw new TypeError(`${name} takes ${maxInlineBytes} bytes of files in a call, ${encoded} in base64, and the handler of its app has a maxRequestBodySize of ${needed}; raise that, or lower MaxSize or MaxItems`);
      taking.set(name, maxInlineBytes);
      if (needed > maxBody) handlers.unshift(served({ bus: this.bus, maxRequestBodySize: (maxBody = needed) }));
    };

    const registerEntry = (name: string, register: (server: McpServer) => void, signature: Signature, hasConfirm: boolean) => {
      trackFiles(name, signature);
      register(first);
      if (hasConfirm) asking.add(name);
      tools.set(name, register);
    };
    const effectFor = (read: boolean, destructive?: boolean): Effect => (read ? "read" : destructive === false ? "write" : "destructive");

    const declareFn = (read: boolean, given: Run, options: Declaration = {}): Run => {
      const effect = effectFor(read, options.destructive);
      const [name, signature] = signatureHere();
      registerEntry(name, tool(name, effect, read ? given : changing(async (...args) => given(...args)), options, signature, page, confirmed, closing.signal), signature, Boolean(options.confirm));
      subscribable ||= read;
      const run = read ? given : changing(given);
      return Object.defineProperties((...args: unknown[]) => {
        if (options.confirm) refuse(`${name} asks its caller first, so it runs only as a tool call`);
        checkCall(name, effect);
        return runAs(name, effect, () => run(...args));
      }, { name: { value: name }, "~holon.value": { value: signature.value } });
    };

    const declareTask = (read: boolean, spec: TaskDeclaration): Run => {
      const { start, status, cancel, ...options } = spec;
      if (typeof start !== "function" || typeof status !== "function") throw new TypeError("app.task requires start and status functions");
      const effect = effectFor(read, options.destructive);
      const [name, signature] = signatureHere();
      registerEntry(name, tool(name, effect, read ? start : changing(async (...args) => start(...args)), options, signature, page, confirmed, closing.signal, { status, cancel, changing, tasks }), signature, Boolean(options.confirm));
      const invoke = <T>(run: () => Awaitable<T>) => {
        checkCall(name, effect);
        return runAs(name, effect, async () => (read ? run() : changing(async () => run())()) as Awaitable<T>);
      };
      const runStart = (...args: unknown[]): Promise<string> => {
        if (options.confirm) refuse(`${name} asks its caller first, so it runs only as a tool call`);
        return invoke(() => start(...args));
      };
      const runStatus = (id: string): Promise<TaskState<unknown> | null> => runAs(`${name}'s status`, "read", async () => status(id));
      const runCancel = cancel && ((id: string): Promise<void> => invoke(() => cancel(id)));
      const direct = async (...args: unknown[]): Promise<unknown> => {
        const signal = activeSignal();
        signal?.throwIfAborted();
        const id = await runStart(...args);
        for (;;) {
          signal?.throwIfAborted();
          const state = await untilAborted(runStatus(id), signal);
          if (!state) throw new Error(`${name}: task ${id} not found`);
          if (state.status === "completed") return state.value;
          if (state.status === "failed") throw new ToolError(state.message);
          if (state.status === "cancelled") throw new ToolError(`${name} was cancelled.`);
          await sleep(100, signal);
        }
      };
      return Object.defineProperties(direct, {
        name: { value: name },
        "~holon.value": { value: signature.value },
        status: { value: runStatus, enumerable: true },
        ...(!options.confirm && { start: { value: runStart, enumerable: true } }),
        ...(runCancel && { cancel: { value: runCancel, enumerable: true } }),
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
