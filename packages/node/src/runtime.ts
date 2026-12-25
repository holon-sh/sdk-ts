import { isInputRequiredResult, ProtocolError, SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
import type { CacheableRequestOptions, CallToolRequest, CallToolRequestOptions, CallToolResult, InputRequiredResult, InputResponses, ReadResourceRequest, ReadResourceResult, Tool as ListedTool, ToolAnnotations } from "@modelcontextprotocol/client";
import { checkCall, type IdentityOverride } from "#platform";
import { events } from "./ext/events.client.js";
import { downloads, isUploadRequiredResult, prepare, upload, type UploadRequiredResult } from "./ext/files.client.js";
import { endpointLink, environment, hostedLink, patient, schemas, scopedSignal, sleep, throwIfScopeEnded, unchecked, untilAborted, type EndpointLink, type Expect, type Link } from "./link.js";
import { TAKEN, ToolCallError } from "./protocol.js";
import type { AppClient, AuthProvider, CallMetadata, CallOptions, CreateTaskResult, HolonApps, OwnApp, Protocol, Returns, SessionClient, Task, Tool, ToolCall, ToolCallOptions, ToolResult, Untyped } from "./protocol.js";

export { ToolCallError } from "./protocol.js";
export type { AppClient, AuthProvider, CallOptions, CallMetadata, CompleteResult, CreateTaskResult, ElicitHandler, EventOccurrence, EventType, HolonApps, OwnApp, Preparable, Protocol, Returned, Returns, Server, SessionClient, SubscribeOptions, Subscription, Task, Tool, ToolCall, ToolCallOptions, ToolResult, Untyped } from "./protocol.js";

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
  /** The tools' MCP annotations, by tool name. */
  readonly annotations?: Readonly<Record<string, ToolAnnotations>>;
  /** What the server's functions return, by tool name, for those that return no object. */
  readonly returns?: Readonly<Record<string, Returns>>;
  readonly resources?: ReadonlyArray<Listed>;
  readonly events?: ReadonlyArray<Listed>;
}
type Listed = { readonly name: string; readonly outputSchema?: object };
type Contracts = Readonly<Record<string, Contract | null>>;
type Names<L> = L extends ReadonlyArray<{ readonly name: infer N extends string }> ? N : never;
type Named<C extends Contract | null> = C extends Contract ? {
  inputs: Record<Names<C["tools"]>, Record<string, unknown>>;
  outputs: Record<Names<C["tools"]>, unknown>;
  returns: {};
  resources: Record<Names<C["resources"]>, unknown>;
  subscriptions: Record<Names<C["events"]>, Record<string, unknown>>;
  occurrences: Record<Names<C["events"]>, unknown>;
} : Untyped;
/** The client a binding gives: a full client for an endpoint, a SessionClient for a session. */
type Bound<B extends Binding, C extends Contract | null> = B extends EndpointBinding ? AppClient<Named<C>> : SessionClient<Named<C>>;
/** The subset of an MCP client a session must provide. A tool call may also resolve to the server's input_required question. */
export interface ToolSession {
  callTool(request: CallToolRequest["params"], options?: CallToolRequestOptions): Promise<CallToolResult | InputRequiredResult>;
  readResource(request: ReadResourceRequest["params"], options?: CacheableRequestOptions): Promise<ReadResourceResult>;
}
/** How `bindApps` makes its clients. */
export interface CreateOptions {
  /** JSON Schema validator factory. A check may set errors, which a failure reports. */
  validator?: (schema: object) => { (value: unknown): boolean; errors?: unknown };
  /** Ends the connections these clients keep. */
  signal?: AbortSignal;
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

/** Clients of the apps an app requires, bound from the environment and acting for the caller of the request holon-sh/serve is answering, or for whom `actAs` and `asApp` say. A client has a function for each tool of its app's contract, typed by name when the contract is written out. Under the app's own name are its functions, as calls to hand to another app. */
export function createApps<const R extends Contracts, O extends string = never>(identity: Identity, requires: R, own?: O): HolonApps<{ readonly [A in keyof R]: AppClient<Named<R[A]>> } & { readonly [A in O]: OwnApp<Untyped> }> {
  const clients = (override?: IdentityOverride) => {
    const apps: Record<string, object> = Object.create(null);
    for (const [name, contract] of Object.entries(requires)) apps[name] = client(endpointLink(identity, name, () => environment(name, override)), contract);
    if (own !== undefined) apps[own] = ownApp(own);
    return apps;
  };
  return Object.freeze(Object.assign(clients(), {
    actAs: (subject: string, options?: { actor?: string }) => {
      const trimmed = typeof subject === "string" ? subject.trim() : "";
      if (!trimmed) throw new TypeError("actAs requires a non-empty subject");
      const rawActor = options?.actor?.trim();
      return Object.freeze(clients({ kind: "user", subject: trimmed, actor: rawActor && rawActor !== own ? rawActor : undefined }));
    },
    asApp: () => Object.freeze(clients({ kind: "app" })),
  })) as ReturnType<typeof createApps<R, O>>;
}

/** Clients of the apps bound explicitly: a full client for an endpoint, which keeps one session open unless scoped is true, and a SessionClient for a session. Abort `options.signal` on shutdown to end the sessions kept open. */
export function bindApps<const R extends Contracts, B extends Record<string, Binding>>(identity: Identity, requires: R, bindings: B & { [A in Exclude<keyof B, keyof R>]: never }, options?: CreateOptions): { readonly [A in keyof B]: Bound<B[A], A extends keyof R ? R[A] : null> } {
  const apps: Record<string, object> = Object.create(null);
  for (const [name, binding] of Object.entries<Binding>(bindings)) {
    const link = "session" in binding ? hostedLink(name, binding.session) : endpointLink(identity, name, () => binding, options?.signal);
    apps[name] = client(link, requires[name] ?? null, options);
  }
  return Object.freeze(apps) as ReturnType<typeof bindApps<R, B>>;
}

function client(link: EndpointLink, contract: Contract | null): AppClient<Untyped>;
function client(link: Link, contract: Contract | null, options?: CreateOptions): SessionClient<Untyped>;
function client(link: Link, contract: Contract | null, { validator = defaultValidator }: CreateOptions = {}): SessionClient<Untyped> {
  const expect: Expect = (schema, label) => {
    let check: Check | undefined;
    return value => {
      if (!schema) return;
      check ??= validator(schema);
      if (!check(value)) throw new Error(`Invalid ${label}: ${JSON.stringify(check.errors)}`);
    };
  };
  const { functions, call, start } = tools(link, contract, expect);
  const prepare = prepareNamed(link.name);
  return Object.freeze(Object.assign(Object.create(null), functions, link.hosted
    ? { tools: Object.freeze({ call, prepare }), resources: resources(link, contract, expect) } satisfies SessionClient<Untyped>
    : {
      tools: Object.freeze({
        list: async (options?: CallOptions) => (await link.connected(options, ({ client }) => client.listTools(undefined, patient(options)))).tools,
        call,
        prepare,
      }),
      tasks: Object.freeze({
        start,
        get: (taskId: string, options?: CallOptions) => link.connected(options, async connection => {
          const task = await connection.tasks().get(taskId, patient(options)) as Task;
          return task.status === "completed" ? { ...task, result: await downloads(task.result, connection) } : task;
        }, { tasks: true }),
        update: async (taskId: string, inputResponses: InputResponses, options?: CallOptions) => {
          await link.connected(options, ({ client }) => client.request({ method: "tasks/update", params: { taskId, inputResponses } }, unchecked(), patient(options)), { tasks: true });
        },
        cancel: async (taskId: string, options?: CallOptions) => {
          await link.connected(options, ({ client }) => client.request({ method: "tasks/cancel", params: { taskId } }, unchecked(), patient(options)), { tasks: true });
        },
      }),
      resources: resources(link, contract, expect),
      events: events(link, contract, expect),
    } satisfies Protocol<Untyped>));
}

const isCreateTaskResult = (value: unknown): value is CreateTaskResult =>
  typeof value === "object" && value !== null && "resultType" in value && value.resultType === "task";

const HEADER_MISMATCH = -32020;

type WireToolResult = CallToolResult | InputRequiredResult | CreateTaskResult | UploadRequiredResult;

function tools(link: Link, contract: Contract | null, expect: Expect): { functions: Record<string, Tool<Record<string, unknown>, unknown>>; call: Protocol<Untyped>["tools"]["call"]; start: Protocol<Untyped>["tasks"]["start"] } {
  const { name } = link;
  const definitions = new Map((contract?.tools ?? []).map(definition => [definition.name, { definition, expectOutput: expect(definition.outputSchema, `structured output from ${name}.${definition.name}`) }]));
  const invoke = async (request: CallMetadata & { name: string; arguments?: Record<string, unknown> }, { elicit, ...options }: ToolCallOptions = {}, acceptTask = false): Promise<ToolResult<unknown> | CreateTaskResult> => {
    const tool = definitions.get(request.name);
    if (!tool && contract) throw new Error(`Unknown tool ${name}.${request.name}.`);
    const label = `${name}.${request.name}`;
    const result = await link.session(options, async (client, connection) => {
      let inputSchema: unknown = tool?.definition.inputSchema;
      let { arguments: args, files, finish } = await prepare(request.arguments, {
        label, connection, options,
        schema: async ({ client }) => inputSchema ??= (await client.listTools(undefined, patient(options))).tools.find(({ name }) => name === request.name)?.inputSchema,
      });
      let next: typeof request = files.size ? { ...request, arguments: args } : request;
      let uploaded = false;
      let refreshed = false;
      const send = async (): Promise<WireToolResult> => {
        const sent: CallToolRequestOptions = { ...patient(options), allowInputRequired: true, ...(inputSchema !== undefined && { toolDefinition: { name: request.name, inputSchema } as ListedTool }) };
        if (!connection || !files.size && !acceptTask) return client.callTool(next, sent);
        const outcome = await connection.tasks().callTool(next, sent);
        return outcome.kind === "task" ? outcome.task : outcome.result;
      };
      for (let round = 0; ;) {
        let result: WireToolResult;
        try {
          result = await send();
        } catch (error) {
          if (connection && (inputSchema !== undefined || acceptTask) && !refreshed && !uploaded && ProtocolError.isInstance(error) && error.code === HEADER_MISMATCH) {
            refreshed = true;
            const { tools } = await connection.client.listTools(undefined, { ...patient(options), cacheMode: "refresh" });
            inputSchema = tools.find(({ name }) => name === request.name)?.inputSchema ?? inputSchema;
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
          const answer = question.method === "elicitation/create" ? await elicit(question.params) : undefined;
          if (!answer) return result;
          inputResponses[key] = answer;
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
  const checked = (...call: Parameters<typeof invoke>) => {
    const [{ name: tool }] = call;
    const { readOnlyHint, destructiveHint } = contract?.annotations?.[tool] ?? {};
    // https://modelcontextprotocol.io/specification/2026-07-28/schema#toolannotations
    if (!readOnlyHint && (readOnlyHint ?? destructiveHint) !== undefined) checkCall(`${name}.${tool}`, destructiveHint === false ? "write" : "destructive");
    return invoke(...call);
  };
  const call = ((request, options) => checked(request, options)) as Protocol<Untyped>["tools"]["call"];
  const start = ((request, options) => checked(request, options, true)) as Protocol<Untyped>["tasks"]["start"];
  const functions: Record<string, Tool<Record<string, unknown>, unknown>> = Object.create(null);
  for (const [toolName, { definition }] of definitions) if (!Object.hasOwn(TAKEN, toolName)) {
    const run = (input: Record<string, unknown> = {}, options?: ToolCallOptions) => call({ name: toolName, arguments: input }, options).then(result => {
      if (result.resultType === "input_required" || result.isError) throw new ToolCallError(name, toolName, result);
      switch (contract?.returns?.[toolName]) {
        case "text": return result.content.length ? result.content.flatMap(part => part.type === "text" ? part.text : []).join("\n") : undefined;
        case "void": return undefined;
        case "value": return (result.structuredContent as { result: unknown }).result;
        default: return definition.outputSchema ? result.structuredContent : result;
      }
    });
    functions[toolName] = Object.assign(run, { prepare: toolCall(name, toolName) });
  }
  return { functions, call, start };
}

function resources(link: Link, contract: Contract | null, expect: Expect): SessionClient<Named<Contract>>["resources"] {
  const { name } = link;
  const resources: Record<string, SessionClient<Named<Contract>>["resources"][string]> = Object.create(null);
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

const toolCall = (app: string, name: string) => (input: Record<string, unknown> = {}): ToolCall => ({ app, name, arguments: input });
const prepareNamed = (app: string): Protocol<Untyped>["tools"]["prepare"] => request => toolCall(app, request.name)(request.arguments);

function ownApp(app: string): OwnApp<Untyped> {
  const namespaces = Object.freeze({ tools: Object.freeze({ prepare: prepareNamed(app) }) });
  return new Proxy(namespaces, { get: (_, name) => name === "tools" ? namespaces.tools : typeof name === "string" && !Object.hasOwn(TAKEN, name) ? { prepare: toolCall(app, name) } : undefined });
}
