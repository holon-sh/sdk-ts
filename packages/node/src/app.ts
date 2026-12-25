import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { getCallSites, inspect, isDeepStrictEqual } from "node:util";
import { createMcpHandler, createRequestStateCodec, fromJsonSchema, inputRequired, inputResponse, isCallToolResult, McpServer } from "@modelcontextprotocol/server";
import type {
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
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";
import { getContext, type RequestContext } from "./context.js";
import { checkCall, refuse, runAs, type Effect } from "./holder.js";
import { readServerDefaults } from "./manifest.js";
import { createPage, type Page } from "./page.js";
import { derive, hashOf, type DerivedBundle } from "./signatures.js";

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
const confirmedBrand: unique symbol = Symbol("holon.confirmed");

/** The context of a call whose caller accepted the question that `confirm` asked, and the value it passed to `ask`. */
export interface Confirmed<T = void> extends Context {
  readonly [confirmedBrand]: true;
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

/** A function declared with `app.fn.read`, `app.fn.write`, or `app.fn.destructive`. */
export interface HolonFn<In = unknown, Out = unknown, E extends Effect = Effect, Run = unknown> {
  /** The name of its tool. */
  readonly name: string;
  readonly "~holon.fn": { readonly input: In; readonly output: Out; readonly effect: E; readonly run: Run };
}

type AppFunction = (() => unknown) | ((input: never, ctx: Confirmed<never>) => unknown);

type ConfirmedPayload<F> = F extends (...args: infer P) => unknown ? (Required<P> extends [...unknown[], Confirmed<infer T>] ? [T] : false) : false;

type Unconfirmed<F> = ConfirmedPayload<F> extends false ? unknown : "a function of (input: { ... }, ctx: Context), with both types written; one that takes Confirmed<T> needs app.fn.write or app.fn.destructive with a confirm option";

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
  /** Options of the MCP SDK's `createMcpHandler`, such as the largest request it takes. */
  handler?: CreateMcpHandlerOptions;
}

type Run = (...args: unknown[]) => unknown;

interface Declaration extends WriteOptions<() => unknown> {
  confirm?: false | ((...args: unknown[]) => Awaitable<string | Prompt<unknown>>);
}

interface Place {
  file: string;
  mapped?: string;
  line?: string;
}

const toPath = (scriptName: string): string => (scriptName.startsWith("file:") ? fileURLToPath(scriptName) : scriptName);
const pathFrom = (dir: string, target: string): string => (target.startsWith("file:") ? fileURLToPath(target) : resolve(dir, target));

function calledFrom(): Place {
  const sites = getCallSites({ sourceMap: false });
  const index = sites.findIndex(({ scriptName }) => scriptName && scriptName !== import.meta.url);
  const { scriptName = "", lineNumber, columnNumber } = sites[index] ?? {};
  const file = toPath(scriptName);
  let mapped: string | undefined;
  if (index !== -1 && !givenBundle() && process.sourceMapsEnabled) {
    const mappedName = getCallSites({ sourceMap: true })[index]?.scriptName;
    if (mappedName && mappedName !== scriptName) mapped = toPath(mappedName);
  }
  return { file, mapped, line: columnNumber ? `${lineNumber}:${columnNumber}` : undefined };
}

const keyOf = (root: string, file: string): string => relative(root, file).split(sep).join("/");
const givenBundle = (): DerivedBundle | undefined => Reflect.get(globalThis, Symbol.for("holon.signatures"));

const JS_TO_TS: Record<string, readonly string[]> = {
  ".js": [".ts", ".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

function resolveBundleKey<T>(
  record: Record<string, T> | undefined,
  root: string,
  file: string,
  mapped: string | undefined,
  label: string,
): string | undefined {
  if (!record) return undefined;
  const exact = keyOf(root, file);
  if (Object.hasOwn(record, exact)) return exact;
  if (mapped) {
    const mappedKey = keyOf(root, mapped);
    if (Object.hasOwn(record, mappedKey)) return mappedKey;
  }
  const suffix = extname(exact);
  const ext = JS_TO_TS[suffix];
  if (!ext) return undefined;
  const stem = exact.slice(0, -suffix.length);
  const unique = (candidates: string[]): string | undefined => {
    const matches = candidates.filter(candidate => Object.hasOwn(record, candidate));
    if (matches.length > 1) throw new Error(`${file} matches multiple entries in ${label} (${matches.join(", ")}); emit source maps to disambiguate`);
    return matches[0];
  };
  const direct = unique(ext.map(ts => `${stem}${ts}`));
  if (direct) return direct;
  const slash = stem.indexOf("/");
  if (slash === -1) return undefined;
  const stripped = stem.slice(slash + 1);
  return unique([...ext.map(ts => `${stripped}${ts}`), ...ext.map(ts => `src/${stripped}${ts}`)]);
}

function sourceMapTarget(file: string, text: string): string | undefined {
  const target = [...text.matchAll(/^\/\/[#@][ \t]*sourceMappingURL=(\S+)[ \t]*\r?$/gm)].at(-1)?.[1];
  if (!target) return undefined;
  try {
    let map: { sourceRoot?: string; sources?: string[] };
    let mapDir = dirname(file);
    if (target.startsWith("data:")) {
      const comma = target.indexOf(",");
      if (comma === -1) return undefined;
      const payload = target.slice(comma + 1);
      map = JSON.parse(target.slice(0, comma).endsWith(";base64") ? Buffer.from(payload, "base64").toString("utf8") : decodeURIComponent(payload));
    } else {
      const mapPath = pathFrom(mapDir, target);
      mapDir = dirname(mapPath);
      map = JSON.parse(readFileSync(mapPath, "utf8"));
    }
    if (map.sources?.length !== 1) return undefined;
    const base = map.sourceRoot ? pathFrom(mapDir, map.sourceRoot) : mapDir;
    return pathFrom(base, map.sources[0]!);
  } catch {
    return undefined;
  }
}

function diskBundleEntry<T>(
  file: string,
  mapped: string | undefined,
  pick: (bundle: DerivedBundle) => Record<string, T> | undefined,
  text?: string,
) {
  let root = dirname(file);
  while (!existsSync(join(root, ".holon", "signatures.json")) && dirname(root) !== root) root = dirname(root);
  const built = join(root, ".holon", "signatures.json");
  if (!existsSync(built)) return undefined;
  const bundle = JSON.parse(readFileSync(built, "utf8")) as DerivedBundle;
  const record = pick(bundle);
  if (!record) return undefined;
  const raw = !mapped && Object.hasOwn(JS_TO_TS, extname(file)) ? text ?? (existsSync(file) ? readFileSync(file, "utf8") : undefined) : undefined;
  const key = resolveBundleKey(record, root, file, mapped ?? (raw !== undefined ? sourceMapTarget(file, raw) : undefined), built);
  return key ? { root, built, bundle, key, value: record[key]! } : undefined;
}

const frozen = new Map<string, { text?: string; source?: string; sourceText?: string; signatures: Signatures }>();

function signaturesOf({ file, mapped }: Place): Signatures {
  const given = givenBundle();
  if (given) {
    const key = resolveBundleKey(given.files, process.cwd(), file, mapped, "holon.signatures");
    return (key && given.files[key]) || {};
  }
  const text = existsSync(file) ? readFileSync(file, "utf8") : undefined;
  const cacheKey = `${file}\0${mapped ?? ""}`;
  const held = frozen.get(cacheKey);
  if (held && held.text === text && (!held.source || !existsSync(held.source) || readFileSync(held.source, "utf8") === held.sourceText)) {
    return held.signatures;
  }
  const hit = diskBundleEntry(file, mapped, bundle => bundle.files, text);
  if (!hit) return derive(file);
  const source = join(hit.root, ...hit.key.split("/"));
  const sourceText = source === file ? text : existsSync(source) ? readFileSync(source, "utf8") : undefined;
  if (sourceText !== undefined && hit.bundle.hashes?.[hit.key] !== hashOf(sourceText)) {
    if (source === file) return derive(file);
    throw new Error(`${hit.key} changed since ${hit.built} was generated; rebuild the app before running ${file}`);
  }
  frozen.set(cacheKey, { text, source: source === file ? undefined : source, sourceText, signatures: hit.value });
  return hit.value;
}

function serverDefaultsFor({ file, mapped }: Place) {
  const given = givenBundle();
  if (given) {
    const key = resolveBundleKey(given.servers, process.cwd(), file, mapped, "holon.signatures");
    return key ? given.servers?.[key] : undefined;
  }
  const live = readServerDefaults(file);
  return live || !Object.hasOwn(JS_TO_TS, extname(file)) ? live : diskBundleEntry(file, mapped, bundle => bundle.servers)?.value;
}

const placesOf = new WeakMap<Signatures, (string | undefined)[]>();

function signatureHere(): [name: string, signature: Signature] {
  const place = calledFrom();
  const signatures = signaturesOf(place);
  const places = placesOf.get(signatures) ?? [];
  placesOf.set(signatures, places);
  const nth = place.line && places.includes(place.line) ? places.indexOf(place.line) : places.push(place.line) - 1;
  const read = Object.entries(signatures)[nth];
  if (!read) throw new TypeError(`${place.file} declares a function that was not read from its types; write each as export const name = app.fn.read(...), at the top level of a file that the app's own tsconfig.json includes`);
  return read;
}

const sorted = (_: string, value: unknown): unknown =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : value;

const confirming = Symbol("holon.confirming");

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
      const fits = branches.get(branch) ?? validator.getValidator({ ...branch, $defs: defs });
      branches.set(branch, fits);
      try {
        const sent = wire(reduced(value, branch));
        const { valid, errorMessage } = fits(sent);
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

const indented = (text: string): string =>
  text.slice(0, 4096).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`).replaceAll("\n", "\n  ");

function failed(name: string, error: unknown): ToolErrorResult {
  try {
    if (error instanceof ToolError) return { ...failure(error.message), ...(error.data && { structuredContent: wire(error.data) }) };
  } catch (unsent) {
    error = unsent;
  }
  const reference = crypto.randomUUID();
  console.error(`${name} failed (${reference})\n  ${indented(inspect(error))}`);
  return failure(`${name} failed. The app's logs have the cause, under ${reference}.`);
}

function tool(name: string, effect: Effect, run: Run, options: Declaration, signature: Signature, page: Page | undefined, confirmed: Confirm): (server: McpServer) => void {
  const { title, content, idempotent, confirm, page: shown, ...unknown } = options;
  for (const option in unknown) throw new TypeError(`${name}: app.fn.${effect} has no option ${option}`);
  const { description, inputSchema, outputSchema, text } = signature;
  if (Boolean(confirm) !== Boolean(signature.confirmed)) throw new TypeError(`${name}: a confirm callback and a Confirmed<T> parameter go together`);
  if (effect === "destructive" && confirm === undefined) throw new TypeError(`${name} is destructive: give it a confirm callback, or confirm: false`);
  if (shown && !page) throw new TypeError(`${name} uses page, but its app has none; give new App a page`);

  const answering = <R>(render: (returned: unknown) => Awaitable<R>) => (server: McpServer) => async (input: unknown, raw: ServerContext): Promise<R | ToolErrorResult | InputRequiredResult> => {
    try {
      const context = (): Context => ({ ...getContext(raw.http ?? {}), signal: raw.mcpReq.signal, mcp: raw });
      const given = inputSchema ? [input] : [];
      let proof: Confirmed<unknown> | undefined;
      if (confirm) {
        if (!raw.mcpReq.envelope && !server.server.getClientCapabilities()?.elicitation) return failure(`${name} asks its caller to confirm first, which this client cannot do.`);
        const returned = await runAs(`${name}'s confirm`, "read", () => confirm(...structuredClone(given), context()));
        const { question, value } = typeof returned === "string" ? ask(returned) : returned;
        if (!question.trim()) throw new Error(`${name}'s confirm returned no question`);
        const settled = await confirmed(name, input, question, raw);
        if (settled !== true) return settled;
        proof = { ...context(), [confirmedBrand]: true, value };
      }
      raw.mcpReq.signal.throwIfAborted();
      return await render(await runAs(name, effect, async () => run(...given, proof ?? context())));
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
      ...(shown && page && { ui: { ...page.meta.ui, ...(shown !== true && shown) } }),
      "sh.holon/fn": { effect, output: outputSchema ? "object" : text ? "text" : "void", confirm: Boolean(confirm) },
    },
  };
  if (!outputSchema) {
    const answer = answering(returned => {
      if (!text || returned === undefined) return { content: [] };
      if (typeof returned !== "string") throw new Error(`${name} returned a ${typeof returned}, and its signature says string`);
      return { content: blocks(returned) };
    });
    return server => void server.registerTool(name, config, answer(server));
  }
  const output = fromJsonSchema<Record<string, unknown>>(outputSchema, explaining);
  const answer = answering(async returned => {
    const checked = await output["~standard"].validate(wire(declaredOnly(returned, outputSchema) ?? null));
    if (checked.issues) throw new Error(`${name} returned a value its signature does not describe: ${checked.issues[0]?.message}`);
    const told = content && blocks(await runAs(`${name}'s content`, "read", () => content(structuredClone(checked.value))));
    if (told && !isCallToolResult({ content: told })) throw new Error(`${name}'s content returned what is not text or MCP content blocks`);
    return { structuredContent: checked.value, ...(told && { content: told }) };
  });
  return server => void server.registerTool(name, { ...config, outputSchema: output }, answer(server));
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
   * Declares the app's functions: `read` one that changes nothing, `write` one that changes something, and `destructive`
   * one that can destroy something. Each is a `const` at the top level of its file, and its tool has the name of that
   * `const`. Callers see its effect as MCP's `readOnlyHint` and `destructiveHint`, where a write counts as only adding. The
   * doc comment above a function is its description, its written types are its schemas, and one that takes `Confirmed<T>`
   * needs `confirm`, which returns the question to ask first.
   *
   * To declare functions in several files, make the app in a file of its own that each of them imports, and import them all
   * where the app is default-exported: a file that is not imported offers nothing.
   *
   * `content` replaces the JSON text that a caller reads beside the result, `page` shows the app's page with it, and
   * `idempotent` says that repeating a call changes nothing more.
   *
   * While a function runs, calling a function or another app's tool of a stronger effect is refused, in work that it
   * started in its own thread too. A tool without MCP annotations is let through. Work that goes on after the function returned, and a
   * function that changes data itself or through an ordinary function, are not noticed: only its author can keep that
   * promise.
   *
   * `confirm` and `content` run as read functions. `confirm` may run again once the caller accepts, and the function
   * receives the latest value, so name in the question whatever must not change in between. A function with `confirm` runs
   * only as a tool call; code it shares goes in an ordinary function.
   */
  readonly fn: Fn;
  /** The directory of the page's files, when `page` is a file URL. */
  readonly frontend?: URL;
  readonly fetch: McpHttpHandler["fetch"];
  readonly close: McpHttpHandler["close"];
  readonly notify: McpHttpHandler["notify"];
  readonly bus: McpHttpHandler["bus"];
  readonly createServer: (request?: McpRequestContext) => McpServer;

  constructor({ name, version, description, title, websiteUrl, icons, page: shown, extensions = [], setup, handler: serving, requestState, ...options }: AppConfig = {}) {
    const written = [name, version, description, title, websiteUrl].some(value => value == null)
      ? serverDefaultsFor(calledFrom())
      : undefined;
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
    const tools: ((server: McpServer) => void)[] = [];
    const asking = new Set<string>();
    const verify = requestState?.verify;
    const hook = verify && { verify: ((state, ctx) => (confirming in ctx.mcpReq ? undefined : verify(state, ctx))) satisfies typeof verify };
    this.frontend = frontend;
    const serve = (request?: McpRequestContext): McpServer => {
      const server = new McpServer(identity, { openTelemetry: true, ...options, requestState: hook, extensions: [...(page ? [page] : []), ...extensions] });
      const added: unknown = setup?.(server, { page, request });
      if (added instanceof Promise) throw new TypeError("setup cannot be async; await what it needs before new App(...)");
      for (const register of tools) register(server);
      server.server.use("tools/call", (call, ctx, next) =>
        next(call, asking.has(String(call.params?.name)) ? { ...ctx, mcpReq: Object.assign({ ...ctx.mcpReq }, { [confirming]: true }) } : ctx));
      return server;
    };
    const first = serve();
    this.createServer = request => {
      if (!tools.length && !setup && !page && !extensions.length) throw new Error(`${identity.name} has no functions; declare them with app.fn, and import the files that do where the app is default-exported`);
      return serve(request);
    };
    const declare = (effect: Effect, run: Run, options: Declaration = {}): Run => {
      const [name, signature] = signatureHere();
      const register = tool(name, effect, run, options, signature, page, confirmed);
      register(first);
      tools.push(register);
      if (options.confirm) asking.add(name);
      const declared: Run = (...args) => {
        if (options.confirm) refuse(`${name} asks its caller first, so it runs only as a tool call`);
        checkCall(`${name}, which is declared ${effect}`, effect);
        return runAs(name, effect, () => run(...args));
      };
      return Object.defineProperty(declared, "name", { value: name });
    };
    this.fn = { read: declare.bind(undefined, "read"), write: declare.bind(undefined, "write"), destructive: declare.bind(undefined, "destructive") } as Fn;
    const handler = createMcpHandler(this.createServer, { onerror: error => console.error(`${identity.name}: ${indented(inspect(error))}`), ...serving });
    ({ close: this.close, notify: this.notify, bus: this.bus } = handler);
    this.fetch = (request, { authInfo, ...options } = {}) => handler.fetch(request, { ...options, ...(authInfo && { authInfo: { ...authInfo, token: "" } }) });
  }
}
