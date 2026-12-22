import { isInputRequiredResult, ProtocolError, SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
import type { CacheableRequestOptions, CallToolRequest, CallToolRequestOptions, CallToolResult, InputRequiredResult, InputResponses, ReadResourceRequest, ReadResourceResult, Result, Tool } from "@modelcontextprotocol/client";
import type { IdentityOverride } from "#platform";
import { events } from "./ext/events.client.js";
import { downloads, isUploadRequiredResult, prepare, upload, type UploadRequiredResult } from "./ext/files.client.js";
import { endpointLink, environment, hostedLink, patient, schemas, scopedSignal, sleep, throwIfScopeEnded, unchecked, untilAborted, type EndpointLink, type Expect, type Link } from "./link.js";
import { RESERVED, ToolCallError } from "./protocol.js";
import type { AuthProvider, CallMetadata, CallOptions, CreateTaskResult, HolonClient, OwnClient, SessionClient, Task, ToolCall, ToolCallOptions, ToolClient, ToolResult } from "./protocol.js";

export { ToolCallError } from "./protocol.js";
export type { AuthProvider, CallOptions, CallMetadata, CompleteResult, CreateTaskResult, ElicitHandler, EventOccurrence, EventType, HolonClient, OwnClient, SessionClient, SubscribeOptions, Subscription, Task, ToolCall, ToolCallOptions, ToolResult, ToolClient } from "./protocol.js";

/** Connection settings for an MCP endpoint. */
export interface EndpointBinding {
  /** Streamable HTTP MCP endpoint. */
  endpoint: URL | string;
  /** Authentication provider; use application-owned credentials. */
  authProvider?: AuthProvider;
  /** Custom fetch implementation, for example for an in-process transport. */
  fetch?: typeof fetch;
  /** Optional X-Holon-Installation-UID routing header. */
  installationUID?: string;
  /** Close the session after every call instead of keeping one connection open. */
  scoped?: boolean;
  /** Origins the server may name as file upload or download targets, e.g. "https://storage.example.com". Unset, any https origin on a globally reachable address is allowed; set, only these, which may also be http on loopback or have a non-global address. */
  fileOrigins?: string[];
}
type Binding = EndpointBinding | { session: ToolSession };
/** The calling application. */
export interface Identity { name: string; version: string }
/** A server's lists, as its generated modules export them. A resource is listed by its URI with the schema of its contents, and an event by its name with the schema of its data. */
export interface Contract {
  readonly tools: ReadonlyArray<Listed & { readonly inputSchema: object }>;
  readonly resources?: ReadonlyArray<Listed>;
  readonly events?: ReadonlyArray<Listed>;
}
type Listed = { readonly name: string; readonly outputSchema?: object };
type Contracts = Readonly<Record<string, Contract | null>>;
type Arguments = Record<string, Record<string, unknown>>;
type Results = Record<string, unknown>;
/** A client whose inputs, outputs, resources and events have no types. */
export type RuntimeClient = ToolClient<Arguments, Results, Results, Arguments, Results>;
/** An environment-bound client whose inputs, outputs, resources and events have no types. */
export type RuntimeHolonClient = HolonClient<Arguments, Results, Results, Arguments, Results>;
/** The client a binding gives: a full client for an endpoint, a SessionClient for a session. */
type Bound<B extends Binding> = B extends EndpointBinding ? RuntimeClient : SessionClient<RuntimeClient>;
/** The subset of an MCP client a session must provide. A tool call may also resolve to the server's input_required question. */
export interface ToolSession {
  callTool(request: CallToolRequest["params"], options?: CallToolRequestOptions): Promise<CallToolResult | InputRequiredResult>;
  readResource(request: ReadResourceRequest["params"], options?: CacheableRequestOptions): Promise<ReadResourceResult>;
}
/** Optional validation hook. */
export interface CreateOptions {
  /** JSON Schema validator factory. A check may set errors, which a failure reports. */
  validator?: (schema: object) => { (value: unknown): boolean; errors?: unknown };
}

type Check = ReturnType<NonNullable<CreateOptions["validator"]>>;

function defaultValidator(schema: object): Check {
  const compiled = schemas.getValidator(schema);
  const check: Check = value => {
    if (value === undefined) {
      check.errors = "missing structuredContent";
      return false;
    }
    const { valid, errorMessage } = compiled(value);
    check.errors = errorMessage;
    return valid;
  };
  return check;
}

/** Clients of the apps an app requires, bound from the environment and acting for the caller of the request holon-sh/serve is answering. Under the app's own name are its tools, as calls to hand to another app. An app without a contract gets an untyped client. */
export function createApps<R extends Contracts, O extends string = never>(identity: Identity, requires: R, own?: O): { readonly [A in keyof R]: RuntimeHolonClient } & { readonly [A in O]: OwnClient<Arguments> } {
  const apps: Record<string, RuntimeHolonClient | OwnClient<Arguments>> = Object.create(null);
  for (const [name, contract] of Object.entries(requires)) {
    const view = (override?: IdentityOverride) => client(endpointLink(identity, name, () => environment(name, override)), contract);
    apps[name] = Object.freeze({
      ...view(),
      actAs: (subject: string, options?: { actor?: string }) => {
        const trimmed = typeof subject === "string" ? subject.trim() : "";
        if (!trimmed) throw new TypeError("actAs requires a non-empty subject");
        const rawActor = options?.actor?.trim();
        return view({ kind: "user", subject: trimmed, actor: rawActor && rawActor !== own ? rawActor : undefined });
      },
      asApp: () => view({ kind: "app" }),
    });
  }
  if (own !== undefined) apps[own] = ownClient(own);
  return Object.freeze(apps) as ReturnType<typeof createApps<R, O>>;
}

/** Clients of the apps bound explicitly: a full client for an endpoint, which keeps one session open unless scoped is true, and a SessionClient for a session. Close persistent clients on shutdown. */
export function bindApps<R extends Contracts, B extends Record<string, Binding>>(identity: Identity, requires: R, bindings: B & { [A in Exclude<keyof B, keyof R>]: never }, options?: CreateOptions): { readonly [A in keyof B]: Bound<B[A]> } {
  const apps: Record<string, SessionClient<RuntimeClient>> = Object.create(null);
  for (const [name, binding] of Object.entries<Binding>(bindings)) {
    const link = "session" in binding ? hostedLink(name, binding.session) : endpointLink(identity, name, () => binding);
    apps[name] = client(link, requires[name] ?? null, options);
  }
  return Object.freeze(apps) as { readonly [A in keyof B]: Bound<B[A]> };
}

function client(link: EndpointLink, contract: Contract | null): RuntimeClient;
function client(link: Link, contract: Contract | null, options?: CreateOptions): SessionClient<RuntimeClient>;
function client(link: Link, contract: Contract | null, { validator = defaultValidator }: CreateOptions = {}): SessionClient<RuntimeClient> {
  const expect: Expect = (schema, label) => {
    let check: Check | undefined;
    return value => {
      if (!schema) return;
      check ??= validator(schema);
      if (!check(value)) throw new Error(`Invalid ${label}: ${JSON.stringify(check.errors)}`);
    };
  };
  const { startTask, ...calls } = tools(link, contract, expect);
  return Object.freeze({
    ...calls,
    resources: resources(link, contract, expect),
    ...(!link.hosted && {
      startTask,
      getTask: (taskId: string, options?: CallOptions) => link.connected(options, async connection => {
        const task = await connection.client.request({ method: "tasks/get", params: { taskId } }, unchecked<Task>(), patient(options));
        return task.status === "completed" ? { ...task, result: await downloads(task.result, connection) } : task;
      }, { tasks: true }),
      updateTask: (taskId: string, inputResponses: InputResponses, options?: CallOptions) =>
        link.connected(options, ({ client }) => client.request({ method: "tasks/update", params: { taskId, inputResponses } }, unchecked<Result>(), patient(options)), { tasks: true }),
      cancelTask: (taskId: string, options?: CallOptions) =>
        link.connected(options, ({ client }) => client.request({ method: "tasks/cancel", params: { taskId } }, unchecked<Result>(), patient(options)), { tasks: true }),
      listTools: (options?: CallOptions) => link.connected(options, ({ client }) => client.listTools(undefined, patient(options))),
      ext: Object.freeze({ events: events(link, contract, expect) }),
      close: link.close,
    }),
  });
}

const reserved = new Set<string>(RESERVED);

const isCreateTaskResult = (value: unknown): value is CreateTaskResult =>
  typeof value === "object" && value !== null && "resultType" in value && value.resultType === "task";

const HEADER_MISMATCH = -32020;
const RFC9110_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PERMITTED_HEADER_TYPES = new Set(["string", "integer", "boolean"]);
const NON_REACHABLE_SCHEMA_KEYS = [
  "items", "prefixItems", "contains", "additionalProperties", "unevaluatedProperties",
  "unevaluatedItems", "propertyNames", "patternProperties", "dependentSchemas",
  "oneOf", "anyOf", "allOf", "not", "if", "then", "else", "$defs", "definitions",
] as const;
const OBJECT_VALUED_SCHEMA_KEYS = new Set(["patternProperties", "dependentSchemas", "$defs", "definitions"]);

function encodeMcpParamValue(value: string): string {
  const plain = value.length > 0
    && !(value.startsWith("=?base64?") && value.endsWith("?="))
    && value === value.trim()
    && [...value].every(ch => { const c = ch.codePointAt(0)!; return c === 9 || (c >= 32 && c <= 126); });
  if (plain) return value;
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCodePoint(byte);
  return `=?base64?${btoa(binary)}?=`;
}

function mcpParamHeaders(inputSchema: unknown, args: Record<string, unknown> | undefined): Record<string, string> | undefined {
  if (!inputSchema || typeof inputSchema !== "object" || !args) return undefined;
  const declarations: Array<{ path: string[]; headerName: string }> = [];
  const seenLower = new Set<string>();
  const visit = (node: unknown, path: string[], reachable: boolean): boolean => {
    if (!node || typeof node !== "object") return true;
    const schema = node as Record<string, unknown>;
    if (Object.hasOwn(schema, "x-mcp-header")) {
      const raw = schema["x-mcp-header"];
      const type = typeof schema.type === "string" ? schema.type : undefined;
      if (!reachable || path.length === 0 || typeof raw !== "string" || !RFC9110_TOKEN.test(raw) || !type || !PERMITTED_HEADER_TYPES.has(type)) return false;
      const lower = raw.toLowerCase();
      if (seenLower.has(lower)) return false;
      seenLower.add(lower);
      declarations.push({ path, headerName: raw });
    }
    if (schema.properties && typeof schema.properties === "object") {
      for (const [key, child] of Object.entries(schema.properties as Record<string, unknown>)) {
        if (!visit(child, [...path, key], reachable)) return false;
      }
    }
    for (const key of NON_REACHABLE_SCHEMA_KEYS) {
      const sub = schema[key];
      if (sub === undefined) continue;
      const branches = Array.isArray(sub) ? sub : sub && typeof sub === "object" && OBJECT_VALUED_SCHEMA_KEYS.has(key) ? Object.values(sub as Record<string, unknown>) : [sub];
      for (const branch of branches) if (!visit(branch, [], false)) return false;
    }
    return true;
  };
  if (!visit(inputSchema, [], true) || declarations.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const { path, headerName } of declarations) {
    let value: unknown = args;
    for (const key of path) value = value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
    if (value === undefined || value === null) continue;
    const text = typeof value === "string" ? value
      : typeof value === "boolean" ? (value ? "true" : "false")
      : typeof value === "number" && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)) ? String(value)
      : undefined;
    if (text !== undefined) out[`Mcp-Param-${headerName}`] = encodeMcpParamValue(text);
  }
  return Object.keys(out).length ? out : undefined;
}

type WireToolResult = CallToolResult | InputRequiredResult | CreateTaskResult | UploadRequiredResult;

function tools(link: Link, contract: Contract | null, expect: Expect): Pick<RuntimeClient, "callTool" | "startTask" | "tools"> {
  const { name } = link;
  const definitions = new Map((contract?.tools ?? []).map(definition => [definition.name, { definition, expectOutput: expect(definition.outputSchema, `structured output from ${name}.${definition.name}`) }]));
  const invoke = async (request: CallMetadata & { name: string; arguments?: Record<string, unknown> }, { elicit, ...options }: ToolCallOptions = {}, acceptTask = false): Promise<ToolResult<unknown> | CreateTaskResult> => {
    const tool = definitions.get(request.name);
    if (!tool && contract) throw new Error(`Unknown tool ${name}.${request.name}.`);
    const sent: CallToolRequestOptions = { ...patient(options), allowInputRequired: true, ...(tool && { toolDefinition: { ...tool.definition, outputSchema: undefined } as Tool }) };
    const label = `${name}.${request.name}`;
    const result = await link.session(options, async (client, connection) => {
      let liveSchema: unknown = tool?.definition.inputSchema;
      let { arguments: args, files, finish } = await prepare(request.arguments, {
        label, connection, options,
        schema: async ({ client }) => liveSchema ??= (await client.listTools(undefined, patient(options))).tools.find(({ name }) => name === request.name)?.inputSchema,
      });
      let next: typeof request = files.size ? { ...request, arguments: args } : request;
      let uploaded = false;
      let refreshed = false;
      let activeSent = sent;
      for (let round = 0; ;) {
        const rawPath = Boolean(connection && (files.size > 0 || acceptTask));
        let result: WireToolResult;
        try {
          if (rawPath) {
            const headers = connection!.client.getProtocolEra() === "modern" && !("document" in globalThis)
              ? mcpParamHeaders(liveSchema, next.arguments)
              : undefined;
            const callOptions = headers ? { ...activeSent, headers: { ...activeSent.headers, ...headers } } : activeSent;
            result = await connection!.client.request({ method: "tools/call", params: next }, unchecked<WireToolResult>(), callOptions);
          } else {
            result = await client.callTool(next, activeSent);
          }
        } catch (error) {
          if (
            connection
            && ProtocolError.isInstance(error)
            && error.code === HEADER_MISMATCH
            && !refreshed
            && !uploaded
            && (rawPath || activeSent.toolDefinition !== undefined)
          ) {
            refreshed = true;
            const listed = await connection.client.listTools(undefined, { ...patient(options), cacheMode: "refresh" });
            const refreshedTool = listed.tools.find(({ name }) => name === request.name);
            liveSchema = refreshedTool?.inputSchema;
            activeSent = {
              ...activeSent,
              ...(refreshedTool && { toolDefinition: { ...refreshedTool, outputSchema: undefined } }),
            };
            continue;
          }
          if (uploaded) throw new Error(`${label}: the outcome is unknown; the tool may have run (${error instanceof Error ? error.message : String(error)}).`, { cause: error });
          throw error;
        }
        if (connection && isUploadRequiredResult(result)) {
          if (uploaded) throw new Error(`${label}: the server asked for a second upload; the tool did not run.`);
          const requestState = await upload(result, files, connection, options.signal, label);
          uploaded = true;
          const { inputResponses, ...retry } = next;
          next = { ...retry, requestState };
          continue;
        }
        if (isCreateTaskResult(result) && acceptTask) return result;
        if (isCreateTaskResult(result) || isUploadRequiredResult(result)) {
          throw new SdkError(SdkErrorCode.UnsupportedResultType, `Unsupported result type '${result.resultType}' for tools/call`, { resultType: result.resultType, method: "tools/call" });
        }
        if (!elicit || !isInputRequiredResult(result) || round++ === 10) return connection ? downloads(result, connection) : result;
        const inputResponses: InputResponses = {};
        for (const [key, question] of Object.entries(result.inputRequests ?? {})) {
          if (question.method !== "elicitation/create") return result;
          inputResponses[key] = await elicit(question.params);
        }
        options.signal?.throwIfAborted();
        if (finish && !uploaded && result.requestState === undefined) finish = await finish();
        next = { ...next, inputResponses, requestState: result.requestState };
      }
    }, acceptTask ? { tasks: true } : undefined);
    if (isInputRequiredResult(result) || isCreateTaskResult(result)) return result;
    if (!result.isError) tool?.expectOutput(result.structuredContent);
    return { ...result, resultType: "complete" } as ToolResult<unknown>;
  };
  const callTool = ((request, options) => invoke(request, options)) as RuntimeClient["callTool"];
  const startTask = ((request, options) => invoke(request, options, true)) as RuntimeClient["startTask"];
  const tools: Record<string, RuntimeClient["tools"][string]> = Object.create(null);
  for (const [toolName, { definition }] of definitions) if (!reserved.has(toolName)) {
    const run = async (input: Record<string, unknown>, options?: ToolCallOptions) => {
      const result = await callTool({ name: toolName, arguments: input }, options);
      if (result.resultType === "input_required" || result.isError) throw new ToolCallError(name, toolName, result);
      return definition.outputSchema ? result.structuredContent : result;
    };
    tools[toolName] = Object.assign(run, { prepare: toolCall(name, toolName) });
  }
  return { startTask, callTool, tools: Object.freeze(tools) };
}

function resources(link: Link, contract: Contract | null, expect: Expect): SessionClient<RuntimeClient>["resources"] {
  const { name } = link;
  const resources: Record<string, SessionClient<RuntimeClient>["resources"][string]> = Object.create(null);
  for (const { name: uri, outputSchema } of contract?.resources ?? []) {
    const check = expect(outputSchema, `contents from ${name} ${uri}`);
    const parse = (result: ReadResourceResult): unknown => {
      const [content] = result.contents;
      if (!content || !("text" in content)) throw new Error(`Invalid contents from ${name} ${uri}: no text content`);
      const value = JSON.parse(content.text);
      check(value);
      return value;
    };
    const read = async (options?: CallOptions) => parse(await link.session(options, client => client.readResource({ uri }, patient(options))));
    if (link.hosted) { resources[uri] = Object.freeze({ read }); continue; }
    const watch = async (onChange: (value: unknown) => void | Promise<void>, { signal }: { signal?: AbortSignal } = {}) => {
      const resolved = link.endpoint();
      const { scopeSignal } = resolved;
      throwIfScopeEnded(scopeSignal, signal);
      const stopSignal = scopedSignal(signal, scopeSignal);
      for (let established = false; !stopSignal?.aborted; await sleep(1000, stopSignal)) {
        const current = link.connect(resolved);
        let failure: unknown;
        try {
          await untilAborted(current.ready, stopSignal);
          const { client } = current;
          if (!(await current.capabilities({ signal: stopSignal }))?.resources?.subscribe) throw new Error(`${name} does not advertise resource subscriptions.`);
          let reads = Promise.resolve();
          const refresh = () => (reads = reads.then(async () => onChange(parse(await client.readResource({ uri }, patient({ signal: stopSignal, cacheMode: "bypass" })))))
            .catch(error => { failure ??= error; return current.close(); }));
          client.setNotificationHandler("notifications/resources/updated", ({ params }) => { if (params.uri === uri) void refresh(); });
          const subscription = await client.listen({ resourceSubscriptions: [uri] }, { signal: stopSignal });
          if (!subscription.honoredFilter.resourceSubscriptions?.includes(uri)) throw new Error(`${name} did not accept a subscription to ${uri}.`);
          await refresh();
          if (failure) throw failure;
          established = true;
          await subscription.closed;
        } catch (error) {
          failure ??= error;
        } finally {
          await current.close();
        }
        if (signal?.aborted) return;
        throwIfScopeEnded(scopeSignal, signal);
        if (failure && !established) throw failure;
      }
    };
    resources[uri] = Object.freeze({ read, watch });
  }
  return Object.freeze(resources);
}

const toolCall = (app: string, name: string) => (input: Record<string, unknown>): ToolCall => ({ app, name, arguments: input });

function ownClient(app: string): OwnClient<Arguments> {
  return Object.freeze({ tools: new Proxy(Object.freeze({}), { get: (_, name) => typeof name === "string" && !reserved.has(name) ? { prepare: toolCall(app, name) } : undefined }) });
}
