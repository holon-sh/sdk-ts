import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { getCallSites, isDeepStrictEqual } from "node:util";
import { createMcpHandler, createRequestStateCodec, fromJsonSchema, inputRequired, inputResponse, McpServer } from "@modelcontextprotocol/server";
import type {
  ContentBlock,
  Icon,
  InputRequiredResult,
  JsonSchemaType,
  JsonSchemaValidator,
  jsonSchemaValidator,
  McpHttpHandler,
  RequestStateCodec,
  ServerContext,
  ServerExtension,
  ToolErrorResult,
} from "@modelcontextprotocol/server";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";
import { getContext, type RequestContext } from "./context.js";
import { checkCall, refuse, runAs, type Effect } from "./holder.js";
import { createPage, type Page } from "./page.js";
import { derive, type DerivedBundle } from "./signatures.js";

type Awaitable<T> = T | Promise<T>;

type Constraint<K extends string, V extends string | number = "true"> = {
  readonly "~holon.constraints"?: { readonly [P in K]?: { readonly [L in `${V}`]?: true } };
};

/** Constrains a `number` to whole numbers (`"type": "integer"`). */
export type Integer = Constraint<"integer">;
/** Constrains a `number` to values greater than or equal to `N`. */
export type Minimum<N extends number> = Constraint<"minimum", N>;
/** Constrains a `number` to values less than or equal to `N`. */
export type Maximum<N extends number> = Constraint<"maximum", N>;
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

const promptBrand: unique symbol = Symbol("holon.prompt");

/** The context of a call whose caller accepted the question that `confirm` asked, and the value it passed to `ask`. */
export interface Confirmed<T = void> extends Context {
  readonly value: T;
}

/** Confirmation prompt returned from a `confirm` callback via `ask(question, value?)`. */
export interface Prompt<T = void> {
  readonly [promptBrand]: true;
  readonly question: string;
  readonly value: T;
}

/** Builds a confirmation prompt that forwards an optional verified value into `Confirmed<T>`. */
export function ask(question: string): Prompt<void>;
export function ask<T>(question: string, value: T): Prompt<T>;
export function ask(question: string, value?: unknown): Prompt<unknown> {
  return { [promptBrand]: true, question, value };
}

/** Caller-visible application error. Non-`ToolError` exceptions are logged and redacted. */
export class ToolError extends Error {
  override name: string = "ToolError";
  readonly data?: Record<string, unknown>;
  constructor(message: string, { data, cause }: { data?: Record<string, unknown>; cause?: unknown } = {}) {
    super(message, { cause });
    this.data = data;
  }
}

/** Rethrows a `ToolCallError` that has text as a `ToolError` with the same text and data, so that the caller reads what the other app said, and any other error as it is. */
export function relay(error: unknown): never {
  if (!(error instanceof Error && error.name === "ToolCallError" && "text" in error && typeof error.text === "string")) throw error;
  const data = "data" in error && error.data instanceof Object && !Array.isArray(error.data) ? { ...error.data } : undefined;
  throw new ToolError(error.text, { data, cause: error });
}

/** A function declared with `fn.read`, `fn.write`, or `fn.destructive`. */
export interface HolonFn<In = unknown, Out = unknown, E extends Effect = Effect, Run = unknown> {
  readonly "~holon.fn": { readonly input: In; readonly output: Out; readonly effect: E; readonly run: Run };
}

type AppFunction = (() => unknown) | ((input: never, ctx: Confirmed<never>) => unknown);

type ConfirmedPayload<F> = F extends (...args: infer P) => unknown ? (Required<P> extends [...unknown[], Confirmed<infer T>] ? [T] : false) : false;

type Unconfirmed<F> = ConfirmedPayload<F> extends false ? unknown : "a function of (input, ctx: Context); one that takes Confirmed<T> needs fn.write or fn.destructive with a confirm option";

type FunctionInput<F> = F extends (...args: infer P) => unknown ? (Required<P> extends [] | [Context] ? undefined : P[0]) : never;

type FunctionOutput<F> = F extends (...args: never[]) => infer R ? Awaited<R> : never;

type Asked<F> = ConfirmedPayload<F> extends [infer T] ? Prompt<T> | ([T] extends [void] ? string : never) : never;

type ConfirmCallback<F> = [FunctionInput<F>] extends [undefined] ? (ctx: Context) => Awaitable<Asked<F>> : (input: FunctionInput<F>, ctx: Context) => Awaitable<Asked<F>>;

/** What JSON carries of a function's result: a `Date` as its ISO string, and constrained types as plain ones. */
export type Sent<T> =
  T extends string ? (`${T}` extends `${infer S}` ? S : string) :
  T extends number ? (number extends T ? number : `${T}` extends `${infer N extends number}` ? N : number) :
  T extends true ? true :
  T extends false ? false :
  T extends Date ? string :
  T extends readonly (infer E)[] ? Sent<E>[] :
  T extends object ? { [K in keyof T]: Sent<T[K]> } :
  T;

interface Options<F extends AppFunction> {
  title?: string;
  page?: boolean | { visibility: ("model" | "app")[] };
  content?: [FunctionOutput<F>] extends [string | void | undefined] ? never : (output: Sent<FunctionOutput<F>>) => Awaitable<string | ContentBlock[]>;
}

interface WriteOptions<F extends AppFunction> extends Options<F> {
  idempotent?: boolean;
}

type Declared<F, E extends Effect> = HolonFn<FunctionInput<F>, FunctionOutput<F>, E, F>;

interface Fn {
  read<F extends AppFunction>(run: F & Unconfirmed<F>, options?: Options<F>): F & Declared<F, "read">;
  write<F extends AppFunction>(run: F & Unconfirmed<F>, options?: WriteOptions<F>): F & Declared<F, "write">;
  write<F extends AppFunction>(run: F & (ConfirmedPayload<F> extends false ? "a function that takes Confirmed<T>, as one with a confirm option must" : unknown), options: WriteOptions<F> & { confirm: ConfirmCallback<F> }): Declared<F, "write">;
  destructive<F extends AppFunction>(run: F, options: WriteOptions<F> & { confirm: ConfirmedPayload<F> extends false ? false | "a callback, once the function takes Confirmed<T>" : ConfirmCallback<F> }): Declared<F, "destructive"> & (ConfirmedPayload<F> extends false ? F : unknown);
}

/** What a function's types say: its description, its schemas, and whether it returns text or takes `Confirmed<T>`. */
export interface Signature {
  description: string;
  inputSchema?: JsonSchemaType;
  outputSchema?: JsonSchemaType;
  text?: boolean;
  confirmed?: boolean;
}

/** The signatures of one file's functions, by name. */
export type Signatures = Readonly<Record<string, Signature>>;

type Functions = Readonly<Record<string, HolonFn>>;

/** An app's identity, its functions, and what else its MCP server offers. */
export interface AppConfig<F extends Functions = Functions> {
  name: string;
  version: string;
  description: string;
  title?: string;
  websiteUrl?: string;
  icons?: Icon[];
  instructions?: string;
  /** The app's page: the directory of its files or its one HTML file, as a file URL, or a `Page` of `createPage`. */
  page?: Page | URL;
  extensions?: readonly ServerExtension[];
  /**
   * Adds what is not a function, such as a resource, to the server made for each request. A tool registered here is the
   * MCP SDK's alone: nothing reduces its results to a type, asks for confirmation, or holds it to its annotations.
   */
  setup?: (server: McpServer, page?: Page) => void;
  functions: F;
}

interface Declaration extends WriteOptions<() => unknown> {
  name: string;
  effect: Effect;
  run: (...args: unknown[]) => unknown;
  confirm?: false | ((...args: unknown[]) => Awaitable<string | Prompt<unknown>>);
}

const declarations = new WeakMap<object, Declaration>();

function declare(effect: Effect, run: Declaration["run"], options: Omit<Declaration, "name" | "effect" | "run"> = {}): Declaration["run"] {
  const already = declarations.get(run);
  if (already) throw new TypeError(`${already.name} is already declared with fn.${already.effect}`);
  const guarded = (...args: unknown[]): unknown => {
    checkCall(`${declaration.name}, which is declared ${effect}`, effect);
    return runAs(declaration.name, effect, () => run(...args));
  };
  const declaration: Declaration = { ...options, name: run.name || "a function", effect, run: guarded };
  const declared = options.confirm ? () => refuse(`${declaration.name} asks its caller first, so it runs only as a tool call`) : guarded;
  declarations.set(declared, declaration);
  return declared;
}

/**
 * Declares an app's functions: `fn.read` one that changes nothing, `fn.write` one that changes something, and
 * `fn.destructive` one that can destroy something. Callers see which as MCP's `readOnlyHint` and `destructiveHint`, where
 * a write counts as only adding. The doc comment above a function is its description, its written types are its schemas,
 * and one that takes `Confirmed<T>` needs `confirm`, which returns the question to ask first.
 *
 * `content` replaces the JSON text that a caller reads beside the result, `page` shows the app's page with it, and
 * `idempotent` says that repeating a call changes nothing more.
 *
 * While a function runs, calling a function or another app's tool of a stronger effect is refused, in work that it
 * started too: a queue's worker that a function starts runs every job as that function, so start one with the app. A
 * tool without MCP annotations is let through, and a function that changes data itself, or through an ordinary function,
 * is not noticed: only its author can keep that promise.
 *
 * `confirm` and `content` run as read functions. `confirm` may run again once the caller accepts, and the function
 * receives the latest value, so name in the question whatever must not change in between. A function with `confirm` runs
 * only as a tool call; code it shares goes in an ordinary function.
 */
export const fn: Fn = {
  read: declare.bind(undefined, "read"),
  write: declare.bind(undefined, "write"),
  destructive: declare.bind(undefined, "destructive"),
} as Fn;

function callerFile(): string {
  const { scriptName } = getCallSites({ sourceMap: false }).find(({ scriptName }) => scriptName !== import.meta.url)!;
  return scriptName.startsWith("file:") ? fileURLToPath(scriptName) : scriptName;
}

const derived = new Map<string, Signatures>();

function signaturesOf(file: string): Signatures {
  const within = (bundle: DerivedBundle | undefined, root: string) => bundle?.files[relative(root, file).split(sep).join("/")];
  const given = within(Reflect.get(globalThis, Symbol.for("holon.signatures")), process.cwd());
  if (given) return given;
  let root = dirname(file);
  while (!existsSync(join(root, "package.json")) && dirname(root) !== root) root = dirname(root);
  const built = join(root, ".holon", "signatures.json");
  const found = derived.get(file) ?? within(existsSync(built) ? JSON.parse(readFileSync(built, "utf8")) : undefined, root) ?? derive(file);
  derived.set(file, found);
  return found;
}

const sorted = (_: string, value: unknown): unknown =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : value;

type Confirm = (name: string, input: unknown, question: string, raw: ServerContext) => Promise<true | ToolErrorResult | InputRequiredResult>;

function confirmations(): Confirm {
  let codec: RequestStateCodec<string> | undefined;
  return async (name, input, question, raw) => {
    codec ??= createRequestStateCodec<string>({
      key: crypto.getRandomValues(new Uint8Array(32)),
      bind: ({ http = {} }) => {
        const { principal, caller } = getContext(http);
        return JSON.stringify([principal?.issuer, principal?.subject, principal?.clientId, principal?.actor, caller]);
      },
    });
    const call = new TextEncoder().encode(JSON.stringify([name, input, question], sorted));
    const current = Buffer.from(await crypto.subtle.digest("SHA-256", call)).toString("base64url");
    const state = raw.mcpReq.requestState<unknown>();
    const asked = typeof state === "string" ? await codec.verify(state, raw).catch(() => undefined) : undefined;
    const answer = inputResponse(raw.mcpReq.inputResponses, "confirm");
    if (asked === current && answer.kind === "elicit") {
      const sent = raw.mcpReq.inputResponses?.confirm;
      const content = sent instanceof Object && "content" in sent ? sent.content : undefined;
      return (answer.action === "accept" && isDeepStrictEqual(content ?? {}, {})) || failure(`${name} was not confirmed, so it did nothing.`);
    }
    return inputRequired({
      inputRequests: { confirm: inputRequired.elicit({ message: question, requestedSchema: { type: "object", properties: {} } }) },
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
    .map(part => part.replace(/\/([^/]*): False boolean schema\.$/, ': Unexpected argument "$1"').replace(/^#(\/|: )/, ""))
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

function declaredOnly(value: unknown, schema: JsonSchemaType, defs: JsonSchemaType["$defs"] = schema.$defs): unknown {
  const reduced = (member: unknown, held: JsonSchemaType | boolean | undefined) => (typeof held === "object" ? declaredOnly(member, held, defs) : member);
  if (schema.$ref) return reduced(value, defs?.[schema.$ref.slice("#/$defs/".length)]);
  if (schema.anyOf) {
    const fitting: unknown[] = [];
    for (const branch of schema.anyOf) {
      if (typeof branch !== "object") continue;
      const fits = branches.get(branch) ?? validator.getValidator({ ...branch, $defs: defs });
      branches.set(branch, fits);
      try {
        const sent = wire(reduced(value, branch));
        if (fits(sent).valid && !fitting.some(other => isDeepStrictEqual(other, sent))) fitting.push(sent);
      } catch {
        continue;
      }
    }
    if (fitting.length < 2) return fitting.length ? fitting[0] : value;
    const complete = fitting.filter(sent => fitting.every(other => Object.keys(Object(other)).every(key => Object.hasOwn(Object(sent), key))));
    if (complete.length === 1) return complete[0];
    const whole = wire(value);
    if (fitting.some(sent => isDeepStrictEqual(sent, whole))) return whole;
    throw new Error("ambiguous union result with multiple matching branches; add a discriminant or return only declared fields");
  }
  if (Array.isArray(value)) return schema.type === "array" ? value.map(item => reduced(item, schema.items)) : value;
  if (schema.type !== "object" || typeof value !== "object" || value === null) return value;
  const { properties = {}, additionalProperties } = schema;
  const kept: [string, unknown][] = [];
  for (const [key, member] of Object.entries(value)) {
    const held = Object.hasOwn(properties, key) ? properties[key] : additionalProperties;
    if (held) kept.push([key, reduced(member, held)]);
  }
  return Object.fromEntries(kept);
}

const blocks = (value: string | ContentBlock[]): ContentBlock[] => (typeof value === "string" ? [{ type: "text", text: value }] : value);

const failure = (message: string): ToolErrorResult => ({ isError: true, content: blocks(message) });

const oneLine = (text: string): string =>
  text.slice(0, 4096).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);

function failed(name: string, error: unknown): ToolErrorResult {
  try {
    if (error instanceof ToolError) return { ...failure(error.message), ...(error.data && { structuredContent: wire(error.data) }) };
  } catch (unsent) {
    error = unsent;
  }
  const reference = crypto.randomUUID();
  console.error(`${name} failed (${reference})\n  ${oneLine(error instanceof Error ? `${error.name}: ${error.message}` : String(error))}`);
  return failure(`${name} failed. The app's logs have the cause, under ${reference}.`);
}

function tool(name: string, declaration: Declaration | undefined, signature: Signature | undefined, page: Page | undefined, confirmed: Confirm): (server: McpServer) => void {
  if (!declaration) throw new TypeError(`${name} must be declared with fn.read, fn.write, or fn.destructive`);
  if (!signature) throw new TypeError(`${name} is not in the signatures read for this file; read them again`);
  declaration.name = name;
  const { effect, run, title, content, idempotent, confirm } = declaration;
  const { description, inputSchema, outputSchema, text } = signature;
  if (Boolean(confirm) !== Boolean(signature.confirmed)) throw new TypeError(`${name}: a confirm callback and a Confirmed<T> parameter go together`);
  if (effect === "destructive" && confirm === undefined) throw new TypeError(`${name} is destructive: give it a confirm callback, or confirm: false`);
  if (declaration.page && !page) throw new TypeError(`${name} uses page, but no page was configured`);

  const answering = <R>(render: (returned: unknown) => Awaitable<R>) => async (input: unknown, raw: ServerContext): Promise<R | ToolErrorResult | InputRequiredResult> => {
    try {
      const context: Context = { ...getContext(raw.http ?? {}), signal: raw.mcpReq.signal, mcp: raw };
      const given = inputSchema ? [input] : [];
      let proof: Confirmed<unknown> | undefined;
      if (confirm) {
        const returned = await runAs(`${name}'s confirm`, "read", () => confirm(...structuredClone(given), context));
        const { question, value } = typeof returned === "string" ? ask(returned) : returned;
        if (!question.trim()) throw new Error(`${name}'s confirm returned no question`);
        const settled = await confirmed(name, input, question, raw);
        if (settled !== true) return settled;
        proof = { ...context, value };
      }
      context.signal.throwIfAborted();
      return await render(await run(...given, proof ?? context));
    } catch (error) {
      return raw.mcpReq.signal.aborted ? failure(`${name} was cancelled.`) : failed(name, error);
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
    _meta: {
      ...(declaration.page && page && { ui: { ...page.meta.ui, ...(declaration.page !== true && declaration.page) } }),
      "sh.holon/fn": { effect, output: outputSchema ? "object" : text ? "text" : "void", confirm: Boolean(confirm) },
    },
  };
  if (!outputSchema) {
    const answer = answering(returned => {
      if (!text || returned === undefined) return { content: [] };
      if (typeof returned !== "string") throw new Error(`${name} returned a ${typeof returned}, and its signature says string`);
      return { content: blocks(returned) };
    });
    return server => void server.registerTool(name, config, answer);
  }
  const output = fromJsonSchema<Record<string, unknown>>(outputSchema, explaining);
  const answer = answering(async returned => {
    const checked = await output["~standard"].validate(wire(declaredOnly(returned, outputSchema)));
    if (checked.issues) throw new Error(`${name} returned a value its signature does not describe: ${checked.issues[0]?.message}`);
    return { structuredContent: checked.value, ...(content && { content: blocks(await runAs(`${name}'s content`, "read", () => content(structuredClone(checked.value)))) }) };
  });
  return server => void server.registerTool(name, { ...config, outputSchema: output }, answer);
}

function resolvePage(page: Page | URL | undefined): { page?: Page; frontend?: URL } {
  if (!(page instanceof URL)) return { page };
  if (page.protocol !== "file:") throw new TypeError("page URL must use the file: protocol");
  if (/\.html?$/i.test(page.pathname)) return { page: createPage(page), frontend: new URL("./", page) };
  const frontend = new URL(page.href.replace(/\/?$/, "/"));
  return { page: createPage(new URL("index.html", frontend)), frontend };
}

/**
 * An app: an MCP server made of typed functions. Default-export it from the app's module for `holon-serve` and Holon to run,
 * or pass it to `testApp`.
 */
export class App<const F extends Functions = Functions> implements McpHttpHandler {
  readonly functions: F;
  /** The directory of the page's files, when `page` is a file URL. */
  readonly frontend?: URL;
  readonly fetch: McpHttpHandler["fetch"];
  readonly close: McpHttpHandler["close"];
  readonly notify: McpHttpHandler["notify"];
  readonly bus: McpHttpHandler["bus"];
  readonly createServer: () => McpServer;

  constructor({ name, version, description, title, websiteUrl, icons, instructions, page: shown, extensions = [], setup, functions }: AppConfig<F>) {
    const signatures = signaturesOf(callerFile());
    const { page, frontend } = resolvePage(shown);
    const confirmed = confirmations();
    const tools = Object.entries(functions).map(([name, declared]) => tool(name, declarations.get(declared), signatures[name], page, confirmed));
    this.functions = functions;
    this.frontend = frontend;
    this.createServer = () => {
      const server = new McpServer({ name, version, description, title, websiteUrl, icons }, { instructions, extensions: [...(page ? [page] : []), ...extensions] });
      for (const register of tools) register(server);
      setup?.(server, page);
      return server;
    };
    void this.createServer().close();
    const handler = createMcpHandler(this.createServer);
    ({ close: this.close, notify: this.notify, bus: this.bus } = handler);
    this.fetch = (request, { authInfo, ...options } = {}) => handler.fetch(request, { ...options, ...(authInfo && { authInfo: { ...authInfo, token: "" } }) });
  }
}
