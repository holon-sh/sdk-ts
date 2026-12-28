/**
 * The clients that an app calls other apps with. The CLI generates them: `holon types check` writes a `#holon-sh` module
 * whose `apps` is a {@link HolonApps}, with one typed {@link AppClient} for each app that `server.json` requires.
 *
 * ```ts
 * import { apps } from "#holon-sh";
 *
 * const { cents } = await apps.shop.price_of({ item: "tea" });
 * ```
 *
 * Import from here what such code needs beside `apps`, such as {@link ToolCallError}, and {@link bindApps} for a client
 * of a server at an address of your own.
 *
 * @module holon-sh/runtime
 */
import { isInputRequiredResult, ProtocolError, type CacheableRequestOptions, type CallToolRequest, type CallToolRequestOptions, type CallToolResult, type InputRequiredResult, type InputResponses, type ReadResourceRequest, type ReadResourceResult, type Tool as ListedTool, type ToolAnnotations } from "@modelcontextprotocol/client";
import { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import { checkCall } from "#platform";
import { eventSource } from "./ext/events.client.js";
import { inlined, written } from "./ext/files.client.js";
import { downloads } from "./ext/files.shared.js";
import { taskHandle } from "./ext/tasks.client.js";
import type { Effect } from "./holder.js";
import { endpointLink, environment, expect, hostedLink, patient, type EndpointLink, type IdentityOverride, type Link } from "./link.js";
import { CHANGES, TAKEN, textOf, ToolCallError, type AppClient, type AuthProvider, type CallMetadata, type CallOptions, type CreateTaskResult, type DetailedTask, type EventSource, type HolonApps, type OwnApp, type Protocol, type Returns, type SessionClient, type Startable, type Task, type Tool, type ToolCall, type ToolCallOptions, type ToolResult, type Untyped, type Watchable } from "./protocol.js";
import { watching } from "./watch.js";

export { ToolCallError } from "./protocol.js";
export type { AppClient, AsData, AuthProvider, CallOptions, CallMetadata, CompleteResult, CreateTaskResult, DetailedTask, ElicitHandler, Event, EventSource, EventSubscribeOptions, HolonApps, OwnApp, Preparable, Protocol, Returned, Returns, Server, SessionClient, Startable, Task, TaskState, Tool, ToolCall, ToolCallOptions, ToolResult, Tools, Untyped, Watchable } from "./protocol.js";

/**
 * Where an MCP server is, and how to reach it.
 *
 * @category Connecting
 */
export interface EndpointBinding {
  /** Streamable HTTP MCP endpoint. */
  endpoint: URL | string;
  /** Authentication provider; use application-owned credentials. */
  authProvider?: AuthProvider;
  /** Custom fetch implementation, for example for an in-process transport. */
  fetch?: typeof fetch;
}
type Binding = EndpointBinding | { session: ToolSession };
/**
 * The app or program that calls, as MCP servers see it.
 *
 * @category Connecting
 */
export interface Identity { name: string; version: string }
/**
 * A server's lists, as its generated modules export them. A resource is listed by its URI with the schema of its contents,
 * and an event by its name with the schema of its data.
 *
 * @category Types of generated clients
 */
export interface Contract {
  readonly tools: ReadonlyArray<Listed & { readonly inputSchema: object }>;
  /** The tools' MCP annotations, by tool name. */
  readonly annotations?: Readonly<Record<string, ToolAnnotations>>;
  /** What the server's functions return, by tool name, for those that return no object. */
  readonly returns?: Readonly<Record<string, Returns>>;
  /** The server's functions that start a task. */
  readonly tasks?: Readonly<Record<string, true>>;
  /** The server's functions that only read. */
  readonly reads?: Readonly<Record<string, true>>;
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
  tasks: C["tasks"];
  reads: C["reads"];
} : Untyped;
/** The client a binding gives: a full client for an endpoint, a SessionClient for a session. */
type Bound<B extends Binding, C extends Contract | null> = B extends EndpointBinding ? AppClient<Named<C>> : SessionClient<Named<C>>;
/**
 * What a session that something else owns has to offer. A tool call may also resolve to a question that the server asks.
 *
 * @category Connecting
 */
export interface ToolSession {
  callTool(request: CallToolRequest["params"], options?: CallToolRequestOptions): Promise<CallToolResult | InputRequiredResult>;
  readResource(request: ReadResourceRequest["params"], options?: CacheableRequestOptions): Promise<ReadResourceResult>;
}

/**
 * Makes the `apps` that a generated `#holon-sh` module exports. Each app's address comes from the environment, as
 * `<NAME>_MCP_URL` with an optional bearer token in `<NAME>_MCP_TOKEN`, where `NAME` is its name in capitals with `_` for
 * `-`. Holon sets them.
 *
 * @category Connecting
 */
export function createApps<const R extends Contracts, O extends string = never>(identity: Identity, requires: R, own?: O): HolonApps<{ readonly [A in keyof R]: AppClient<Named<R[A]>> } & { readonly [A in O]: OwnApp<Untyped> }> {
  const clients = (override?: IdentityOverride) => {
    const apps: Record<string, object> = Object.create(null);
    for (const [name, contract] of Object.entries(requires)) apps[name] = client(endpointLink(identity, name, events => environment(name, override, events)), contract);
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

/**
 * Makes clients of servers at addresses of your own, in place of the environment's.
 *
 * ```ts
 * const { huggingface } = bindApps(
 *   { name: "com.example/foo", version: "0.1.0" },
 *   { huggingface: null }, // no generated contract, so call its tools by name
 *   { huggingface: { endpoint: "https://huggingface.co/mcp" } },
 * );
 * await huggingface.tools.call({ name: "hub_repo_details", arguments: { repo_ids: ["google-bert/bert-base-uncased"] } });
 * ```
 *
 * @category Connecting
 */
export function bindApps<const R extends Contracts, B extends Record<string, Binding>>(identity: Identity, requires: R, bindings: B & { [A in Exclude<keyof B, keyof R>]: never }): { readonly [A in keyof B]: Bound<B[A], A extends keyof R ? R[A] : null> } {
  const apps: Record<string, object> = Object.create(null);
  for (const [name, binding] of Object.entries<Binding>(bindings)) {
    const link = "session" in binding ? hostedLink(name, binding.session) : endpointLink(identity, name, () => binding);
    apps[name] = client(link, requires[name] ?? null);
  }
  return Object.freeze(apps) as ReturnType<typeof bindApps<R, B>>;
}

function client(link: Link, contract: Contract | null): SessionClient<Untyped> {
  const { functions, call, tasks } = tools(link, contract);
  const prepare = prepareNamed(link.name);
  const boundResources = resources(link, contract);
  const boundEvents: Record<string, EventSource<Record<string, unknown>, unknown>> = Object.create(null);
  if (!link.hosted) {
    for (const { name, outputSchema } of contract?.events ?? []) {
      if (Object.hasOwn(TAKEN, name)) continue;
      const source = eventSource(link, name, outputSchema);
      if (name in functions) Object.assign(functions[name]!, source);
      else boundEvents[name] = source;
    }
  }
  return Object.freeze(Object.assign(Object.create(null), functions, boundEvents, link.hosted
    ? { tools: Object.freeze({ call, prepare }), resources: boundResources } satisfies SessionClient<Untyped>
    : {
      tools: Object.freeze({
        list: async (options?: CallOptions) => (await link.connected(options, ({ client }, opts) => client.listTools(undefined, patient(opts)))).tools,
        call,
        prepare,
      }),
      tasks: tasks!,
      resources: boundResources,
    } satisfies Protocol<Untyped>));
}

function withTasks<T>(link: EndpointLink, options: CallOptions | undefined, run: (tasks: TasksClientExtension, options: CallOptions) => Promise<T>): Promise<T> {
  const tasks = new TasksClientExtension();
  return link.connected(options, (_connection, opts) => run(tasks, patient(opts)), tasks);
}

// https://modelcontextprotocol.io/specification/2026-07-28/schema#toolannotations
function effectOf({ readOnlyHint, destructiveHint }: ToolAnnotations = {}): Effect {
  return readOnlyHint ? "read" : destructiveHint === false ? "write" : "destructive";
}

const HOLON_TASK_ID = /^([^:]+):(\d{1,15}):(.+)$/s;

const HEADER_MISMATCH = -32020;
type WireToolResult = CallToolResult | InputRequiredResult | CreateTaskResult;
const isCreateTaskResult = (value: WireToolResult): value is CreateTaskResult => "resultType" in value && value.resultType === "task";

function tools(link: Link, contract: Contract | null) {
  const { name } = link;
  const definitions = new Map((contract?.tools ?? []).map(definition => [definition.name, { definition, expectOutput: expect(definition.outputSchema, `structured output from ${name}.${definition.name}`) }]));
  const invoke = async (request: CallMetadata & { name: string; arguments?: Record<string, unknown> }, { elicit, ...given }: ToolCallOptions = {}, acceptTask = false): Promise<ToolResult<unknown> | CreateTaskResult> => {
    const label = `${name}.${request.name}`;
    const tool = definitions.get(request.name);
    if (!tool && contract) throw new Error(`Unknown tool ${label}.`);
    const hints = contract?.annotations?.[request.name];
    // A tool whose annotations say nothing of its effect is called without a check.
    if ((hints?.readOnlyHint ?? hints?.destructiveHint) !== undefined) checkCall(label, effectOf(hints));
    const starting = acceptTask ? new TasksClientExtension() : undefined;
    const result = await link.session(given, async (client, options, connection) => {
      let inputSchema: unknown = tool?.definition.inputSchema;
      let next = request;
      let ready = false;
      let refreshed = false;
      for (let round = 0; ;) {
        let result: WireToolResult;
        try {
          if (!ready) {
            const files = await inlined(request.arguments, { label, connection, options });
            next = { ...next, arguments: files.args };
            ready = files.ready;
          }
          const sent: CallToolRequestOptions = { ...patient(options), allowInputRequired: true, ...(inputSchema !== undefined && { toolDefinition: { name: request.name, inputSchema } as ListedTool }) };
          const outcome = starting ? await starting.callTool(next, sent) : undefined;
          result = outcome ? (outcome.kind === "task" ? outcome.task : outcome.result) : await client.callTool(next, sent);
        } catch (error) {
          if (connection && (inputSchema !== undefined || acceptTask) && !refreshed && ProtocolError.isInstance(error) && error.code === HEADER_MISMATCH) {
            refreshed = true;
            const { tools } = await connection.client.listTools(undefined, { ...patient(options), cacheMode: "refresh" });
            inputSchema = tools.find(({ name }) => name === request.name)?.inputSchema ?? inputSchema;
            continue;
          }
          throw error;
        }
        if (!isInputRequiredResult(result) || !elicit || round++ === 10) return result;
        const inputResponses: InputResponses = {};
        for (const [key, question] of Object.entries(result.inputRequests ?? {})) {
          const answer = question.method === "elicitation/create" ? await elicit(question.params) : undefined;
          if (!answer) return result;
          inputResponses[key] = answer;
        }
        options.signal?.throwIfAborted();
        next = { ...next, inputResponses, requestState: result.requestState };
      }
    }, starting);
    if (isInputRequiredResult(result) || isCreateTaskResult(result)) return result;
    if (!result.isError) tool?.expectOutput(result.structuredContent);
    return { ...result, resultType: "complete" } as ToolResult<unknown>;
  };
  const call = ((request, options) => invoke(request, options)) as Protocol<Untyped>["tools"]["call"];
  const checkTask = (method: "update" | "cancel", taskId: string, toolName?: string) => {
    const match = HOLON_TASK_ID.exec(taskId);
    const encoded = match && (match[2]!.length >= 13 || Boolean(contract?.annotations && Object.hasOwn(contract.annotations, match[1]!))) ? match[1] : undefined;
    const targets = [encoded, toolName].filter(each => each !== undefined);
    if (!targets.length) checkCall(`${name}.tasks/${method}`, "destructive");
    for (const target of targets) checkCall(`${name}.${target}`, effectOf(contract?.annotations?.[target]));
  };
  const cancelTask = (link: EndpointLink, taskId: string, options?: CallOptions, toolName?: string) => {
    checkTask("cancel", taskId, toolName);
    return withTasks(link, options, (ext, opts) => ext.cancel(taskId, opts));
  };
  const tasks: Protocol<Untyped>["tasks"] | undefined = link.hosted ? undefined : Object.freeze<Protocol<Untyped>["tasks"]>({
    start: ((request, options) => invoke(request, options, true)) as Protocol<Untyped>["tasks"]["start"],
    get: (taskId, options) => withTasks(link, options, (ext, opts) => ext.get(taskId, opts) as Promise<DetailedTask>),
    update: (taskId, inputResponses, options) => {
      checkTask("update", taskId);
      return withTasks(link, options, (ext, opts) => ext.update(taskId, inputResponses, opts));
    },
    cancel: (taskId, options) => cancelTask(link, taskId, options),
  });
  const watch = link.hosted ? undefined : watching(link, CHANGES);
  const functions: Record<string, Tool<Record<string, unknown>, unknown> & Partial<Startable<Record<string, unknown>, unknown> & Watchable<Record<string, unknown>, unknown>>> = Object.create(null);
  for (const [toolName, { definition, expectOutput }] of definitions) if (!Object.hasOwn(TAKEN, toolName)) {
    const returned = (result: ToolResult<unknown>): unknown => {
      if (result.resultType === "input_required" || result.isError) throw new ToolCallError(name, toolName, result);
      switch (contract?.returns?.[toolName]) {
        case "text": return result.content.length ? textOf(result.content) : undefined;
        case "void": return undefined;
        case "value": return (result.structuredContent as { result: unknown }).result;
        case "file": {
          const [file] = downloads(result);
          if (!file) throw new Error(`Invalid file output from ${name}.${toolName}: missing embedded resource`);
          return file;
        }
        default: return definition.outputSchema ? result.structuredContent : result;
      }
    };
    const task = !link.hosted && tasks && contract?.tasks?.[toolName] && ((id: string) => taskHandle(
      link,
      { get: tasks.get, cancel: (taskId, options) => cancelTask(link, taskId, options, toolName) },
      toolName,
      id,
      result => {
        if (!result.isError) expectOutput(result.structuredContent);
        return returned(result);
      },
    ));
    const start = (input: Record<string, unknown> = {}, options?: ToolCallOptions) => invoke({ name: toolName, arguments: input }, options, Boolean(task));
    const run = async (input?: Record<string, unknown>, options?: ToolCallOptions) => {
      const result = await start(input, options);
      return result.resultType === "task" ? task && task(result.taskId).result(options) : returned(result);
    };
    functions[toolName] = Object.assign(run, {
      prepare: toolCall(name, toolName),
      ...(task && {
        task,
        start: async (input?: Record<string, unknown>, options?: ToolCallOptions) => {
          const started = await start(input, options);
          if (started.resultType === "task") return task(started.taskId);
          const value = returned(started);
          return Object.freeze<Task<unknown>>({
            get id(): never { throw new Error(`${name}.${toolName} answered at once, so there is no task to come back to`); },
            status: async () => ({ status: "completed", value }),
            result: async () => value,
            cancel: async () => {},
          });
        },
      }),
      ...(watch && contract?.reads?.[toolName] && {
        watch: (input?: Record<string, unknown>, options?: { signal?: AbortSignal }) => watch(options => run(input, options), options),
      }),
    });
  }
  return { functions, call, tasks };
}

function resources(link: Link, contract: Contract | null): SessionClient<Named<Contract>>["resources"] {
  const { name } = link;
  const bound: Record<string, SessionClient<Named<Contract>>["resources"][string]> = Object.create(null);
  for (const { name: uri, outputSchema } of contract?.resources ?? []) {
    const check = expect(outputSchema, `contents from ${name} ${uri}`);
    const read = async (options?: CacheableRequestOptions) => {
      const { contents: [content] } = await link.session(options, (client, opts) => client.readResource({ uri }, patient(opts)));
      if (!content || !("text" in content)) throw new Error(`Invalid contents from ${name} ${uri}: no text content`);
      const value: unknown = JSON.parse(content.text);
      check(value);
      return value;
    };
    const watch = link.hosted ? undefined : watching(link, uri);
    bound[uri] = Object.freeze({ read, ...(watch && { watch: (options?: { signal?: AbortSignal }) => watch(opts => read({ ...opts, cacheMode: "bypass" }), options) }) });
  }
  return Object.freeze(bound);
}

const toolCall = (app: string, name: string) => (input: Record<string, unknown> = {}): ToolCall => {
  if (written(input).files.size) throw new TypeError(`${app}.${name}: a prepared call is data and cannot carry a file; call the tool directly.`);
  return { app, name, arguments: input };
};
const prepareNamed = (app: string): Protocol<Untyped>["tools"]["prepare"] => request => toolCall(app, request.name)(request.arguments);

function ownApp(app: string): OwnApp<Untyped> {
  const namespaces = Object.freeze({ __proto__: null, tools: Object.freeze({ prepare: prepareNamed(app) }) });
  return new Proxy(namespaces, { get: (own, name) => typeof name === "symbol" || Object.hasOwn(TAKEN, name) ? Reflect.get(own, name) : { prepare: toolCall(app, name) } });
}
