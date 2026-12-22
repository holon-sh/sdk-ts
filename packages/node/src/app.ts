import { fileURLToPath } from "node:url";
import { createMcpHandler, createRequestStateCodec, fromJsonSchema, inputRequired, inputResponse, isCallToolResult, McpServer } from "@modelcontextprotocol/server";
import type { CallToolResult, ContentBlock, CreateMcpHandlerOptions, Icon, InputRequiredResult, McpHttpHandler, McpRequestContext, McpServerOptions, RequestStateCodec, ServerContext, ServerExtension, ToolAnnotations } from "@modelcontextprotocol/server";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";
import { getContext, type Caller, type Principal } from "./context.js";
import { createPage, type Page } from "./page.js";
import { derive } from "./signatures.js";
import { trace } from "./telemetry.js";

type Awaitable<T> = T | Promise<T>;

/** An app's identity: what its MCP server reports of itself. A server.json has these members too. */
export interface Manifest { name: string; version: string; description: string; title?: string; websiteUrl?: string; icons?: Icon[] }

/**
 * What a function receives after its input. `principal` is who the call acts for, a person or a service, and `caller`
 * the app that made it, as Holon admitted them: who may call is the installation's decision, so either may be null.
 * `origin` is the address the app was reached at, and `mcp` the MCP SDK's own context, for what this one leaves out.
 */
export interface Context {
  readonly principal: Principal | null;
  readonly caller: Caller | null;
  readonly origin: string | null;
  /** Aborted when the caller cancels or leaves. */
  readonly signal: AbortSignal;
  readonly mcp: ServerContext;
}

/**
 * A function an app offers. It takes an object of named arguments and then its context, or its context alone, or
 * nothing, and returns an object, text or nothing: both are read from its types, and its description from the doc
 * comment above it.
 */
// A function's parameters are checked where it is defined; here they only have to be a function's.
export type AppFunction = (input: never, ctx: Context) => unknown;
// What a caller sends a function, which is nothing when it takes its context alone.
type Input<F> = F extends (...args: infer P) => unknown ? (P extends [] ? undefined : P[0] extends Context ? undefined : P[0]) : never;
/** A check of a function's own: it is asked with a copy of the arguments, where the function takes any, and the context. */
export type Check<F, R> = [Input<F>] extends [undefined] ? (ctx: Context) => Awaitable<R> : (input: Input<F>, ctx: Context) => Awaitable<R>;
type Output<F> = F extends (...args: never[]) => infer R ? Awaited<R> : never;

/** What a function's declaration may add, whatever it does. */
export interface Declared<F extends AppFunction> {
  title?: string;
  /**
   * Whether this caller may use the function with this input, by what only the app knows, such as who owns a record.
   * It is asked before `confirm` and the function, and only `true` allows; a caller it refuses is told only that the
   * function is not allowed, unless it throws a ToolError, whose words are sent. Who may reach the function at all, and
   * with which scopes or from which apps, is set on the installation and changes without the code: it is not decided here.
   */
  authorize?: Check<F, boolean>;
  /** Show the app's page with the function's result in MCP Apps hosts, to the model, the page or both. */
  page?: boolean | { visibility: ("model" | "app")[] };
  /** What a model reads beside a structured result, made from a copy of it. Without it, the result as JSON. */
  content?: (output: Output<F>) => Awaitable<string | ContentBlock[]>;
  /** The rest of what `registerTool` takes that is the app's to say, as the MCP SDK defines it. */
  mcp?: { icons?: Icon[]; _meta?: Record<string, unknown> };
}
/** What a function that changes something may add. */
export interface Changing<F extends AppFunction> extends Declared<F> {
  /** Calling it again with the same input changes nothing more. */
  idempotent?: boolean;
  /**
   * Ask the caller before running, with the question this returns. The function is called only for an accept of that
   * question about those arguments from that caller. An accept can be sent again until it expires, so a function that
   * must not repeat keeps its own record. Callers admitted without an identity are one caller.
   */
  confirm?: Check<F, string> | false;
}
/** A function that may remove or overwrite says whether it asks first. */
export interface Destroying<F extends AppFunction> extends Changing<F> { confirm: Check<F, string> | false }

/**
 * A function with `authorize` or `confirm`. It runs only when the app is called: calling it from code would skip both,
 * so its type refuses the call, with this sentence as the reason.
 */
export type Guarded<F> = F extends (...args: infer P) => infer R ? (this: "A function with authorize or confirm runs only when the app is called", ...args: P) => R : never;

type Options = Changing<AppFunction>;
type Effect = "read" | "write" | "destructive";
const declared = new WeakMap<AppFunction, { effect: Effect; fn: AppFunction; options: Options }>();
const allowed = ["title", "authorize", "page", "content", "mcp"];
const unknownKey = (given: object, known: readonly string[]) => Object.keys(given).find(key => !known.includes(key));
const plain = (value: unknown): value is object => typeof value === "object" && value !== null && [Object.prototype, null].includes(Object.getPrototypeOf(value) as object | null);

function declare<F extends AppFunction>(effect: Effect, fn: F, options: Options = {}): F {
  if (typeof fn !== "function") throw new TypeError(`${effect} takes the function it declares`);
  // A second declaration would replace the first, and with it what the first asks before the function runs.
  if (declared.has(fn)) throw new TypeError(`A function is declared once: this one is already declared ${declared.get(fn)!.effect}`);
  // Only an object's own members are kept, so one that inherits its checks would lose them unnoticed.
  if (!plain(options)) throw new TypeError(`${effect} takes its options as a plain object`);
  // What is checked below is what is kept: the object's own members, as they are now.
  options = { ...options };
  const unknown = unknownKey(options, effect === "read" ? allowed : [...allowed, "idempotent", "confirm"]);
  if (unknown) throw new TypeError(`A ${effect} function does not take ${unknown}`);
  // A check that is named and missing is a mistake, not a function without one.
  for (const key of ["authorize", "confirm", "content"] as const) {
    if (key in options && typeof options[key] !== "function" && !(key === "confirm" && options[key] === false)) throw new TypeError(`${key} is a function${key === "confirm" ? ", or false" : ""}`);
  }
  if (effect === "destructive" && !("confirm" in options)) throw new TypeError("A destructive function says whether it asks first: give confirm a question, or false");
  if (options.mcp !== undefined && (!plain(options.mcp) || unknownKey(options.mcp, ["icons", "_meta"]))) throw new TypeError("mcp takes icons and _meta");
  if (options.mcp?._meta && "ui" in options.mcp._meta) throw new TypeError("page names a function's view: leave ui out of _meta");
  const guarded = Boolean(options.authorize || options.confirm);
  // The function is still one, and calling it runs it, unless that would go around what it asks first.
  const made = ((input: never, ctx: Context) => {
    if (guarded) throw new TypeError("A function with authorize or confirm runs only when the app is called, as testApp calls it: calling it here would skip both. Code that needs the same work must make the same checks");
    return fn(input, ctx);
  }) as F;
  declared.set(made, { effect, fn, options: Object.freeze(options) });
  return made;
}

/**
 * Declares that a function changes nothing outside its result. A function declared by none of `read`, `write` and
 * `destructive` says nothing, and its callers assume the most: that it may change or remove anything.
 *
 * ```ts
 * /** Greet someone by name. *\/
 * const greet = read(({ name }: { name: string }) => ({ result: `Hello, ${name}!` }));
 * ```
 */
export function read<F extends AppFunction>(fn: F, options?: Declared<F> & { authorize?: never }): F;
export function read<F extends AppFunction>(fn: F, options: Declared<F>): Guarded<F>;
export function read(fn: AppFunction, options?: object): unknown { return declare("read", fn, options as Options); }
/** Declares that a function adds or updates, and removes nothing. */
export function write<F extends AppFunction>(fn: F, options?: Changing<F> & { authorize?: never; confirm?: false }): F;
export function write<F extends AppFunction>(fn: F, options: Changing<F>): Guarded<F>;
export function write(fn: AppFunction, options?: object): unknown { return declare("write", fn, options as Options); }
/** Declares that a function may remove or overwrite. */
export function destructive<F extends AppFunction>(fn: F, options: Destroying<F> & { authorize?: never; confirm: false }): F;
export function destructive<F extends AppFunction>(fn: F, options: Destroying<F>): Guarded<F>;
export function destructive(fn: AppFunction, options: object): unknown { return declare("destructive", fn, options as Options); }

/**
 * A failure the caller should read: its message becomes the function's error result, and `data` its structured content,
 * sent as its JSON with no signature to check it against. Anything else a function throws is the app's own fault, so
 * the caller is told only that it failed, with a reference to find the cause in the app's logs.
 */
export class ToolError extends Error {
  readonly data?: Record<string, unknown>;
  constructor(message: string, options?: { data?: Record<string, unknown>; cause?: unknown }) {
    super(message, { cause: options?.cause });
    this.name = "ToolError";
    this.data = options?.data;
  }
}

/** What is read from a function: its doc comment, and its parameter and result types as JSON Schema. */
export interface Signature {
  description: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  /** The function returns text, which is sent as it is. One that returns neither text nor an object sends nothing. */
  text?: boolean;
}
/** The signatures of an app's functions, by name. */
export type Signatures = Readonly<Record<string, Signature>>;

// The names every object has or JavaScript calls implicitly, which a generated client cannot offer as methods.
const reserved = new Set([...Object.getOwnPropertyNames(Object.prototype), "then", "toJSON"]);
// https://modelcontextprotocol.io/specification/2026-07-28/server/tools#tool-names
const named = /^[A-Za-z0-9_.-]{1,128}$/;
// @cfworker/json-schema needs no eval, which contract evaluation and an MCP Apps host's CSP both forbid.
const validator = new CfWorkerJsonSchemaValidator();

export interface AddOptions {
  /** The app's page, for the functions that show it. */
  page?: Page;
  /** The request the server was created for, as `createMcpHandler` gives it to a factory. */
  request?: McpRequestContext;
  /** How long a caller has to answer a function's `confirm`, in seconds: ten minutes unless given. */
  confirmWithin?: number;
}

function register(signatures: Signatures, sealer: Sealer, server: McpServer, functions: Readonly<Record<string, AppFunction>>, options: AddOptions = {}): void {
  const unknown = plain(options) ? unknownKey(options, ["page", "request", "confirmWithin"]) : "options that are not a plain object";
  if (unknown) throw new TypeError(`addFunctions does not take ${unknown}`);
  const { confirmWithin = 600 } = options;
  if (!(Number.isInteger(confirmWithin) && confirmWithin > 0)) throw new TypeError("confirmWithin is a whole number of seconds, at least 1");
  const confirmation = sealer();
  // A confirm's sealed question goes to the function it was asked for and to nothing else, before any check of the
  // app's own: that check sees only the app's own state, and no other tool sees a state it did not make.
  server.server.use("tools/call", (request, ctx, next) => {
    const state = ctx.mcpReq.requestState<unknown>();
    const called = (request.params as { name?: unknown } | undefined)?.name;
    if (typeof called !== "string" || !Object.hasOwn(functions, called) || !declared.get(functions[called]!)?.options.confirm) return next(request, ctx);
    const sealed = typeof state === "string" && state.startsWith(SEAL) ? state : undefined;
    // It rides on the request itself, under a key of this module's own, so a copy of the request carries it too.
    return next(request, { ...ctx, mcpReq: { ...ctx.mcpReq, ...(sealed && { requestState: () => undefined }), [asking]: { sealed } } as typeof ctx.mcpReq });
  });
  for (const [name, fn] of Object.entries(functions)) {
    if (!named.test(name)) throw new TypeError(`Function name ${JSON.stringify(name)} must be 1 to 128 of the characters A-Z, a-z, 0-9, _, - and .`);
    if (reserved.has(name)) throw new TypeError(`Function name ${name} is a name JavaScript gives or calls on every object; choose another`);
    if (typeof fn !== "function") throw new TypeError(`${name} must be a function`);
    const signature = signatures[name];
    if (!signature) throw new TypeError(`${name} is not among the functions read from this app's source: list it by name where defineApp or addFunctions is called`);
    const { effect, fn: run = fn, options: stated = {} as Options } = declared.get(fn) ?? {};
    if (stated.page && !options.page) throw new TypeError(`${name} shows the app's page, but the app defines none: give defineApp its page`);
    const output = signature.outputSchema && fromJsonSchema(signature.outputSchema as never, validator);
    if (stated.content && !output) throw new TypeError(`${name} returns ${signature.text ? "text, which is sent as it is" : "nothing"}: content is for a function that returns an object`);

    // A function with no input takes its context alone, and so do its checks. Each check is given its own copy of the
    // arguments: what one is asked about is what the function gets.
    const given = (input: unknown, ctx: Context, copy = false) => (signature.inputSchema ? [copy ? structuredClone(input) : input, ctx] : [ctx]);
    const call = async (input: unknown, raw: ServerContext): Promise<unknown> => {
      try {
        const ctx = context(raw);
        if (stated.authorize) {
          let allowed: unknown = false;
          try {
            allowed = await (stated.authorize as (...args: unknown[]) => unknown)(...given(input, ctx, true));
          } catch (error) {
            if (error instanceof ToolError) throw error;
            // A check that fails says no more than one that refuses, or its failing would tell which records exist.
            report(`${name} refused: its authorize failed`, error);
          }
          if (allowed !== true) return failure(`${name} is not allowed for this caller.`);
        }
        if (stated.confirm) {
          // A connection from before 2026-07-28 is asked in the course of the call, and keeps no state between rounds.
          const legacy = !((server.server.getNegotiatedProtocolVersion() ?? "") >= "2026-07-28");
          if (legacy && !server.server.getClientCapabilities()?.elicitation) return failure(`${name} asks its caller to confirm first, which this client cannot do.`);
          const settled = await confirmation.settle(name, input, await (stated.confirm as (...args: unknown[]) => Awaitable<string>)(...given(input, ctx, true)), raw, { legacy, within: confirmWithin });
          if (settled !== true) return settled;
        }
        // A caller who has left is not there to have asked for it.
        ctx.signal.throwIfAborted();
        const value = await (run as (...args: unknown[]) => unknown)(...given(input, ctx));
        if (!output) {
          // A function typed as returning nothing sends nothing, whatever a value typed any brought back.
          if (!signature.text || value === undefined) return { content: [] };
          if (typeof value !== "string") throw new Error(`${name} returned a value its signature does not describe: it returns text`);
          return { content: blocks(value) };
        }
        if (value === undefined) throw new Error(`${name} returned nothing, and its signature says it returns an object`);
        // What is sent is the value as JSON carries it, whatever its toJSON or getters make of it, and of that only
        // what the function's type declares: a row with more columns than its type sends the ones the type names.
        let sent: unknown = JSON.parse(JSON.stringify(value));
        let checked = await output["~standard"].validate(sent);
        if (checked.issues) checked = await output["~standard"].validate((sent = declaredOnly(sent, signature.outputSchema!)));
        if (checked.issues) throw new Error(`${name} returned a value its signature does not describe: ${checked.issues.map(issue => issue.message).join("; ")}`);
        if (!stated.content) return { structuredContent: sent };
        const result = { structuredContent: sent, content: JSON.parse(JSON.stringify(blocks(await stated.content(structuredClone(sent) as never)))) as unknown };
        if (!isCallToolResult(result)) throw new Error(`${name}'s content returned something other than text or content blocks`);
        return result;
      } catch (error) {
        // A call its caller gave up on did not fail: there is nobody to tell, and nothing to look for in the logs.
        if (raw.mcpReq.signal.aborted) return failure(`${name} was cancelled.`);
        return failed(name, error);
      }
    };
    const annotations: ToolAnnotations | undefined = effect && {
      readOnlyHint: effect === "read",
      ...(effect !== "read" && { destructiveHint: effect === "destructive" }),
      ...(stated.idempotent !== undefined && { idempotentHint: stated.idempotent }),
    };
    const view = stated.page && options.page && { ui: { ...options.page.meta.ui, ...(typeof stated.page === "object" && { visibility: stated.page.visibility }) } };
    const config = {
      ...(stated.title && { title: stated.title }),
      description: signature.description,
      ...(output && { outputSchema: output }),
      ...(annotations && { annotations }),
      ...(stated.mcp?.icons && { icons: stated.mcp.icons }),
      ...((stated.mcp?._meta || view) && { _meta: { ...stated.mcp?._meta, ...view } }),
    };
    // registerTool's types tie a callback to its schemas; these were read from the function's own types.
    const registerTool = server.registerTool.bind(server) as (name: string, config: object, callback: (...args: never[]) => unknown) => unknown;
    if (signature.inputSchema) registerTool(name, { ...config, inputSchema: fromJsonSchema(signature.inputSchema as never, validator) }, (input: unknown, raw: ServerContext) => call(input, raw));
    else registerTool(name, config, (raw: ServerContext) => call(undefined, raw));
  }
}

export interface AppOptions {
  /**
   * The directory `holon-ui/vite` builds the app's page into: `new URL("./dist/", import.meta.url)`. With `dist`, `ui`
   * is the view's `_meta.ui`, such as its `csp`.
   */
  page?: URL | { dist: URL; ui?: Parameters<typeof createPage>[1] };
  /** How long a caller has to answer a function's `confirm`, in seconds: ten minutes unless given. */
  confirmWithin?: number;
  /** MCP extensions, such as `createEvents()`. */
  extensions?: readonly ServerExtension[];
  /** What `new McpServer(info, options)` takes besides extensions, such as `instructions`. */
  server?: Omit<McpServerOptions, "extensions">;
  /** What `createMcpHandler(factory, options)` takes. */
  handler?: CreateMcpHandlerOptions;
  /**
   * Whatever else the MCP SDK does: called with each McpServer the app creates, after its functions are registered,
   * and once as the app is defined. What it registers, it registers before it returns.
   */
  setup?: (server: McpServer, extra: { request?: McpRequestContext; page?: Page }) => void;
}

declare const types: unique symbol;
/** An app: the handler `createMcpHandler` returns, which `holon dev`, `holon-serve` and `holon types` take as a module's default export. */
export type DefinedApp<F = Record<string, AppFunction>> = McpHttpHandler & {
  readonly [types]?: F;
  /** The directory of the page's files, when the app has a page. */
  readonly frontend?: URL;
  /** A new McpServer with everything the app defines, as the factory `createMcpHandler` takes. */
  createServer(request?: McpRequestContext): McpServer;
};
/** Defines an app from its functions, by name. The result is the module's default export. */
export type DefineApp = <const F extends Readonly<Record<string, AppFunction>>>(manifest: Manifest, functions: F, options?: AppOptions) => DefinedApp<F>;
/** Registers functions on an McpServer made with the MCP SDK, each with `server.registerTool`. */
export type AddFunctions = (server: McpServer, functions: Readonly<Record<string, AppFunction>>, options?: AddOptions) => void;

// What reads a file's functions for it. Where an app is evaluated without the file system, as the CLI does to read its
// contract, whoever evaluates it reads them and leaves them here, on the file's import.meta.
interface Placed { url?: string; holon?: { signatures?: () => Signatures } }
const files = new Map<string, { defineApp: DefineApp; addFunctions: AddFunctions }>();
function placed(meta: ImportMeta, what: string) {
  const { url, holon } = (meta ?? {}) as Placed;
  if (typeof url !== "string" || !url.startsWith("file:")) throw new TypeError(`${what} takes import.meta first: the file its functions are written in, where their types are read`);
  let bound = files.get(url);
  if (!bound) files.set(url, (bound = bind(() => holon?.signatures?.() ?? derive(fileURLToPath(url)))));
  return bound;
}

/**
 * Defines an app from functions. Each becomes one tool of an MCP server, registered with the MCP SDK's
 * `server.registerTool`: its name is its name in the list, and its description and schemas are read from its doc
 * comment and types in the file `import.meta` names, when the app starts.
 *
 * ```ts
 * export default defineApp(import.meta, { name: "com.example/orders", version: "0.1.0", description: "Orders" }, { greet, remove });
 * ```
 */
export function defineApp<const F extends Readonly<Record<string, AppFunction>>>(meta: ImportMeta, manifest: Manifest, functions: F, options?: AppOptions): DefinedApp<F> {
  return placed(meta, "defineApp").defineApp(manifest, functions, options);
}

/** Registers functions on an McpServer made with the MCP SDK, each with `server.registerTool`, beside whatever else it has. */
export function addFunctions(meta: ImportMeta, server: McpServer, functions: Readonly<Record<string, AppFunction>>, options?: AddOptions): void {
  placed(meta, "addFunctions").addFunctions(server, functions, options);
}

/**
 * `defineApp` and `addFunctions` for signatures already in hand, without reading any: what the two above are made of.
 */
export function bind(source: Signatures | (() => Signatures)): { defineApp: DefineApp; addFunctions: AddFunctions } {
  let read: Signatures | undefined;
  const signatures = () => (read ??= typeof source === "function" ? source() : source);
  // One key seals every question these functions ask, whichever server and request asks it.
  let sealing: Confirmations | undefined;
  const sealer: Sealer = () => (sealing ??= confirmations());
  const add: AddFunctions = (server, functions, options) => register(signatures(), sealer, server, functions, options);
  const defineApp: DefineApp = (manifest, given, definition = {}) => {
    if (typeof manifest?.name !== "string" || typeof manifest.version !== "string") throw new TypeError("defineApp needs the app's name and version");
    const unknown = plain(definition) ? unknownKey(definition, ["page", "confirmWithin", "extensions", "server", "handler", "setup"]) : "options that are not a plain object";
    if (unknown) throw new TypeError(`defineApp does not take ${unknown}`);
    const functions = Object.freeze({ ...given });
    const paged = definition.page instanceof URL ? { dist: definition.page } : definition.page;
    if (paged && !(paged.dist instanceof URL && paged.dist.protocol === "file:")) throw new TypeError("page is the directory the page is built into, as a file URL: new URL(\"./dist/\", import.meta.url)");
    const dist = paged && new URL(paged.dist.href.replace(/\/?$/, "/"));
    const page = dist && createPage(new URL("mcp/index.html", dist), paged.ui);
    const { name, version, title, description, websiteUrl, icons } = manifest;
    const info = { name, version, ...(title && { title }), ...(description && { description }), ...(websiteUrl && { websiteUrl }), ...(icons && { icons }) };
    const options: McpServerOptions = { ...definition.server, extensions: [...(page ? [page] : []), ...(definition.extensions ?? [])] };
    const createServer = (request?: McpRequestContext) => {
      const server = new McpServer(info, options);
      // What the server refuses before any function runs, such as a request state its own check turns down, is logged too.
      server.server.onerror ??= error => report("The app's MCP server reported an error", error);
      add(server, functions, { page, request, confirmWithin: definition.confirmWithin });
      const set: unknown = definition.setup?.(server, { request, page });
      if (set && typeof (set as { then?: unknown }).then === "function") throw new TypeError("setup registers what it adds before it returns: it cannot be async");
      return server;
    };
    // A definition the MCP SDK refuses fails here, where the app is defined, and not in its first request.
    void createServer().close();
    // What goes wrong outside a function, such as a setup that throws for one request, is logged like what fails inside one.
    const handler = createMcpHandler(createServer, { ...definition.handler, onerror: definition.handler?.onerror ?? (error => report("The app's MCP handler reported an error", error)) });
    // The context Holon signed for a request stays with the platform's own calls: nothing an app registers is handed it.
    const fetch: McpHttpHandler["fetch"] = (request, given) => handler.fetch(request, given?.authInfo ? { ...given, authInfo: { ...given.authInfo, token: "" } } : given);
    return Object.freeze({ ...handler, fetch, ...(dist && { frontend: new URL("web/", dist) }), createServer });
  };
  return { defineApp, addFunctions: add };
}

type Schema = { type?: string; properties?: Record<string, Schema>; additionalProperties?: Schema | boolean; items?: Schema; anyOf?: Schema[] };
const alternatives = new WeakMap<Schema, ReturnType<typeof validator.getValidator>>();
const typed = (value: unknown) => (value === null ? "null" : Array.isArray(value) ? "array" : typeof value);

// A value reduced to what a schema read from a type declares, for a value the schema does not accept as it is:
// TypeScript lets a value with more members stand for a type with fewer, and what is sent is the type's.
function declaredOnly(value: unknown, schema: Schema): unknown {
  if (schema.anyOf) {
    const fitting = schema.anyOf.filter(alternative => !alternative.type || alternative.type === typed(value) || (alternative.type === "integer" && typeof value === "number"));
    // Of the alternatives it fits, the one that keeps the most of it: another would leave out what the type declares.
    let most = value, size = -1;
    for (const alternative of fitting) {
      const reduced = declaredOnly(value, alternative), length = JSON.stringify(reduced).length;
      let check = alternatives.get(alternative);
      if (!check) alternatives.set(alternative, (check = validator.getValidator(alternative as never)));
      if (length > size && check(reduced).valid) [most, size] = [reduced, length];
    }
    return most;
  }
  if (schema.type === "array" && Array.isArray(value) && schema.items) return value.map(item => declaredOnly(item, schema.items!));
  if (schema.type !== "object" || !plain(value)) return value;
  const kept: [string, unknown][] = [];
  for (const [key, member] of Object.entries(value)) {
    const declares = schema.properties && Object.hasOwn(schema.properties, key) ? schema.properties[key] : schema.additionalProperties;
    if (declares) kept.push([key, declares === true ? member : declaredOnly(member, declares)]);
  }
  return Object.fromEntries(kept);
}

type Failure = CallToolResult & { content: [{ type: "text"; text: string }] };
const failure = (message: string, data?: Record<string, unknown>): Failure => ({ isError: true, content: [{ type: "text", text: message }], ...(data && { structuredContent: data }) });
const blocks = (value: string | ContentBlock[]): ContentBlock[] => (typeof value === "string" ? [{ type: "text", text: value }] : value);

function context(raw: ServerContext): Context {
  const { principal: admitted, caller, origin } = getContext(raw.http);
  // A principal names who it is; one that does not is nobody.
  const principal = admitted?.issuer && admitted.subject ? frozen(structuredClone(admitted)) : null;
  const authInfo = raw.http?.authInfo;
  // The context Holon signed for this request stays with the platform's own calls: a tool has no use for it.
  const mcp = authInfo ? { ...raw, http: { ...raw.http, authInfo: { ...authInfo, token: "" } } } : raw;
  return Object.freeze(Object.defineProperty({ principal, caller: caller && frozen({ ...caller }), origin, signal: raw.mcpReq.signal } as Context, "mcp", { value: mcp, enumerable: false }));
}
// Who is calling is the same for every check and for the function: none of them can change it for the next.
function frozen<T>(value: T): T {
  if (typeof value === "object" && value !== null) for (const member of Object.values(Object.freeze(value))) frozen(member);
  return value;
}

// What a function's failure tells its caller: a ToolError's own words, and of anything else only that it failed.
function failed(what: string, error: unknown): Failure {
  try {
    if (error instanceof ToolError) {
      const data: unknown = error.data === undefined ? undefined : JSON.parse(JSON.stringify(error.data));
      if (data !== undefined && !plain(data)) throw new TypeError("A ToolError's data is an object that JSON can carry");
      const refused = failure(String(error.message), data as Record<string, unknown> | undefined);
      if (error.cause !== undefined) report(`${what} refused: ${error.message}`, error.cause);
      return refused;
    }
  } catch (unsent) {
    return crashed(what, unsent);
  }
  return crashed(what, error);
}

function crashed(what: string, cause: unknown): Failure {
  const reference = crypto.randomUUID();
  report(`${what} failed (${reference})`, cause);
  return failure(`${what} failed. The app's logs have the cause, under ${reference}.`);
}

// One entry on stderr: what failed, then the error and its causes, each as its name, its message on one line, and its
// stack. Nothing else of an error is printed, since what a library hangs on one may be a secret. An error can be
// anything, so printing one may itself fail, and then the entry says so.
function report(what: string, cause: unknown) {
  try {
    console.error(entry(what, cause));
  } catch {
    console.error(`${oneLine(String(what))}\n  (its cause could not be printed)`);
  }
}
function entry(what: string, cause: unknown): string {
  const traceId = trace.getActiveSpan()?.spanContext().traceId;
  const lines = [oneLine(what) + (traceId && /[^0]/.test(traceId) ? ` trace=${traceId}` : "")];
  if (cause === undefined) lines.push("  undefined");
  for (let error = cause, depth = 0; error !== undefined && depth < 5; depth++) {
    if (!(error instanceof Error)) {
      lines.push(`  ${oneLine(typeof error === "string" ? error : Object.prototype.toString.call(error))}`);
      break;
    }
    const message = String(error.message);
    lines.push(`  ${depth ? "caused by " : ""}${oneLine(`${error.name}: ${message}`)}`);
    // A stack repeats the message, whose text may be its caller's: the frames are what follows it.
    const stack = String(error.stack ?? ""), at = message ? stack.indexOf(message) : -1;
    // A message changed since the stack was read is not in it, and nothing then tells the message's own lines from frames.
    const frames = at < 0 && message ? [stack] : stack.slice(Math.max(at, 0) + (at < 0 ? 0 : message.length)).split("\n").filter(frame => /^\s+at /.test(frame));
    for (const frame of frames.slice(0, 40)) lines.push(`    ${oneLine(frame.trim())}`);
    error = error.cause;
  }
  return lines.join("\n");
}
// A message may carry text its caller chose; on one line of bounded length, with control characters spelled out, it cannot pass for another entry.
const oneLine = (text: string) => text.slice(0, 4096).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);

const SEAL = "holon-confirm.";
// Where a call's rounds of asking are kept on its request: the sealed state it carried, or what it was asked in passing.
const asking = Symbol("asking");
interface Asked { tool: string; sent: string; question: string; until: number }
interface Rounds { sealed?: string; asked?: Asked }
interface Confirmations {
  /** True once the caller has accepted this question about these arguments; otherwise the result to return instead of running. */
  settle(tool: string, sent: unknown, question: string, raw: ServerContext, how: { legacy: boolean; within: number }): Promise<true | CallToolResult | InputRequiredResult>;
}
type Sealer = () => Confirmations;

/**
 * A function's confirm, over MCP's input_required results. The question a caller accepts is sealed into the request state
 * with the tool, the arguments as sent, the caller it was asked of and when it stops counting, so an answer counts only
 * for that. A client cannot answer a question it was never asked, or carry an answer over to other arguments or another
 * caller.
 *
 * https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr
 */
function confirmations(): Confirmations {
  let codec: RequestStateCodec<Asked> | undefined;
  // One process serves every round of a question it asked. The key is made when the first is asked, not when the app is defined.
  const sealed = () => (codec ??= createRequestStateCodec<Asked>({
    key: crypto.getRandomValues(new Uint8Array(32)),
    // Each question says when it stops counting; no answer outlives a day.
    ttlSeconds: 86400,
    bind: ctx => {
      const { principal, caller } = getContext(ctx.http);
      return canonical([principal?.issuer ?? null, principal?.subject ?? null, principal?.clientId ?? null, principal?.actor ?? null, caller?.app ?? null]);
    },
  }));
  const digest = async (value: unknown) => Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(value)))).toString("base64url");
  return {
    async settle(tool, sent, question, raw, { legacy, within }) {
      if (typeof question !== "string" || !question.trim()) throw new Error(`${tool}'s confirm returned no question`);
      const rounds = (raw.mcpReq as { [asking]?: Rounds })[asking] ?? {};
      const now = Date.now() / 1000;
      const this_: Asked = { tool, sent: await digest(sent ?? {}), question: await digest(question), until: now + within };
      const asked = legacy ? rounds.asked : rounds.sealed ? await sealed().verify(rounds.sealed.slice(SEAL.length), raw).catch(() => undefined) : undefined;
      const answer = inputResponse(raw.mcpReq.inputResponses, "confirm");
      if (asked && asked.until >= now && asked.tool === this_.tool && asked.sent === this_.sent && asked.question === this_.question && answer.kind === "elicit") {
        return answer.action === "accept" ? true : failure(`${tool} was not confirmed, so it did nothing.`);
      }
      if (legacy) rounds.asked = this_;
      return inputRequired({
        inputRequests: { confirm: inputRequired.elicit({ message: question, requestedSchema: { type: "object", properties: {} } }) },
        ...(!legacy && { requestState: SEAL + (await sealed().mint(this_, raw)) }),
      });
    },
  };
}

// JSON with its members in order, and each number JSON cannot hold under its own name, so two values with one text are one value.
function canonical(value: unknown): string {
  if (typeof value === "number" && (!Number.isFinite(value) || Object.is(value, -0))) return Object.is(value, -0) ? "-0" : String(value);
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const members = Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`);
  return `{${members.join(",")}}`;
}
