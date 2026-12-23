import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { getCallSites, types } from "node:util";
import {
  createMcpHandler,
  createRequestStateCodec,
  fromJsonSchema,
  inputRequired,
  inputResponse,
  isCallToolResult,
  McpServer,
} from "@modelcontextprotocol/server";
import type {
  CallToolResult,
  ContentBlock,
  CreateMcpHandlerOptions,
  Icon,
  InputRequiredResult,
  McpHttpHandler,
  McpRequestContext,
  McpServerOptions,
  RequestStateCodec,
  ServerContext,
  ServerExtension,
  ToolAnnotations,
} from "@modelcontextprotocol/server";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";
import { getContext, type Caller, type Principal } from "./context.js";
import { createPage, type Page } from "./page.js";
import { derive } from "./signatures.js";

type Awaitable<T> = T | Promise<T>;
type Effect = "read" | "write" | "destructive";

// Map-keyed constraint types and recursive Json.

declare const constraintBrand: unique symbol;

type Constraint<K extends string, V extends string | number = "true"> = {
  readonly [constraintBrand]?: { readonly [P in K]?: { readonly [L in `${V}`]?: true } };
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

// Context, unforgeable Confirmed<T>, Prompt<T>, ask, and ToolError.

/** The caller and request context passed to an app function. */
export interface Context {
  readonly principal: Principal | null;
  readonly caller: Caller | null;
  readonly origin: string | null;
  readonly signal: AbortSignal;
  readonly mcp: ServerContext;
}

const confirmedBrand: unique symbol = Symbol("holon.confirmed");
const promptBrand: unique symbol = Symbol("holon.prompt");
declare const fnBrand: unique symbol;

/**
 * Unforgeable proof that the function's `confirm` callback ran and the caller accepted the question.
 * Extends `Context`, and carries the value passed to `ask(question, value)` in `value`.
 */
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
export function ask<T = void>(question: string, value?: T): Prompt<T> {
  return Object.freeze({ [promptBrand]: true as const, question, value: value as T });
}

/** Caller-visible application error. Non-`ToolError` exceptions are logged and redacted. */
export class ToolError extends Error {
  readonly data?: Record<string, unknown>;
  constructor(message: string, options?: { data?: Record<string, unknown>; cause?: unknown }) {
    super(message, { cause: options?.cause });
    this.name = "ToolError";
    this.data = options?.data;
  }
}

// Function declaration types (`fn.read`, `fn.write`, `fn.destructive`, `fn.register`).

/** Standard Schema v1 interface (Zod 4, Valibot, ArkType, etc.). */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => Awaitable<
      | { readonly value: Output; readonly issues?: undefined }
      | { readonly issues: readonly { readonly message: string }[] }
    >;
    readonly types?: { readonly input: Input; readonly output: Output } | undefined;
  };
}

type StandardInput<S extends StandardSchemaV1> = NonNullable<S["~standard"]["types"]>["input"];
type StandardOutput<S extends StandardSchemaV1> = NonNullable<S["~standard"]["types"]>["output"];

/** Brand carried by functions declared with `fn.read`, `fn.write`, or `fn.destructive`. */
export interface HolonFn<E extends Effect = Effect, In = unknown, Out = unknown> {
  readonly [fnBrand]: { readonly effect: E; readonly input: In; readonly output: Out };
}

export type AnyHolonFn = HolonFn<Effect, unknown, unknown>;

export type AppFunction =
  | (() => unknown)
  | ((ctx: Context) => unknown)
  | ((ctx: Confirmed<never>) => unknown)
  | ((input: never) => unknown)
  | ((input: never, ctx: Context) => unknown)
  | ((input: never, ctx: Confirmed<never>) => unknown);

type IsConfirmed<T> = [T] extends [never] ? false : [T] extends [Confirmed<infer V>] ? [V] : false;

type ConfirmedPayload<F> = F extends (...args: infer P) => unknown
  ? P extends readonly []
    ? false
    : P extends readonly [(infer A)?]
      ? IsConfirmed<Exclude<A, undefined>>
      : P extends readonly [unknown?, (infer B)?]
        ? IsConfirmed<Exclude<B, undefined>>
        : false
  : false;

type FunctionInput<F> = F extends (...args: infer P) => unknown
  ? P extends readonly []
    ? undefined
    : [Exclude<P[0], undefined>] extends [never]
      ? undefined
      : [Exclude<P[0], undefined>] extends [Context]
        ? undefined
        : P[0]
  : never;

type FunctionOutput<F> = F extends (...args: never[]) => infer R ? Awaited<R> : never;

type ConfirmReturn<Payload> = [Payload] extends [[void]]
  ? string | Prompt<void>
  : [Payload] extends [[infer T]]
    ? Prompt<T>
    : never;

type ConfirmCallback<F> = [FunctionInput<F>] extends [undefined]
  ? (ctx: Context) => Awaitable<ConfirmReturn<ConfirmedPayload<F>>>
  : (input: FunctionInput<F>, ctx: Context) => Awaitable<ConfirmReturn<ConfirmedPayload<F>>>;

export type PageOption = boolean | { visibility: ("model" | "app")[] };
export type McpOption = { icons?: Icon[]; _meta?: Record<string, unknown> };

/**
 * Return value shape after JSON serialization over the MCP wire (`Date` -> ISO `string`, branded/constrained
 * primitives widened to `string`/`number`/`boolean` while preserving literal discriminants).
 */
export type Sent<T> =
  T extends string ? (`${T}` extends `${infer S}` ? S : string) :
  T extends number ? (number extends T ? number : `${T}` extends `${infer N extends number}` ? N : number) :
  T extends true ? true :
  T extends false ? false :
  T extends Date ? string :
  T extends readonly (infer E)[] ? Sent<E>[] :
  T extends object ? { [K in keyof T]: Sent<T[K]> } :
  T;

type ContentOption<Out> = [Out] extends [string | void | undefined]
  ? never
  : (output: Sent<Out>) => Awaitable<string | ContentBlock[]>;

interface BaseOptions<Out> {
  title?: string;
  page?: PageOption;
  content?: ContentOption<Out>;
  mcp?: McpOption;
}

interface MutableOptions<Out> extends BaseOptions<Out> {
  idempotent?: boolean;
}

type StandardSpec<S extends StandardSchemaV1, Out, Ctx extends Context> = {
  input: S;
  run: (input: StandardOutput<S>, ctx: Ctx) => Awaitable<Out>;
};

type ConfirmedStandardExtra<S extends StandardSchemaV1, Payload> = {
  confirm: (input: StandardOutput<S>, ctx: Context) => Awaitable<ConfirmReturn<[Payload]>>;
  /** Optional snapshot function used to isolate `confirm`'s input from `run`'s when `input` transforms into class instances or getters that `structuredClone` cannot copy. */
  clone?: (input: StandardOutput<S>) => StandardOutput<S>;
};

type StandardCallable<E extends Effect, S extends StandardSchemaV1, Out, Ctx extends Context> =
  ((input: StandardInput<S>, ctx: Ctx) => Promise<Out>) & HolonFn<E, StandardInput<S>, Out>;

export interface ReadOptions<F extends AppFunction> extends BaseOptions<FunctionOutput<F>> {
  idempotent?: never;
  confirm?: never;
}

export interface WriteOptions<F extends AppFunction> extends MutableOptions<FunctionOutput<F>> {
  confirm?: never;
}

export interface ConfirmedWriteOptions<F extends AppFunction> extends MutableOptions<FunctionOutput<F>> {
  confirm: ConfirmCallback<F>;
}

export interface DestructiveOptions<F extends AppFunction> extends MutableOptions<FunctionOutput<F>> {
  confirm: ConfirmedPayload<F> extends false ? false : ConfirmCallback<F>;
}

export interface RegisterOptions {
  page?: Page;
  request?: McpRequestContext;
  confirmWithin?: number;
}

export interface FnHelpers {
  read<F extends AppFunction>(
    f: F & (ConfirmedPayload<F> extends false ? unknown : never),
    options?: ReadOptions<F>,
  ): F & HolonFn<"read", FunctionInput<F>, FunctionOutput<F>>;
  read<S extends StandardSchemaV1, Out>(
    spec: StandardSpec<S, Out, Context> & BaseOptions<NoInfer<Out>> & { idempotent?: never; confirm?: never },
  ): StandardCallable<"read", S, Out, Context>;

  write<F extends AppFunction>(
    f: F & (ConfirmedPayload<F> extends false ? unknown : never),
    options?: WriteOptions<F>,
  ): F & HolonFn<"write", FunctionInput<F>, FunctionOutput<F>>;
  write<F extends AppFunction>(
    f: F & (ConfirmedPayload<F> extends false ? never : unknown),
    options: ConfirmedWriteOptions<F>,
  ): F & HolonFn<"write", FunctionInput<F>, FunctionOutput<F>>;
  write<S extends StandardSchemaV1, Out>(
    spec: StandardSpec<S, Out, Context> & MutableOptions<NoInfer<Out>> & { confirm?: never },
  ): StandardCallable<"write", S, Out, Context>;
  write<S extends StandardSchemaV1, Out, Payload = void>(
    spec: StandardSpec<S, Out, Confirmed<Payload>> & MutableOptions<NoInfer<Out>> & ConfirmedStandardExtra<S, Payload>,
  ): StandardCallable<"write", S, Out, Confirmed<Payload>>;

  destructive<F extends AppFunction>(
    f: F,
    options: DestructiveOptions<F>,
  ): F & HolonFn<"destructive", FunctionInput<F>, FunctionOutput<F>>;
  destructive<S extends StandardSchemaV1, Out>(
    spec: StandardSpec<S, Out, Context> & MutableOptions<NoInfer<Out>> & { confirm: false },
  ): StandardCallable<"destructive", S, Out, Context>;
  destructive<S extends StandardSchemaV1, Out, Payload = void>(
    spec: StandardSpec<S, Out, Confirmed<Payload>> & MutableOptions<NoInfer<Out>> & ConfirmedStandardExtra<S, Payload>,
  ): StandardCallable<"destructive", S, Out, Confirmed<Payload>>;

  register(server: McpServer, functions: Readonly<Record<string, AnyHolonFn>>, options?: RegisterOptions): void;
}

// Signatures and App types.

export interface Signature {
  description: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  text?: boolean;
  confirmed?: boolean;
  noInput?: boolean;
  customInput?: boolean;
}

export type SiteSignatures = Readonly<Record<string, Signature>>;
export type Signatures = SiteSignatures & {
  readonly "@sites"?: Readonly<Record<string, SiteSignatures>>;
};

export interface Manifest {
  name: string;
  version: string;
  description: string;
  title?: string;
  websiteUrl?: string;
  icons?: Icon[];
}

export interface AppConfig<F extends Readonly<Record<string, AnyHolonFn>> = Readonly<Record<string, AnyHolonFn>>> extends Manifest {
  instructions?: string;
  page?: Page | URL;
  confirmWithin?: number;
  extensions?: readonly ServerExtension[];
  server?: Omit<McpServerOptions, "extensions">;
  handler?: CreateMcpHandlerOptions;
  setup?: (server: McpServer, extra: { request?: McpRequestContext; page?: Page }) => void;
  functions: F;
}

// Internal function descriptors and option validation.

interface FnMeta {
  effect: Effect;
  run: (...args: unknown[]) => unknown;
  input?: StandardSchemaV1;
  title?: string;
  page?: PageOption;
  content?: (output: unknown) => Awaitable<string | ContentBlock[]>;
  idempotent?: boolean;
  confirm?: ((...args: unknown[]) => Awaitable<string | Prompt<unknown>>) | false;
  clone?: (input: unknown) => unknown;
  mcp?: McpOption;
}

const declared = new WeakMap<object, FnMeta>();
const validator = new CfWorkerJsonSchemaValidator();
const RESERVED_NAMES = new Set([...Object.getOwnPropertyNames(Object.prototype), "prototype", "then", "toJSON"]);
const VALID_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const EMPTY_INPUT_SCHEMA = { type: "object", properties: {}, additionalProperties: false } as const;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && [Object.prototype, null].includes(Object.getPrototypeOf(v) as object | null);
const isObjectLike = (v: unknown): v is Record<string, unknown> => isRecord(v) && !(v instanceof Date);
const isPrompt = (v: unknown): v is Prompt<unknown> => typeof v === "object" && v !== null && promptBrand in v;
const isConfirmedObject = (v: unknown): v is Confirmed<unknown> =>
  typeof v === "object" && v !== null && (v as Record<symbol, unknown>)[confirmedBrand] === true;

const isStandardSchema = (v: unknown): v is StandardSchemaV1 => {
  const std = isRecord(v) ? v["~standard"] : undefined;
  return isRecord(std) && std.version === 1 && typeof std.validate === "function";
};

const READ_KEYS = ["title", "page", "content", "mcp"] as const;
const WRITE_KEYS = [...READ_KEYS, "idempotent", "confirm"] as const;
const READ_SPEC_KEYS = [...READ_KEYS, "input", "run"] as const;
const WRITE_SPEC_KEYS = [...WRITE_KEYS, "input", "run", "clone"] as const;

function expect(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new TypeError(msg);
}

function validateOptions(effect: Effect, options: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(options)) {
    expect(allowed.includes(key), `fn.${effect} does not accept option "${key}"`);
  }
  expect(options.title === undefined || typeof options.title === "string", `fn.${effect}: title must be a string`);
  expect(options.idempotent === undefined || typeof options.idempotent === "boolean", `fn.${effect}: idempotent must be a boolean`);
  expect(!("content" in options) || typeof options.content === "function", `fn.${effect}: content must be a function`);
  if (options.page !== undefined) {
    const p = options.page;
    const validObj = isPlain(p) && Array.isArray(p.visibility) && p.visibility.every(v => v === "model" || v === "app");
    expect(typeof p === "boolean" || validObj, `fn.${effect}: page must be a boolean or { visibility: ("model" | "app")[] }`);
  }
  if (options.mcp !== undefined) {
    expect(isPlain(options.mcp), `fn.${effect}: mcp must be a plain object`);
    for (const k of Object.keys(options.mcp)) {
      expect(k === "icons" || k === "_meta", `fn.${effect}: mcp does not accept "${k}"`);
    }
    const meta = options.mcp._meta;
    if (meta !== undefined) {
      expect(isPlain(meta), `fn.${effect}: mcp._meta must be a plain object`);
      expect(!("ui" in meta), `fn.${effect}: use page instead of mcp._meta.ui`);
      expect(!("sh.holon/fn" in meta), `fn.${effect}: mcp._meta["sh.holon/fn"] is reserved`);
    }
  }
  if (effect === "destructive") {
    expect(Object.hasOwn(options, "confirm"), "fn.destructive requires confirm (a callback, or false)");
    expect(options.confirm === false || typeof options.confirm === "function", "fn.destructive: confirm must be a function or false");
  } else {
    expect(!("confirm" in options) || typeof options.confirm === "function", `fn.${effect}: confirm must be a function`);
  }
  if (options.clone !== undefined) {
    expect(typeof options.confirm === "function", `fn.${effect}: clone is only allowed with a confirm callback`);
    expect(typeof options.clone === "function", `fn.${effect}: clone must be a function`);
  }
}

function declareFn(effect: Effect, target: unknown, rawOptions?: unknown): unknown {
  let run: (...args: unknown[]) => unknown;
  let input: StandardSchemaV1 | undefined;
  let options: Record<string, unknown>;

  if (typeof target === "function") {
    expect(!declared.has(target), `A function can only be declared once (already declared with fn.${declared.get(target)?.effect})`);
    expect(rawOptions === undefined || isPlain(rawOptions), `fn.${effect} takes its options as a plain object`);
    options = rawOptions ? { ...rawOptions } : {};
    validateOptions(effect, options, effect === "read" ? READ_KEYS : WRITE_KEYS);
    run = target as (...args: unknown[]) => unknown;
  } else if (isPlain(target)) {
    expect(rawOptions === undefined, `fn.${effect}({ input, run, ... }) takes a single options object`);
    options = { ...target };
    validateOptions(effect, options, effect === "read" ? READ_SPEC_KEYS : WRITE_SPEC_KEYS);
    expect(isStandardSchema(options.input), `fn.${effect}: input must be a Standard Schema v1 object`);
    expect(typeof options.run === "function", `fn.${effect}: run must be a function`);
    input = options.input;
    run = options.run as (...args: unknown[]) => unknown;
  } else {
    throw new TypeError(`fn.${effect} expects a function or { input, run, ... }`);
  }

  const hasConfirm = typeof options.confirm === "function";
  const meta: FnMeta = {
    effect,
    run,
    input,
    title: options.title as string | undefined,
    page: options.page as PageOption | undefined,
    content: options.content as FnMeta["content"],
    idempotent: options.idempotent as boolean | undefined,
    confirm: options.confirm as FnMeta["confirm"],
    clone: options.clone as FnMeta["clone"],
    mcp: options.mcp as McpOption | undefined,
  };

  const wrapped = function holonFn(...args: unknown[]): unknown {
    if (hasConfirm) {
      const maybeCtx = args.length >= 2 ? args[1] : args[0];
      expect(isConfirmedObject(maybeCtx), "A confirmed function cannot be called directly without confirmation.");
    }
    return input ? (async () => run(await validateStandard(input, args[0]), ...args.slice(1)))() : run(...args);
  };
  if (run.name) Object.defineProperty(wrapped, "name", { value: run.name, configurable: true });
  declared.set(wrapped, meta);
  return wrapped;
}

// Caller site resolution and 4-step signature lookup (sandbox and prod safe).

interface CallSite {
  file: string;
  line: number;
  column: number;
}

const selfFile = fileURLToPath(import.meta.url);
const selfUrl = import.meta.url;
const posix = (p: string): string => p.split(sep).join("/");
const getOwnSignatures = (map: Record<string, unknown>, key: string): Signatures | undefined =>
  Object.hasOwn(map, key) && isRecord(map[key]) ? (map[key] as Signatures) : undefined;

function callerSite(): CallSite {
  let sites: ReturnType<typeof getCallSites>;
  try {
    sites = getCallSites(25);
  } catch {
    sites = [];
  }
  for (const site of sites) {
    const raw = site.scriptName;
    if (!raw || raw.startsWith("node:") || raw === "[eval]" || raw === selfUrl || raw === selfFile) continue;
    let file: string | undefined;
    try {
      file = raw.startsWith("file:") ? fileURLToPath(raw) : isAbsolute(raw) ? raw : undefined;
    } catch {
      continue;
    }
    if (!file || file === selfFile) continue;
    const col = (site as { columnNumber?: number; column?: number }).columnNumber ?? (site as { column?: number }).column ?? 0;
    return { file, line: site.lineNumber, column: col };
  }
  throw new Error("Could not determine caller file location for Holon app registration.");
}

function lookupInMap(map: Record<string, unknown>, file: string): Signatures | undefined {
  const normalized = posix(file);
  const direct = getOwnSignatures(map, file) ?? getOwnSignatures(map, normalized);
  if (direct) return direct;
  // Match package-relative POSIX keys (longest suffix match) without calling node:fs.
  let bestKey: string | undefined;
  for (const key of Object.keys(map)) {
    if (!isRecord(map[key])) continue;
    const rel = key.replace(/^\.\//, "");
    if ((normalized === rel || normalized.endsWith(`/${rel}`)) && (!bestKey || rel.length > bestKey.length)) {
      bestKey = key;
    }
  }
  return bestKey ? (map[bestKey] as Signatures) : undefined;
}

const fileSignaturesCache = new Map<string, Signatures>();
const registerConfirmCache = new Map<string, Confirmations>();

function loadFileSignatures(callerFile: string): Signatures {
  // 1. Check globalThis[Symbol.for("holon.signatures")] and import.meta.holon?.signatures WITHOUT calling node:fs.
  const globalStore = (globalThis as Record<symbol, unknown>)[Symbol.for("holon.signatures")];
  if (isRecord(globalStore)) {
    const map = isRecord(globalStore.files) ? globalStore.files : globalStore;
    const found = lookupInMap(map, callerFile);
    if (found) return found;
    try {
      const byReal = lookupInMap(map, realpathSync(callerFile));
      if (byReal) return byReal;
    } catch {
      // Ignore fs errors in permission sandboxes.
    }
  }

  const metaHook = (import.meta as unknown as { holon?: { signatures?: (file: string) => Signatures | undefined } }).holon?.signatures;
  if (typeof metaHook === "function") {
    const hooked = metaHook(callerFile);
    if (hooked) return hooked;
  }

  const cached = fileSignaturesCache.get(callerFile);
  if (cached) return cached;

  // 2. Check <pkgRoot>/.holon/signatures.json (guarded in try/catch for permission sandboxes).
  try {
    for (let dir = dirname(callerFile); ; dir = dirname(dir)) {
      if (existsSync(join(dir, "package.json"))) {
        const frozenPath = join(dir, ".holon", "signatures.json");
        if (existsSync(frozenPath)) {
          const parsed = JSON.parse(readFileSync(frozenPath, "utf8")) as unknown;
          if (isRecord(parsed) && parsed.version === 1 && isRecord(parsed.files)) {
            const found =
              getOwnSignatures(parsed.files, posix(relative(dir, callerFile))) ??
              getOwnSignatures(parsed.files, posix(relative(realpathSync(dir), realpathSync(callerFile))));
            if (found) {
              fileSignaturesCache.set(callerFile, found);
              return found;
            }
          }
        }
        break;
      }
      if (dirname(dir) === dir) break;
    }
  } catch {
    // Fall through to live derive().
  }

  // 3. Fall back to live TypeScript 7.1 derive(callerFile).
  const derived = derive(callerFile);
  fileSignaturesCache.set(callerFile, derived);
  return derived;
}

const resolveSiteSignatures = (sigs: Signatures, site: CallSite): SiteSignatures =>
  sigs["@sites"]?.[`${site.line}:${site.column}`] ?? sigs["@sites"]?.[`${site.line}`] ?? sigs;

// Confirmation seals (lazy crypto, caller.session bound, raw wire args).

const SEAL = "holon-confirm.";
const asking = Symbol("holon.asking");

interface Asked {
  tool: string;
  sent: string;
  question: string;
  until: number;
}

interface Rounds {
  sealed?: string;
  rawArgs?: unknown;
  asked?: Asked;
}

interface Confirmations {
  settle(
    tool: string,
    question: string,
    raw: ServerContext,
    how: { legacy: boolean; within: number },
  ): Promise<true | CallToolResult | InputRequiredResult>;
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
}

function createConfirmations(): Confirmations {
  let codec: RequestStateCodec<Asked> | undefined;
  // Lazily create HMAC key on first confirmed call, never during `new App` or module load.
  const sealed = () =>
    (codec ??= createRequestStateCodec<Asked>({
      key: crypto.getRandomValues(new Uint8Array(32)),
      ttlSeconds: 86400,
      bind: ctx => {
        const { principal, caller } = getContext(ctx.http ?? {});
        return canonical([
          principal?.issuer ?? null,
          principal?.subject ?? null,
          principal?.clientId ?? null,
          principal?.actor ?? null,
          caller?.app ?? null,
          caller?.session ?? null,
        ]);
      },
    }));
  const digest = async (value: unknown) =>
    Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(value)))).toString("base64url");

  return {
    async settle(tool, question, raw, { legacy, within }) {
      if (typeof question !== "string" || !question.trim()) throw new Error(`${tool}'s confirm returned no question`);
      const rounds = (raw.mcpReq as { [asking]?: Rounds })[asking] ?? {};
      // Always hash raw wire JSON arguments captured before any Standard Schema / Zod `.transform()` ran.
      const now = Date.now() / 1000;
      const current: Asked = {
        tool,
        sent: await digest(rounds.rawArgs ?? {}),
        question: await digest(question),
        until: now + within,
      };
      const asked = legacy
        ? rounds.asked
        : rounds.sealed
          ? await sealed().verify(rounds.sealed.slice(SEAL.length), raw).catch(() => undefined)
          : undefined;
      const answer = inputResponse(raw.mcpReq.inputResponses, "confirm");
      if (
        asked &&
        asked.until >= now &&
        asked.tool === current.tool &&
        asked.sent === current.sent &&
        asked.question === current.question &&
        answer.kind === "elicit"
      ) {
        return answer.action === "accept" ? true : failure(`${tool} was not confirmed, so it did nothing.`);
      }
      if (legacy) rounds.asked = current;
      return inputRequired({
        inputRequests: {
          confirm: inputRequired.elicit({ message: question, requestedSchema: { type: "object", properties: {} } }),
        },
        ...(!legacy && { requestState: SEAL + (await sealed().mint(current, raw)) }),
      });
    },
  };
}

// Output projection (`declaredOnly`) and error redaction.

type Schema = {
  type?: string;
  format?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: Schema | boolean;
  items?: Schema;
  anyOf?: Schema[];
  $defs?: Record<string, Schema>;
  $ref?: string;
  const?: unknown;
  enum?: unknown[];
};

const branchValidators = new WeakMap<Schema, ReturnType<typeof validator.getValidator>>();

function resolveRef(schema: Schema, defs: Record<string, Schema>): Schema {
  if (schema.$ref?.startsWith("#/$defs/")) {
    const target = defs[schema.$ref.slice("#/$defs/".length)];
    if (target) return resolveRef(target, defs);
  }
  return schema;
}

function getBranchValidator(alt: Schema, defs: Record<string, Schema>): ReturnType<typeof validator.getValidator> {
  let check = branchValidators.get(alt);
  if (!check) {
    check = validator.getValidator((Object.keys(defs).length ? { ...alt, $defs: defs } : alt) as never);
    branchValidators.set(alt, check);
  }
  return check;
}

function isRecursiveJsonRef(schema: Schema, defs: Record<string, Schema>): boolean {
  const ref = schema.$ref;
  const target = ref?.startsWith("#/$defs/") ? defs[ref.slice("#/$defs/".length)] : undefined;
  return Boolean(
    target?.anyOf &&
      target.anyOf.some(b => b.type === "array" && b.items?.$ref === ref) &&
      target.anyOf.some(b => b.type === "object" && typeof b.additionalProperties === "object" && b.additionalProperties.$ref === ref),
  );
}

function declaredOnly(
  value: unknown,
  rawSchema: Schema,
  defs: Record<string, Schema> = rawSchema.$defs ?? {},
  seen: Set<object> = new Set(),
): unknown {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`non-finite number (${value}) is not valid JSON`);
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === "bigint" || typeof value === "function" || typeof value === "symbol" || value === undefined) {
    throw new Error(`value of type ${typeof value} is not valid JSON`);
  }

  const schema = isRecursiveJsonRef(rawSchema, defs) ? {} : resolveRef(rawSchema, defs);
  const isFreeJson = schema.type === undefined && !("const" in schema) && !schema.enum && !schema.anyOf;

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new Error("invalid Date cannot be serialized as date-time");
    if (schema.type === "string" && schema.format === "date-time") return value.toISOString();
    if (!schema.anyOf) throw new Error("Date is only allowed where the return type declares Date");
  }

  if (schema.anyOf) {
    const candidates: { reduced: unknown; discriminantMatches: number; strippedKeys: number }[] = [];
    for (const rawAlt of schema.anyOf) {
      let reduced: unknown;
      try {
        reduced = declaredOnly(value, rawAlt, defs, seen);
      } catch {
        continue;
      }
      if (!getBranchValidator(rawAlt, defs)(reduced).valid) continue;

      const alt = resolveRef(rawAlt, defs);
      let discriminantMatches = 0;
      let strippedKeys = 0;
      if (alt.type === "object" && isObjectLike(reduced) && isObjectLike(value)) {
        const inputKeys = Object.entries(value).filter(([, v]) => v !== undefined).length;
        strippedKeys = Math.max(0, inputKeys - Object.keys(reduced).length);
        for (const [k, ps] of Object.entries(alt.properties ?? {})) {
          if (!Object.hasOwn(reduced, k)) continue;
          const rps = resolveRef(ps, defs);
          if ("const" in rps || Array.isArray(rps.enum)) discriminantMatches++;
        }
      }
      candidates.push({ reduced, discriminantMatches, strippedKeys });
    }

    if (candidates.length === 0) throw new Error("value does not match any declared union branch");
    if (candidates.length === 1) return candidates[0]!.reduced;

    // Prefer unanimity across all matches, then exact (zero stripped keys) matches, then unique discriminant winners.
    // Never pick a branch by JSON byte length.
    const maxDisc = Math.max(...candidates.map(c => c.discriminantMatches));
    for (const tier of [
      candidates,
      candidates.filter(c => c.strippedKeys === 0),
      maxDisc > 0 ? candidates.filter(c => c.discriminantMatches === maxDisc) : [],
    ]) {
      if (tier.length && tier.every(c => canonical(c.reduced) === canonical(tier[0]!.reduced))) return tier[0]!.reduced;
    }
    throw new Error("ambiguous union result with multiple matching branches; add a discriminant or return only declared fields");
  }

  if (Array.isArray(value) && (isFreeJson || (schema.type === "array" && schema.items))) {
    if (seen.has(value)) throw new Error("circular array cannot be serialized as JSON");
    seen.add(value);
    try {
      const itemSchema = isFreeJson ? {} : schema.items!;
      return value.map(item => {
        if (item === undefined) throw new Error("undefined array element is not valid JSON");
        return declaredOnly(item, itemSchema, defs, seen);
      });
    } finally {
      seen.delete(value);
    }
  }

  if (isObjectLike(value) && (isFreeJson || schema.type === "object")) {
    if (seen.has(value)) throw new Error("circular object cannot be serialized as JSON");
    seen.add(value);
    try {
      const kept: [string, unknown][] = [];
      for (const [key, member] of Object.entries(value)) {
        if (member === undefined) continue;
        const declares = isFreeJson
          ? {}
          : schema.properties && Object.hasOwn(schema.properties, key)
            ? schema.properties[key]
            : schema.additionalProperties;
        if (declares === true) kept.push([key, declaredOnly(member, {}, defs, seen)]);
        else if (declares && typeof declares === "object") kept.push([key, declaredOnly(member, declares, defs, seen)]);
      }
      return Object.fromEntries(kept);
    } finally {
      seen.delete(value);
    }
  }

  return value;
}

// Human-friendly rewriting of @cfworker/json-schema validation messages.
function friendlyIssues(issues: readonly { message: string }[]): string {
  const cleaned: string[] = [];
  for (const { message } of issues) {
    for (const part of message.split("; ")) {
      const unknownProp = /Property "([^"]+)" does not match additional properties schema/.exec(part);
      if (unknownProp) {
        cleaned.push(`Unexpected argument "${unknownProp[1]}"`);
      } else if (!/False boolean schema\.?$/.test(part) && !/Property "[^"]+" does not match schema\.?$/.test(part)) {
        cleaned.push(part.replace(/^#\/?/, ""));
      }
    }
  }
  return cleaned.length ? cleaned.join("; ") : issues.map(i => i.message).join("; ");
}

type Failure = CallToolResult & { content: [{ type: "text"; text: string }] };

const failure = (message: string, data?: Record<string, unknown>): Failure => ({
  isError: true,
  content: [{ type: "text", text: message }],
  ...(data && { structuredContent: data }),
});

const blocks = (value: string | ContentBlock[]): ContentBlock[] =>
  typeof value === "string" ? [{ type: "text", text: value }] : value;

async function validateStandard(schema: StandardSchemaV1, value: unknown): Promise<unknown> {
  const res = await schema["~standard"].validate(value);
  if ("issues" in res && res.issues) throw new ToolError(friendlyIssues(res.issues));
  return res.value;
}

const TYPED_ARRAY_PROTO = Object.getPrototypeOf(Uint8Array.prototype) as object;
const noOwnKeys = (v: object): boolean => Reflect.ownKeys(v).length === 0;

function isStructuredCloneSafe(value: unknown, seen: Set<object> = new Set()): boolean {
  if (typeof value !== "object" || value === null) return typeof value !== "function" && typeof value !== "symbol";
  if (seen.has(value)) return true;
  seen.add(value);
  const proto = Object.getPrototypeOf(value) as object | null;
  if (types.isDate(value)) return proto === Date.prototype && noOwnKeys(value);
  if (types.isRegExp(value)) {
    const keys = Reflect.ownKeys(value);
    return proto === RegExp.prototype && keys.length === 1 && keys[0] === "lastIndex" && value.lastIndex === 0;
  }
  if (types.isArrayBuffer(value)) return proto === ArrayBuffer.prototype && noOwnKeys(value);
  if (ArrayBuffer.isView(value)) {
    if (!types.isArrayBuffer(value.buffer) || !isStructuredCloneSafe(value.buffer, seen)) return false;
    if (types.isDataView(value)) return proto === DataView.prototype && noOwnKeys(value);
    return (
      types.isTypedArray(value) &&
      proto !== null &&
      Object.getPrototypeOf(proto) === TYPED_ARRAY_PROTO &&
      Object.getOwnPropertySymbols(value).length === 0 &&
      Object.getOwnPropertyNames(value).length === value.length
    );
  }
  if (types.isMap(value)) {
    return proto === Map.prototype && noOwnKeys(value) && [...value.entries()].every(([k, v]) => isStructuredCloneSafe(k, seen) && isStructuredCloneSafe(v, seen));
  }
  if (types.isSet(value)) {
    return proto === Set.prototype && noOwnKeys(value) && [...value.values()].every(v => isStructuredCloneSafe(v, seen));
  }
  const isArray = proto === Array.prototype;
  if (isArray ? !Array.isArray(value) : proto !== Object.prototype) return false;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === "symbol") return false;
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !("value" in desc) || (!desc.enumerable && !(isArray && key === "length")) || !isStructuredCloneSafe(desc.value, seen)) {
      return false;
    }
  }
  return true;
}

function frozen<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const member of Object.values(Object.freeze(value))) frozen(member);
  }
  return value;
}

const withMcp = <T extends object>(obj: T, mcp: ServerContext): T =>
  Object.freeze(Object.defineProperty(obj, "mcp", { value: mcp, enumerable: false }));

function makeContext(raw: ServerContext): Context {
  const { principal: admitted, caller, origin } = getContext(raw.http ?? {});
  const authInfo = raw.http?.authInfo;
  const mcp = authInfo ? { ...raw, http: { ...raw.http, authInfo: { ...authInfo, token: "" } } } : raw;
  return withMcp(
    {
      principal: admitted ? frozen(admitted) : null,
      caller: caller && frozen(caller),
      origin,
      signal: raw.mcpReq.signal,
    } as Context,
    mcp,
  );
}

const makeConfirmed = <T>(ctx: Context, value: T): Confirmed<T> =>
  withMcp({ ...ctx, [confirmedBrand]: true as const, value } as Confirmed<T>, ctx.mcp);

const oneLine = (text: string): string =>
  text.slice(0, 4096).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);

function crashed(what: string, cause: unknown): Failure {
  const reference = crypto.randomUUID();
  const detail = cause instanceof Error ? `${cause.name}: ${oneLine(cause.message)}` : oneLine(String(cause));
  console.error(`${what} failed (${reference})\n  ${detail}`);
  return failure(`${what} failed. The app's logs have the cause, under ${reference}.`);
}

function failed(what: string, error: unknown): Failure {
  if (error instanceof ToolError) {
    try {
      const data = error.data === undefined ? undefined : declaredOnly(error.data, {});
      expect(data === undefined || isPlain(data), "A ToolError's data must be a plain JSON object");
      return failure(String(error.message), data);
    } catch (unsent) {
      return crashed(what, unsent);
    }
  }
  return crashed(what, error);
}

// Registration onto McpServer (`App` and `fn.register`).

function normalizeFunctions(functions: unknown): Map<string, FnMeta> {
  expect(typeof functions === "object" && functions !== null, "functions must be an object mapping tool names to fn.read/fn.write/fn.destructive declarations");
  const entries = new Map<string, FnMeta>();
  for (const [name, value] of Object.entries(functions as Record<string, unknown>)) {
    expect(VALID_NAME.test(name), `Function name ${JSON.stringify(name)} is invalid`);
    expect(!RESERVED_NAMES.has(name), `Function name "${name}" is reserved`);
    expect(typeof value === "function" && declared.has(value), `Function "${name}" must be declared with fn.read, fn.write, or fn.destructive`);
    entries.set(name, declared.get(value)!);
  }
  return entries;
}

function registerFunctions(
  signatures: SiteSignatures,
  confirmation: Confirmations,
  server: McpServer,
  entries: Map<string, FnMeta>,
  options: RegisterOptions = {},
): void {
  const { confirmWithin = 600 } = options;
  expect(typeof confirmWithin === "number" && Number.isFinite(confirmWithin) && confirmWithin > 0, "confirmWithin must be a positive number of seconds");

  const confirmedNames = new Set([...entries].filter(([, m]) => typeof m.confirm === "function").map(([k]) => k));
  if (confirmedNames.size > 0) {
    server.server.use("tools/call", (request, ctx, next) => {
      const params = request.params as { name?: unknown; arguments?: unknown } | undefined;
      if (typeof params?.name !== "string" || !confirmedNames.has(params.name)) return next(request, ctx);
      const state = ctx.mcpReq.requestState<unknown>();
      const sealed = typeof state === "string" && state.startsWith(SEAL) ? state : undefined;
      return next(request, {
        ...ctx,
        mcpReq: {
          ...ctx.mcpReq,
          ...(sealed && { requestState: () => undefined }),
          [asking]: { sealed, rawArgs: params.arguments ?? {} } satisfies Rounds,
        } as typeof ctx.mcpReq,
      });
    });
  }

  const registerTool = server.registerTool.bind(server) as (
    toolName: string,
    toolConfig: object,
    callback: (...args: never[]) => unknown,
  ) => unknown;

  for (const [name, meta] of entries) {
    const signature = signatures[name];
    expect(signature, `${name} was not read from source`);

    const confirmFn = meta.confirm;
    const hasConfirm = typeof confirmFn === "function";
    expect(!(hasConfirm && !signature.confirmed), `${name} has a confirm callback, so it must take Confirmed<T>`);
    expect(!(!hasConfirm && signature.confirmed), `${name} takes Confirmed<T>, so it requires a confirm callback`);
    expect(!meta.page || options.page, `${name} uses page, but no page was configured`);

    const outputValidator = signature.outputSchema ? fromJsonSchema(signature.outputSchema as never, validator) : undefined;
    expect(!meta.content || outputValidator, `${name} does not return an object; content is only allowed on structured results`);

    const customInput = meta.input;
    const hasInput = Boolean(customInput) || (!signature.noInput && Boolean(signature.inputSchema));
    const baseInputSchema = customInput ?? fromJsonSchema((signature.inputSchema ?? EMPTY_INPUT_SCHEMA) as never, validator);
    const inputSchema = customInput
      ? customInput
      : {
          ...baseInputSchema,
          "~standard": {
            ...baseInputSchema["~standard"],
            async validate(value: unknown) {
              const res = await baseInputSchema["~standard"].validate(value);
              return "issues" in res && res.issues ? { issues: [{ message: friendlyIssues(res.issues) }] } : res;
            },
          },
        };

    const call = async (input: unknown, raw: ServerContext): Promise<unknown> => {
      try {
        const ctx = makeContext(raw);
        let ctxArg: Context | Confirmed<unknown> = ctx;
        if (hasConfirm) {
          const legacy = !((server.server.getNegotiatedProtocolVersion() ?? "") >= "2026-07-28");
          if (legacy && !server.server.getClientCapabilities()?.elicitation) {
            return failure(`${name} asks its caller to confirm first, which this client cannot do.`);
          }
          let confirmInput: unknown;
          if (hasInput) {
            if (meta.clone) confirmInput = meta.clone(input);
            else if (isStructuredCloneSafe(input)) confirmInput = structuredClone(input);
            else {
              throw new TypeError(
                `${name}: confirmed schema output cannot be safely copied with structuredClone (e.g. class instance, URL, accessor, or SharedArrayBuffer); pass clone(input) in the function options to snapshot it for confirm.`,
              );
            }
          }
          const promptOut = await confirmFn(...(hasInput ? [confirmInput, ctx] : [ctx]));
          let question: string;
          let payload: unknown;
          if (isPrompt(promptOut)) ({ question, value: payload } = promptOut);
          else if (typeof promptOut === "string") question = promptOut;
          else throw new Error(`${name}'s confirm must return a string or ask(question, value)`);

          const settled = await confirmation.settle(name, question, raw, { legacy, within: confirmWithin });
          if (settled !== true) return settled;
          ctxArg = makeConfirmed(ctx, payload);
        }

        ctx.signal.throwIfAborted();
        const value = await meta.run(...(hasInput ? [input, ctxArg] : [ctxArg]));

        if (!outputValidator) {
          if (!signature.text || value === undefined) return { content: [] };
          if (typeof value !== "string") throw new Error(`${name} returned a non-string for a text signature`);
          return { content: blocks(value) };
        }
        if (value === undefined) throw new Error(`${name} returned undefined for an object signature`);

        const sent = declaredOnly(value, signature.outputSchema as Schema);
        const checked = await outputValidator["~standard"].validate(sent);
        if (checked.issues) {
          throw new Error(`${name} returned a value its signature does not describe: ${friendlyIssues(checked.issues)}`);
        }
        if (!meta.content) return { structuredContent: sent };
        const result = { structuredContent: sent, content: declaredOnly(blocks(await meta.content(structuredClone(sent))), {}) };
        if (!isCallToolResult(result)) throw new Error(`${name}'s content returned invalid blocks`);
        return result;
      } catch (error) {
        return raw.mcpReq.signal.aborted ? failure(`${name} was cancelled.`) : failed(name, error);
      }
    };

    const annotations: ToolAnnotations = {
      readOnlyHint: meta.effect === "read",
      ...(meta.effect !== "read" && { destructiveHint: meta.effect === "destructive" }),
      ...(meta.idempotent !== undefined && { idempotentHint: meta.idempotent }),
    };

    const pageMeta = meta.page && options.page && {
      ui: {
        ...options.page.meta.ui,
        ...(typeof meta.page === "object" && { visibility: meta.page.visibility }),
      },
    };

    registerTool(
      name,
      {
        ...(meta.title && { title: meta.title }),
        description: signature.description,
        inputSchema,
        ...(outputValidator && { outputSchema: outputValidator }),
        annotations,
        ...(meta.mcp?.icons && { icons: meta.mcp.icons }),
        _meta: {
          ...meta.mcp?._meta,
          ...pageMeta,
          "sh.holon/fn": {
            effect: meta.effect,
            output: outputValidator ? "object" : signature.text ? "text" : "void",
            confirm: hasConfirm,
          },
        },
      },
      (input: unknown, raw: ServerContext) => call(input, raw),
    );
  }
}

function resolvePage(input: Page | URL | undefined): { page?: Page; frontend?: URL } {
  if (input === undefined) return {};
  if (input instanceof URL) {
    expect(input.protocol === "file:", "page URL must use the file: protocol");
    if (/\.(?:html?)$/i.test(input.pathname)) return { page: createPage(input), frontend: new URL("./", input) };
    const dir = new URL(input.href.replace(/\/?$/, "/"));
    return { page: createPage(new URL("index.html", dir)), frontend: dir };
  }
  expect(typeof input === "object" && input !== null && typeof input.setup === "function" && isRecord(input.meta), "page must be a file: URL or a Page from createPage()");
  return { page: input };
}

// Public `fn` helpers and `App` class.

/** Declares typed Holon app functions and registers them onto raw MCP servers. */
export const fn: FnHelpers = Object.freeze({
  read: ((target: unknown, options?: unknown) => declareFn("read", target, options)) as FnHelpers["read"],
  write: ((target: unknown, options?: unknown) => declareFn("write", target, options)) as FnHelpers["write"],
  destructive: ((target: unknown, options?: unknown) => declareFn("destructive", target, options)) as FnHelpers["destructive"],
  register(server: McpServer, functions: Readonly<Record<string, AnyHolonFn>>, options: RegisterOptions = {}): void {
    const site = callerSite();
    const entries = normalizeFunctions(functions);
    const sigs = resolveSiteSignatures(loadFileSignatures(site.file), site);
    const siteKey = `${site.file}:${site.line}:${site.column}`;
    const conf = registerConfirmCache.get(siteKey) ?? (registerConfirmCache.set(siteKey, createConfirmations()), registerConfirmCache.get(siteKey)!);
    registerFunctions(sigs, conf, server, entries, options);
  },
});

/**
 * A Holon MCP application built from typed functions. Implements `McpHttpHandler` (`fetch`, `close`, `notify`, `bus`)
 * plus `createServer` and optional `frontend`, so `export default new App(...)` works directly with `holon-serve`,
 * `testApp`, and `holon` CLI extraction.
 */
export class App<const F extends Readonly<Record<string, AnyHolonFn>> = Readonly<Record<string, AnyHolonFn>>> implements McpHttpHandler {
  readonly functions: F;
  readonly frontend?: URL;
  readonly fetch: McpHttpHandler["fetch"];
  readonly close: McpHttpHandler["close"];
  readonly notify: McpHttpHandler["notify"];
  readonly bus: McpHttpHandler["bus"];
  readonly createServer: (request?: McpRequestContext) => McpServer;

  constructor(config: AppConfig<F>) {
    expect(isPlain(config), "new App(...) expects a plain configuration object");
    const site = callerSite();
    const entries = normalizeFunctions(config.functions);
    this.functions = Object.freeze({ ...config.functions }) as F;
    const { page, frontend } = resolvePage(config.page);
    this.frontend = frontend;

    const info = {
      name: config.name,
      version: config.version,
      description: config.description,
      ...(config.title !== undefined && { title: config.title }),
      ...(config.websiteUrl !== undefined && { websiteUrl: config.websiteUrl }),
      ...(config.icons !== undefined && { icons: config.icons }),
    };

    const serverOptions: McpServerOptions = {
      ...config.server,
      ...(config.instructions !== undefined && { instructions: config.instructions }),
      extensions: [...(page ? [page] : []), ...(config.extensions ?? [])],
    };

    const conf = createConfirmations();
    let resolvedSigs: SiteSignatures | undefined;
    const getSigs = (): SiteSignatures => (resolvedSigs ??= resolveSiteSignatures(loadFileSignatures(site.file), site));

    const createServer = (request?: McpRequestContext): McpServer => {
      const server = new McpServer(info, serverOptions);
      registerFunctions(getSigs(), conf, server, entries, { page, request, confirmWithin: config.confirmWithin });
      config.setup?.(server, { request, page });
      return server;
    };

    // Fail fast on signature, confirmation, or page misconfiguration without initializing crypto.
    void createServer().close();

    const handler = createMcpHandler(createServer, config.handler);
    this.createServer = createServer;
    this.fetch = (request, given) =>
      handler.fetch(request, given?.authInfo ? { ...given, authInfo: { ...given.authInfo, token: "" } } : given);
    this.close = () => handler.close();
    this.notify = handler.notify;
    this.bus = handler.bus;
  }
}

/** Extracts the function map type from an `App` instance (used by `holon-sh/testing`). */
export type AppFunctionsOf<A> = A extends App<infer F> ? F : Record<string, never>;
