import { createMcpHandler, createRequestStateCodec, inputRequired, inputResponse, isInputRequiredResult, McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { CallToolResult, ContentBlock, CreateMcpHandlerOptions, Icon, InputRequiredResult, McpHttpHandler, McpRequestContext, McpServerOptions, RequestStateCodec, ScopeChallengeHandler, ServerContext, ServerExtension, StandardSchemaWithJSON, ToolAnnotations, ToolStructuredContent } from "@modelcontextprotocol/server";
import { getContext, type Caller, type Principal } from "./context.js";
import { createPage, type Page } from "./page.js";
import { trace } from "./telemetry.js";

type Awaitable<T> = T | Promise<T>;
type Schema = StandardSchemaWithJSON;
type Parsed<S> = S extends Schema ? StandardSchemaWithJSON.InferOutput<S> : undefined;
type Sent<S> = S extends Schema ? StandardSchemaWithJSON.InferInput<S> : undefined;
type Returned<O> = O extends Schema ? ToolStructuredContent<O> : string | ContentBlock[];

/** An app's identity: what its MCP server reports of itself. A server.json has these members too. */
export interface Manifest { name: string; version: string; title?: string; description?: string; websiteUrl?: string; icons?: Icon[] }

/**
 * What a tool receives besides its input. `principal` is who the call acts for, a person or a service, and `caller`
 * the app that made it, as Holon admitted them; `origin` is the address the app was reached at. `mcp` is the MCP SDK's
 * own context, for what this one leaves out.
 */
export interface ToolContext<SignedIn extends boolean = false> {
  readonly principal: SignedIn extends true ? Principal : Principal | null;
  readonly caller: Caller | null;
  readonly origin: string | null;
  /** Aborted when the caller cancels or leaves. */
  readonly signal: AbortSignal;
  readonly mcp: ServerContext;
}

type Question<I extends Schema | undefined, SignedIn extends boolean> = (input: Parsed<I>, ctx: ToolContext<SignedIn>) => Awaitable<string>;

/** What every tool states, whatever it does. */
export interface ToolDefinition<I extends Schema | undefined, O extends Schema | undefined, SignedIn extends boolean> {
  /** What the tool does, for the model that chooses it. */
  description: string;
  title?: string;
  /** The tool's arguments. Without it, the tool takes none. */
  input?: I;
  /** The tool's structured result. Without it, `run` returns text or content blocks. */
  output?: O;
  /** Whether the tool reaches systems outside the app, such as the web. */
  openWorld?: boolean;
  /** Refuse callers who are not signed in, so `ctx.principal` is never null. */
  signedIn?: SignedIn;
  /** Whether this caller may use the tool with this input. It is asked before `confirm` and `run`. */
  authorize?: (input: Parsed<I>, ctx: ToolContext<SignedIn>) => Awaitable<boolean>;
  /** Show the app's page with the tool's result in MCP Apps hosts, to the model, the page or both. */
  page?: boolean | { visibility: ("model" | "app")[] };
  /** What a model reads beside a structured result. Without it, the result as JSON. */
  content?: (output: NoInfer<Returned<O>>) => string | ContentBlock[];
  /** The rest of what `registerTool` takes, as the MCP SDK defines it. */
  mcp?: { icons?: Icon[]; scopeChallenge?: ScopeChallengeHandler; _meta?: Record<string, unknown> };
  /** Returns the tool's result, or the MCP SDK's `inputRequired(...)` to ask its caller for more. */
  run: (input: Parsed<I>, ctx: ToolContext<SignedIn>) => Awaitable<Returned<O> | InputRequiredResult>;
}
/** What a tool that changes something may add. */
export interface Changing<I extends Schema | undefined, SignedIn extends boolean> {
  /** Calling it again with the same input changes nothing more. */
  idempotent?: boolean;
  /**
   * Ask the caller before running, with the question this returns. `run` is called only for an accept of that question
   * about those arguments from that caller. An accept can be sent again until it expires, so a tool that must not
   * repeat keeps its own record.
   */
  confirm?: Question<I, SignedIn> | false;
}
/** A tool that may remove or overwrite says whether it asks first. */
export interface Destroying<I extends Schema | undefined, SignedIn extends boolean> extends Changing<I, SignedIn> { confirm: Question<I, SignedIn> | false }

declare const types: unique symbol;
/** A defined tool, typed by the arguments its callers send and the result they receive. */
export interface Tool<in I = never, out O = unknown> { readonly [types]?: (input: I) => O }

type Define<Kind extends "read" | "write" | "destructive"> = <I extends Schema | undefined = undefined, O extends Schema | undefined = undefined, const SignedIn extends boolean = false>(
  definition: ToolDefinition<I, O, SignedIn> & (Kind extends "read" ? unknown : Kind extends "write" ? Changing<I, SignedIn> : Destroying<I, SignedIn>),
) => Tool<Sent<I>, Returned<O>>;

type Loose = ToolDefinition<Schema | undefined, Schema | undefined, boolean> & Changing<Schema | undefined, boolean>;
interface Defined { definition: Loose; annotations: ToolAnnotations }
// A tool's definition stays here, so the only way to run it is to call it as its clients do.
const defined = new WeakMap<Tool, Defined>();

const stated = ["description", "title", "input", "output", "openWorld", "signedIn", "authorize", "page", "content", "mcp", "run"];
const target = "draft-2020-12";

function define(effect: "read" | "write" | "destructive") {
  return (definition: Loose): Tool => {
    const allowed = effect === "read" ? stated : [...stated, "idempotent", "confirm"];
    const unknown = Object.keys(definition).find(key => !allowed.includes(key));
    if (unknown) throw new TypeError(`A ${effect} tool does not take ${unknown}`);
    if (typeof definition.description !== "string" || !definition.description.trim()) throw new TypeError("A tool needs a description");
    if (typeof definition.run !== "function") throw new TypeError("A tool needs run");
    if (effect === "destructive" && definition.confirm !== false && typeof definition.confirm !== "function") throw new TypeError("A destructive tool says whether it asks first: give confirm a question, or false");
    if (definition.mcp?._meta && "ui" in definition.mcp._meta) throw new TypeError("page names a tool's view: leave ui out of _meta");
    // A schema that cannot be listed fails here, and not in every later tools/list.
    listed(definition.input, "input");
    listed(definition.output, "output");
    const tool: Tool = Object.freeze({});
    defined.set(tool, {
      definition: Object.freeze({ ...definition }),
      annotations: {
        readOnlyHint: effect === "read",
        ...(effect !== "read" && { destructiveHint: effect === "destructive" }),
        ...(definition.idempotent !== undefined && { idempotentHint: definition.idempotent }),
        ...(definition.openWorld !== undefined && { openWorldHint: definition.openWorld }),
      },
    });
    return tool;
  };
}

function listed(schema: Schema | undefined, side: "input" | "output") {
  let json: Record<string, unknown> | undefined;
  try {
    json = schema?.["~standard"].jsonSchema?.[side]({ target });
  } catch (error) {
    throw new TypeError(`A tool's ${side} must be a schema JSON Schema can state: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (json && json.type !== undefined && json.type !== "object") throw new TypeError(`A tool's ${side} describes an object, not ${JSON.stringify(json.type)}`);
}

/**
 * Defines a tool by what it does to the world outside its result: `tool.read` changes nothing, `tool.write` adds or
 * updates, and `tool.destructive` may remove or overwrite. The effect becomes the tool's MCP annotations.
 *
 * ```ts
 * const greet = tool.read({
 *   description: "Greet someone by name.",
 *   input: z.strictObject({ name: z.string().describe("Who to greet.") }),
 *   output: z.strictObject({ result: z.string() }),
 *   run: ({ name }) => ({ result: `Hello, ${name}!` }),
 * });
 * ```
 */
export const tool: { readonly read: Define<"read">; readonly write: Define<"write">; readonly destructive: Define<"destructive"> } = Object.freeze({
  read: define("read") as Define<"read">,
  write: define("write") as Define<"write">,
  destructive: define("destructive") as Define<"destructive">,
});

/**
 * A failure the caller should read: its message becomes the tool's error result, and `data` its structured content.
 * Anything else a tool throws is the app's own fault, so the caller is told only that it failed, with a reference to
 * find the cause in the app's logs.
 */
export class ToolError extends Error {
  readonly data?: Record<string, unknown>;
  constructor(message: string, options?: { data?: Record<string, unknown>; cause?: unknown }) {
    super(message, { cause: options?.cause });
    this.name = "ToolError";
    this.data = options?.data;
  }
}

/** A JSON resource: one value, which its readers are typed and checked by. */
export interface ResourceDefinition<O extends Schema, SignedIn extends boolean> {
  /** The resource's name, as hosts list it. Without it, its URI. */
  name?: string;
  description?: string;
  output: O;
  /** Refuse readers who are not signed in, so `ctx.principal` is never null. */
  signedIn?: SignedIn;
  read: (ctx: ToolContext<SignedIn>) => Awaitable<ToolStructuredContent<O>>;
}
/** A defined resource. */
export interface Resource<out O = unknown> { readonly [types]?: () => O }
const resources = new WeakMap<Resource, ResourceDefinition<Schema, boolean>>();

/** Defines a resource that holds one JSON value. */
export function resource<O extends Schema, const SignedIn extends boolean = false>(definition: ResourceDefinition<O, SignedIn>): Resource<StandardSchemaWithJSON.InferOutput<O>> {
  if (typeof definition.read !== "function") throw new TypeError("A resource needs read");
  listed(definition.output, "output");
  const made: Resource = Object.freeze({});
  resources.set(made, Object.freeze({ ...definition }) as unknown as ResourceDefinition<Schema, boolean>);
  return made;
}

// The names JavaScript calls implicitly, which a generated client cannot offer as methods.
const reserved = new Set(["then", "toJSON", "toString", "valueOf", "toLocaleString"]);
// https://modelcontextprotocol.io/specification/2026-07-28/server/tools#tool-names
const named = /^[A-Za-z0-9_.-]{1,128}$/;

export interface AddOptions {
  /** The app's page, for the tools that show it. */
  page?: Page;
  /** The request the server was created for, as `createMcpHandler` gives it to a factory. */
  request?: McpRequestContext;
  /** How long a caller has to answer a tool's `confirm`, in seconds: ten minutes unless given. */
  confirmWithin?: number;
}

/**
 * Registers tools on an McpServer, each with `server.registerTool`. `defineApp` does this for an app's tools; call it
 * yourself to add tools defined here to a server you create with the MCP SDK. Pass the same `tools` object each time,
 * as a factory does: the questions its tools ask are sealed for it.
 */
export function addTools(server: McpServer, tools: Readonly<Record<string, Tool>>, options: AddOptions = {}): void {
  const { confirmWithin } = options;
  if (confirmWithin !== undefined && !(Number.isInteger(confirmWithin) && confirmWithin > 0)) throw new TypeError("confirmWithin is a whole number of seconds, at least 1");
  const confirmation = confirmations(tools, confirmWithin);
  for (const [name, made] of Object.entries(tools)) {
    const found = defined.get(made);
    if (!named.test(name)) throw new TypeError(`Tool name ${JSON.stringify(name)} must be 1 to 128 of the characters A-Z, a-z, 0-9, _, - and .`);
    if (reserved.has(name)) throw new TypeError(`Tool name ${name} is a name JavaScript calls on every object; choose another`);
    if (!found) throw new TypeError(`Tool ${name} must be defined with tool.read, tool.write or tool.destructive`);
    const { definition, annotations } = found;
    if (definition.page && !options.page) throw new TypeError(`Tool ${name} shows the app's page, but the app defines none: give defineApp its page`);

    const call = async (given: Given | undefined, raw: ServerContext): Promise<unknown> => {
      if (given && "thrown" in given) return crashed(name, given.thrown);
      const ctx = context(raw);
      if (definition.signedIn && !ctx.principal) return failure(`Sign in to use ${name}.`);
      try {
        if (definition.authorize && !(await definition.authorize(given?.input as never, ctx))) return failure(`${name} is not allowed for this caller.`);
        if (definition.confirm) {
          if (options.request?.era === "legacy") return failure(`${name} asks its caller to confirm first, which this client cannot do.`);
          const settled = await confirmation.settle(name, given?.sent, await definition.confirm(given?.input as never, ctx), raw);
          if (settled !== true) return settled;
        }
        const value = await definition.run(given?.input as never, ctx);
        if (isInputRequiredResult(value)) return value;
        if (!definition.output) return { content: blocks(value as string | ContentBlock[]) };
        // The value sent is the one the schema parsed, so a member the output does not declare is never sent.
        const checked = await definition.output["~standard"].validate(value);
        if (checked.issues) throw new Error(`${name} returned a value its output does not describe: ${checked.issues.map(issue => `${issue.path?.map(part => (typeof part === "object" ? part.key : part)).join(".") ?? ""}: ${issue.message}`).join("; ")}`);
        return { structuredContent: checked.value, ...(definition.content && { content: blocks(definition.content(checked.value as never)) }) };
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
    const view = definition.page && options.page && { ui: { ...options.page.meta.ui, ...(typeof definition.page === "object" && { visibility: definition.page.visibility }) } };
    const config = {
      ...(definition.title && { title: definition.title }),
      description: definition.description,
      ...(definition.output && { outputSchema: definition.output }),
      annotations,
      ...(definition.mcp?.icons && { icons: definition.mcp.icons }),
      ...(definition.mcp?.scopeChallenge && { scopeChallenge: definition.mcp.scopeChallenge }),
      ...((definition.mcp?._meta || view) && { _meta: { ...definition.mcp?._meta, ...view } }),
    };
    // registerTool's types tie a callback to its schemas; these were checked where the tool was defined.
    const registerTool = server.registerTool.bind(server) as (name: string, config: object, callback: (...args: never[]) => unknown) => unknown;
    if (definition.input) registerTool(name, { ...config, inputSchema: received(definition.input) }, (given: Given, raw: ServerContext) => call(given, raw));
    else registerTool(name, config, (raw: ServerContext) => call(undefined, raw));
  }
}

/** Registers resources on an McpServer, each with `server.registerResource`, by URI. */
export function addResources(server: McpServer, byUri: Readonly<Record<string, Resource>>): void {
  const mimeType = "application/json";
  for (const [uri, made] of Object.entries(byUri)) {
    const definition = resources.get(made);
    if (!URL.canParse(uri)) throw new TypeError(`Resource ${JSON.stringify(uri)} must be named by its URI`);
    if (!definition) throw new TypeError(`Resource ${uri} must be defined with resource()`);
    const outputSchema = definition.output["~standard"].jsonSchema.output({ target });
    server.registerResource(definition.name ?? uri, uri, { ...(definition.description && { description: definition.description }), mimeType, _meta: { "sh.holon/outputSchema": outputSchema } }, async (url, raw) => {
      const ctx = context(raw);
      if (definition.signedIn && !ctx.principal) throw new ProtocolError(ProtocolErrorCode.InvalidRequest, `Sign in to read ${uri}.`);
      try {
        const checked = await definition.output["~standard"].validate(await definition.read(ctx));
        if (checked.issues) throw new Error(`${uri} read a value its output does not describe: ${checked.issues.map(issue => issue.message).join("; ")}`);
        return { contents: [{ uri: url.href, mimeType, text: JSON.stringify(checked.value) }] };
      } catch (error) {
        if (error instanceof ToolError) throw new ProtocolError(ProtocolErrorCode.InternalError, error.message);
        throw new ProtocolError(ProtocolErrorCode.InternalError, crashed(uri, error).content[0].text);
      }
    });
  }
}

export interface AppDefinition<T extends Readonly<Record<string, Tool>>> {
  /** The app's tools, by name. */
  tools: T;
  /** The app's JSON resources, by URI. */
  resources?: Readonly<Record<string, Resource>>;
  /**
   * The directory `holon-ui/vite` builds the app's page into: `new URL("./dist/", import.meta.url)`. With `dist`, `ui`
   * is the view's `_meta.ui`, such as its `csp`.
   */
  page?: URL | { dist: URL; ui?: Parameters<typeof createPage>[1] };
  /** How long a caller has to answer a tool's `confirm`, in seconds: ten minutes unless given. */
  confirmWithin?: number;
  /** MCP extensions, such as `createEvents()`. */
  extensions?: readonly ServerExtension[];
  /** What `new McpServer(info, options)` takes besides extensions, such as `instructions`. */
  server?: Omit<McpServerOptions, "extensions">;
  /** What `createMcpHandler(factory, options)` takes. */
  handler?: CreateMcpHandlerOptions;
  /**
   * Whatever else the MCP SDK does: called with each McpServer the app creates, after its tools are registered, and
   * once as the app is defined. What it registers, it registers before it returns.
   */
  setup?: (server: McpServer, extra: { request?: McpRequestContext; page?: Page }) => void;
}

/** An app: the handler `createMcpHandler` returns, which `holon dev`, `holon-serve` and `holon types` take as a module's default export. */
export type DefinedApp<T extends Readonly<Record<string, Tool>> = Readonly<Record<string, Tool>>> = McpHttpHandler & {
  readonly tools: T;
  /** The directory of the page's files, when the app has a page. */
  readonly frontend?: URL;
  /** A new McpServer with everything the app defines, as the factory `createMcpHandler` takes. */
  createServer(request?: McpRequestContext): McpServer;
};

/**
 * Defines an app from its tools. The result is an MCP handler, as `createMcpHandler` returns, so it is the module's
 * default export:
 *
 * ```ts
 * export default defineApp({ name: "com.example/orders", version: "0.1.0", description: "The orders app" }, { tools: { greet } });
 * ```
 */
export function defineApp<const T extends Readonly<Record<string, Tool>>>(manifest: Manifest, definition: AppDefinition<T>): DefinedApp<T> {
  if (typeof manifest?.name !== "string" || typeof manifest.version !== "string") throw new TypeError("defineApp needs the app's name and version");
  const tools = Object.freeze({ ...definition.tools });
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
    addTools(server, tools, { page, request, confirmWithin: definition.confirmWithin });
    addResources(server, definition.resources ?? {});
    const set: unknown = definition.setup?.(server, { request, page });
    if (set && typeof (set as { then?: unknown }).then === "function") throw new TypeError("setup registers what it adds before it returns: it cannot be async");
    return server;
  };
  // A definition the MCP SDK refuses fails here, where the app is defined, and not in its first request.
  void createServer().close();
  return Object.freeze({ ...createMcpHandler(createServer, definition.handler), tools, ...(dist && { frontend: new URL("web/", dist) }), createServer });
}

type Failure = CallToolResult & { content: [{ type: "text"; text: string }] };
const failure = (message: string, data?: Record<string, unknown>): Failure => ({ isError: true, content: [{ type: "text", text: message }], ...(data && { structuredContent: data }) });
const blocks = (value: string | ContentBlock[]): ContentBlock[] => (typeof value === "string" ? [{ type: "text", text: value }] : value);

/** The arguments as their caller sent them, beside the input the schema parsed from them. */
type Given = { sent: unknown; input: unknown } | { thrown: unknown };

// A tool's schema as registerTool takes it, listed as written. It hands on the arguments as sent, which a confirm seals,
// and a schema that throws is the app's failure, not a message for the caller.
function received(schema: Schema): Schema {
  const standard = schema["~standard"];
  return {
    "~standard": {
      ...standard,
      validate: async (sent: unknown) => {
        try {
          const result = await standard.validate(sent);
          return result.issues ? result : { value: { sent, input: result.value } };
        } catch (thrown) {
          return { value: { thrown } };
        }
      },
    },
  } as Schema;
}

function context(raw: ServerContext): ToolContext<boolean> {
  const { principal: admitted, caller, origin } = getContext(raw.http);
  // A principal names who it is; one that does not is nobody.
  const principal = admitted?.issuer && admitted.subject ? admitted : null;
  const authInfo = raw.http?.authInfo;
  // The context Holon signed for this request stays with the platform's own calls: a tool has no use for it.
  const mcp = authInfo ? { ...raw, http: { ...raw.http, authInfo: { ...authInfo, token: "" } } } : raw;
  return Object.freeze(Object.defineProperty({ principal, caller, origin, signal: raw.mcpReq.signal } as ToolContext<boolean>, "mcp", { value: mcp, enumerable: false }));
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
 * A tool's confirm, over MCP's input_required results. The question a caller accepts is sealed into the request state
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
