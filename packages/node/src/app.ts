import { createMcpHandler, createRequestStateCodec, fromJsonSchema, inputRequired, inputResponse, McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { CallToolResult, ContentBlock, CreateMcpHandlerOptions, Icon, InputRequiredResult, McpHttpHandler, McpRequestContext, McpServerOptions, RequestStateCodec, ScopeChallengeHandler, ServerContext, ServerExtension, ToolAnnotations } from "@modelcontextprotocol/server";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";
import { getContext, type Caller, type Principal } from "./context.js";
import { createPage, type Page } from "./page.js";
import { trace } from "./telemetry.js";

type Awaitable<T> = T | Promise<T>;

/** An app's identity: what its MCP server reports of itself. A server.json has these members too. */
export interface Manifest { name: string; version: string; title?: string; description?: string; websiteUrl?: string; icons?: Icon[] }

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
 * A function an app offers. Its first parameter is an object of named arguments and its result an object, text or
 * nothing: `holon types generate` and `holon dev` read both from its types, and its description from its doc comment.
 */
// A function's parameters are checked where it is defined; here they only have to be a function's.
export type AppFunction = (input: never, ctx: Context) => unknown;
type Input<F> = F extends (...args: infer P) => unknown ? (P extends [] ? undefined : P[0]) : never;
type Output<F> = F extends (...args: never[]) => infer R ? Awaited<R> : never;

/** What a function's declaration may add, whatever it does. */
export interface Declared<F extends AppFunction> {
  title?: string;
  /**
   * Whether this caller may use the function with this input, by what only the app knows, such as who owns a record.
   * It is asked before `confirm` and the function. Who may reach the function at all is set on the installation.
   */
  authorize?: (input: Input<F>, ctx: Context) => Awaitable<boolean>;
  /** Show the app's page with the function's result in MCP Apps hosts, to the model, the page or both. */
  page?: boolean | { visibility: ("model" | "app")[] };
  /** What a model reads beside a structured result. Without it, the result as JSON. */
  content?: (output: Output<F>) => string | ContentBlock[];
  /** The rest of what `registerTool` takes, as the MCP SDK defines it. */
  mcp?: { icons?: Icon[]; scopeChallenge?: ScopeChallengeHandler; _meta?: Record<string, unknown> };
}
/** What a function that changes something may add. */
export interface Changing<F extends AppFunction> extends Declared<F> {
  /** Calling it again with the same input changes nothing more. */
  idempotent?: boolean;
  /**
   * Ask the caller before running, with the question this returns. The function is called only for an accept of that
   * question about those arguments from that caller. An accept can be sent again until it expires, so a function that
   * must not repeat keeps its own record.
   */
  confirm?: ((input: Input<F>, ctx: Context) => Awaitable<string>) | false;
}
/** A function that may remove or overwrite says whether it asks first. */
export interface Destroying<F extends AppFunction> extends Changing<F> { confirm: ((input: Input<F>, ctx: Context) => Awaitable<string>) | false }

type Options = Changing<AppFunction>;
const declared = new WeakMap<AppFunction, { effect: "read" | "write" | "destructive"; options: Options }>();
const allowed = ["title", "authorize", "page", "content", "mcp"];

function declare<F extends AppFunction>(effect: "read" | "write" | "destructive", fn: F, options: Options = {}): F {
  if (typeof fn !== "function") throw new TypeError(`${effect} takes the function it declares`);
  // A second declaration would replace the first, and with it what the first asks before the function runs.
  if (declared.has(fn)) throw new TypeError(`A function is declared once: this one is already declared ${declared.get(fn)!.effect}`);
  const unknown = Object.keys(options).find(key => !(effect === "read" ? allowed : [...allowed, "idempotent", "confirm"]).includes(key));
  if (unknown) throw new TypeError(`A ${effect} function does not take ${unknown}`);
  if (effect === "destructive" && options.confirm !== false && typeof options.confirm !== "function") throw new TypeError("A destructive function says whether it asks first: give confirm a question, or false");
  if (options.mcp?._meta && "ui" in options.mcp._meta) throw new TypeError("page names a function's view: leave ui out of _meta");
  // The function is still one: calling it runs it. What it declares is kept beside it.
  const made = ((input: never, ctx: Context) => fn(input, ctx)) as F;
  declared.set(made, { effect, options: Object.freeze({ ...options }) });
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
export function read<F extends AppFunction>(fn: F, options?: Declared<F>): F { return declare("read", fn, options as Options); }
/** Declares that a function adds or updates, and removes nothing. */
export function write<F extends AppFunction>(fn: F, options?: Changing<F>): F { return declare("write", fn, options as Options); }
/** Declares that a function may remove or overwrite. */
export function destructive<F extends AppFunction>(fn: F, options: Destroying<F>): F { return declare("destructive", fn, options as Options); }

/**
 * A failure the caller should read: its message becomes the function's error result, and `data` its structured content.
 * Anything else a function throws is the app's own fault, so the caller is told only that it failed, with a reference
 * to find the cause in the app's logs.
 */
export class ToolError extends Error {
  readonly data?: Record<string, unknown>;
  constructor(message: string, options?: { data?: Record<string, unknown>; cause?: unknown }) {
    super(message, { cause: options?.cause });
    this.name = "ToolError";
    this.data = options?.data;
  }
}

/** What `holon types generate` reads from a function: its doc comment, and its parameter and result types as JSON Schema. */
export interface Signature { description: string; inputSchema?: Record<string, unknown>; outputSchema?: Record<string, unknown> }
/** The signatures of an app's functions, by name, as the generated `#holon-sh` holds them. */
export type Signatures = Readonly<Record<string, Signature>>;

// The names JavaScript calls implicitly, which a generated client cannot offer as methods.
const reserved = new Set(["then", "toJSON", "toString", "valueOf", "toLocaleString"]);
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

function addFunctions(signatures: Signatures, server: McpServer, functions: Readonly<Record<string, AppFunction>>, options: AddOptions = {}): void {
  const { confirmWithin } = options;
  if (confirmWithin !== undefined && !(Number.isInteger(confirmWithin) && confirmWithin > 0)) throw new TypeError("confirmWithin is a whole number of seconds, at least 1");
  const confirmation = confirmations(functions, confirmWithin);
  for (const [name, fn] of Object.entries(functions)) {
    if (!named.test(name)) throw new TypeError(`Function name ${JSON.stringify(name)} must be 1 to 128 of the characters A-Z, a-z, 0-9, _, - and .`);
    if (reserved.has(name)) throw new TypeError(`Function name ${name} is a name JavaScript calls on every object; choose another`);
    if (typeof fn !== "function") throw new TypeError(`${name} must be a function`);
    const signature = signatures[name];
    if (!signature) throw new TypeError(`${name} has no generated signature yet: run holon types generate, or holon dev, which keeps them current`);
    const { effect, options: stated = {} as Options } = declared.get(fn) ?? {};
    if (stated.page && !options.page) throw new TypeError(`${name} shows the app's page, but the app defines none: give defineApp its page`);
    const output = signature.outputSchema && fromJsonSchema(signature.outputSchema as never, validator);

    const call = async (input: unknown, raw: ServerContext): Promise<unknown> => {
      const ctx = context(raw);
      try {
        if (stated.authorize && !(await stated.authorize(input as never, ctx))) return failure(`${name} is not allowed for this caller.`);
        if (stated.confirm) {
          if (options.request?.era === "legacy") return failure(`${name} asks its caller to confirm first, which this client cannot do.`);
          const settled = await confirmation.settle(name, input, await stated.confirm(input as never, ctx), raw);
          if (settled !== true) return settled;
        }
        const value = await fn(input as never, ctx);
        if (!output) {
          if (value !== undefined && typeof value !== "string") throw new Error(`${name} returned a value its signature does not describe: it returns text or nothing`);
          return { content: value === undefined ? [] : blocks(value) };
        }
        if (value === undefined) throw new Error(`${name} returned nothing, and its signature says it returns an object`);
        // What is checked is what is sent: the value as JSON carries it, whatever its toJSON or getters make of it.
        const sent: unknown = JSON.parse(JSON.stringify(value));
        const checked = await output["~standard"].validate(sent);
        if (checked.issues) throw new Error(`${name} returned a value its signature does not describe: ${checked.issues.map(issue => issue.message).join("; ")}`);
        return { structuredContent: sent, ...(stated.content && { content: blocks(stated.content(sent as never)) }) };
      } catch (error) {
        // The two errors the MCP SDK answers itself, with what a client acts on.
        if (error instanceof ProtocolError && (error.code === ProtocolErrorCode.UrlElicitationRequired || error.code === ProtocolErrorCode.MissingRequiredClientCapability)) throw error;
        if (error instanceof ToolError) {
          if (error.cause !== undefined) report(`${name} refused: ${error.message}`, error.cause);
          return failure(error.message, error.data);
        }
        return crashed(name, error);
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
      ...(stated.mcp?.scopeChallenge && { scopeChallenge: stated.mcp.scopeChallenge }),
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
/** Registers functions on an McpServer made with the MCP SDK, each with `server.registerTool`. Pass the same object each time, as a factory does. */
export type AddFunctions = (server: McpServer, functions: Readonly<Record<string, AppFunction>>, options?: AddOptions) => void;

/**
 * Binds `defineApp` and `addFunctions` to the signatures `holon types generate` read from an app's functions. The
 * generated `#holon-sh` calls this, and an app imports the two from there.
 */
export function bind(signatures: Signatures): { defineApp: DefineApp; addFunctions: AddFunctions } {
  const add: AddFunctions = (server, functions, options) => addFunctions(signatures, server, functions, options);
  const defineApp: DefineApp = (manifest, given, definition = {}) => {
    if (typeof manifest?.name !== "string" || typeof manifest.version !== "string") throw new TypeError("defineApp needs the app's name and version");
    const functions = Object.freeze({ ...given });
    const paged = definition.page instanceof URL ? { dist: definition.page } : definition.page;
    if (paged && !(paged.dist instanceof URL && paged.dist.protocol === "file:")) throw new TypeError("page is the directory the page is built into, as a file URL: new URL(\"./dist/\", import.meta.url)");
    const dist = paged && new URL(paged.dist.href.replace(/\/?$/, "/"));
    const page = dist && createPage(new URL("mcp/index.html", dist), paged.ui);
    const { name, version, title, description, websiteUrl, icons } = manifest;
    const info = { name, version, ...(title && { title }), ...(description && { description }), ...(websiteUrl && { websiteUrl }), ...(icons && { icons }) };
    const theirs = definition.server?.requestState?.verify;
    const options: McpServerOptions = {
      ...definition.server,
      extensions: [...(page ? [page] : []), ...(definition.extensions ?? [])],
      // A confirm's sealed question is checked where it is answered, so the app's own check sees only its own state.
      ...(theirs && { requestState: { verify: (state, ctx) => (state.startsWith(SEAL) ? undefined : theirs(state, ctx)) } }),
    };
    const createServer = (request?: McpRequestContext) => {
      const server = new McpServer(info, options);
      add(server, functions, { page, request, confirmWithin: definition.confirmWithin });
      const set: unknown = definition.setup?.(server, { request, page });
      if (set && typeof (set as { then?: unknown }).then === "function") throw new TypeError("setup registers what it adds before it returns: it cannot be async");
      return server;
    };
    // A definition the MCP SDK refuses fails here, where the app is defined, and not in its first request.
    void createServer().close();
    return Object.freeze({ ...createMcpHandler(createServer, definition.handler), ...(dist && { frontend: new URL("web/", dist) }), createServer });
  };
  return { defineApp, addFunctions: add };
}

type Failure = CallToolResult & { content: [{ type: "text"; text: string }] };
const failure = (message: string, data?: Record<string, unknown>): Failure => ({ isError: true, content: [{ type: "text", text: message }], ...(data && { structuredContent: data }) });
const blocks = (value: string | ContentBlock[]): ContentBlock[] => (typeof value === "string" ? [{ type: "text", text: value }] : value);

function context(raw: ServerContext): Context {
  const { principal: admitted, caller, origin } = getContext(raw.http);
  // A principal names who it is; one that does not is nobody.
  const principal = admitted?.issuer && admitted.subject ? admitted : null;
  const authInfo = raw.http?.authInfo;
  // The context Holon signed for this request stays with the platform's own calls: a tool has no use for it.
  const mcp = authInfo ? { ...raw, http: { ...raw.http, authInfo: { ...authInfo, token: "" } } } : raw;
  return Object.freeze(Object.defineProperty({ principal, caller, origin, signal: raw.mcpReq.signal } as Context, "mcp", { value: mcp, enumerable: false }));
}

function crashed(what: string, cause: unknown): Failure {
  const reference = crypto.randomUUID();
  report(`${what} failed (${reference})`, cause);
  return failure(`${what} failed. The app's logs have the cause, under ${reference}.`);
}

// One entry on stderr: what failed, then the error and its causes, each as its name, its message on one line, and its
// stack. Nothing else of an error is printed, since what a library hangs on one may be a secret.
function report(what: string, cause: unknown) {
  const traceId = trace.getActiveSpan()?.spanContext().traceId;
  const lines = [oneLine(what) + (traceId && /[^0]/.test(traceId) ? ` trace=${traceId}` : "")];
  for (let error = cause, depth = 0; error !== undefined && depth < 5; depth++) {
    if (!(error instanceof Error)) {
      lines.push(`  ${oneLine(typeof error === "string" ? error : Object.prototype.toString.call(error))}`);
      break;
    }
    lines.push(`  ${depth ? "caused by " : ""}${oneLine(`${error.name}: ${error.message}`)}`);
    for (const frame of (error.stack ?? "").split("\n")) if (/^\s+at /.test(frame)) lines.push(`    ${oneLine(frame.trim())}`);
    error = error.cause;
  }
  console.error(lines.join("\n"));
}
// A message may carry text its caller chose; on one line, with control characters spelled out, it cannot pass for another entry.
const oneLine = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);

const SEAL = "holon-confirm.";
interface Asked { tool: string; sent: string; question: string }
interface Confirmations {
  /** True once the caller has accepted this question about these arguments; otherwise the result to return instead of running. */
  settle(tool: string, sent: unknown, question: string, raw: ServerContext): Promise<true | CallToolResult | InputRequiredResult>;
}
const sealers = new WeakMap<object, Confirmations>();

/**
 * A function's confirm, over MCP's input_required results. The question a caller accepts is sealed into the request state
 * with the tool, the arguments as sent and the caller it was asked of, so an answer counts only for that. A client
 * cannot answer a question it was never asked, or carry an answer over to other arguments or another caller.
 *
 * https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr
 */
function confirmations(tools: object, ttlSeconds = 600): Confirmations {
  const existing = sealers.get(tools);
  if (existing) return existing;
  let codec: RequestStateCodec<Asked> | undefined;
  // One process serves every round of a question it asked. The key is made when the first is asked, not when the app is defined.
  const sealed = () => (codec ??= createRequestStateCodec<Asked>({
    key: crypto.getRandomValues(new Uint8Array(32)),
    ttlSeconds,
    bind: ctx => {
      const { principal, caller } = getContext(ctx.http);
      return canonical([principal?.issuer ?? null, principal?.subject ?? null, principal?.clientId ?? null, principal?.actor ?? null, caller?.app ?? null]);
    },
  }));
  const digest = async (value: unknown) => Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(value)))).toString("base64url");
  const made: Confirmations = {
    async settle(tool, sent, question, raw) {
      if (typeof question !== "string" || !question.trim()) throw new Error(`${tool}'s confirm returned no question`);
      const asking: Asked = { tool, sent: await digest(sent ?? {}), question: await digest(question) };
      const state = raw.mcpReq.requestState<unknown>();
      const asked = typeof state === "string" && state.startsWith(SEAL) ? await sealed().verify(state.slice(SEAL.length), raw).catch(() => undefined) : undefined;
      const answer = inputResponse(raw.mcpReq.inputResponses, "confirm");
      if (asked?.tool === asking.tool && asked.sent === asking.sent && asked.question === asking.question && answer.kind === "elicit") {
        return answer.action === "accept" ? true : failure(`${tool} was not confirmed, so it did nothing.`);
      }
      return inputRequired({
        inputRequests: { confirm: inputRequired.elicit({ message: question, requestedSchema: { type: "object", properties: {} } }) },
        requestState: SEAL + (await sealed().mint(asking, raw)),
      });
    },
  };
  sealers.set(tools, made);
  return made;
}

// JSON with its members in order, and each number JSON cannot hold under its own name, so two values with one text are one value.
function canonical(value: unknown): string {
  if (typeof value === "number" && !Number.isFinite(value)) return String(value);
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const members = Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`);
  return `{${members.join(",")}}`;
}
