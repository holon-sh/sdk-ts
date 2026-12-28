import type { AuthProvider as BearerAuthProvider, CallToolRequest, CallToolResult, ElicitRequestParams, ElicitResult, InputRequests, InputRequiredResult, InputResponses, JSONRPCErrorResponse, OAuthClientProvider, RequestOptions, Tool as ListedTool } from "@modelcontextprotocol/client";
import type { FileInput } from "./ext/files.shared.js";

export type Constraint<K extends string, V extends string | number = "true"> = {
  readonly "~holon.constraints"?: { readonly [P in K]?: { readonly [L in `${V}`]?: true } };
};

/** The resource whose updates say that something in an app changed. It holds nothing to read. */
export const CHANGES = "holon://changes";

/** Bearer-token or OAuth provider accepted by the MCP transport. */
export type AuthProvider = BearerAuthProvider | OAuthClientProvider;
/** Answers a server's question so the call that asked can complete. `params.mode` tells a form from a URL to open. Returning nothing leaves the question unanswered. */
export type ElicitHandler = (params: ElicitRequestParams) => ElicitResult | undefined | Promise<ElicitResult | undefined>;

/** MCP request options, including AbortSignal and timeout in milliseconds. A request without a timeout waits for its answer; progress from the server restarts a timeout. Input-required responses are enabled by the runtime. */
export type CallOptions = Omit<RequestOptions, "allowInputRequired">;
/** Call options for a tool. `elicit` answers its questions in place, so the call returns the completed result. */
export type ToolCallOptions = CallOptions & { elicit?: ElicitHandler };
/** MCP request metadata and input continuation fields. Pass inputResponses and requestState when continuing an input-required result. */
export type CallMetadata = Omit<CallToolRequest["params"], "name" | "arguments"> & { inputResponses?: InputResponses; requestState?: string };
type Completed = { [K in keyof CallToolResult as string extends K ? never : number extends K ? never : Exclude<K, "structuredContent" | "isError">]: CallToolResult[K] } & { resultType: "complete" };
/** Successful tool result with contract-typed structured content. */
export type CompleteResult<Output> = Completed & { isError?: false; structuredContent: Output };
/** Full tool result: successful typed output, an application error, or an input-required continuation. */
export type ToolResult<Output> = CompleteResult<Output> | (Completed & { isError: true; structuredContent?: unknown }) | InputRequiredResult;

/** What a function declared with `app.fn` or `app.task` returns when that is not an object: text, nothing, a file, or another JSON value. */
export type Returns = "text" | "void" | "value" | "file";
/** What typed calls return, by tool name: the outputs O, with what the functions F names return in place of what they send. */
export type Returned<O, F> = {
  [K in keyof O | keyof F]:
    K extends keyof F
      ? F[K] extends "text" ? string
      : F[K] extends "void" ? void
      : F[K] extends "file" ? File
      : O extends { [P in K]: { result: infer V } } ? V : never
    : K extends keyof O ? O[K] : never;
};

/** https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md#tasks-1 */
interface TaskFields { taskId: string; statusMessage?: string; createdAt: string; lastUpdatedAt: string; ttlMs: number | null; pollIntervalMs?: number }
export type DetailedTask = TaskFields & (
  | { status: "working" | "cancelled" }
  | { status: "input_required"; inputRequests: InputRequests }
  | { status: "completed"; result: CallToolResult }
  | { status: "failed"; error: JSONRPCErrorResponse["error"] }
);
/** https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md#task-creation */
export type CreateTaskResult = TaskFields & { resultType: "task"; status: DetailedTask["status"] };

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
export const textOf = (content: CallToolResult["content"]): string => content.flatMap(part => part.type === "text" ? part.text : []).join("\n");

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

/** Error thrown by a tool's function for error or input_required results, and by a task's `result()` when failed or cancelled. A function that lets it pass refuses its own caller with the same message. */
export class ToolCallError extends Error {
  override name: string = "ToolCallError";
  readonly result: Extract<ToolResult<unknown>, { isError: true } | { resultType: "input_required" }>;
  /** The failure's text content, its text blocks joined by newlines. Undefined for questions left unanswered. */
  readonly text?: string;
  /** The failure's structured content, or else its text parsed as JSON when that text is JSON. Its shape is the server's own. */
  readonly data?: unknown;
  constructor(app: string, tool: string, result: ToolCallError["result"]) {
    const asking = result.resultType === "input_required";
    const text = (asking ? undefined : textOf(result.content)) || undefined;
    const asked = asking && Object.values(result.inputRequests ?? {}).flatMap(question => question.method === "elicitation/create"
      ? [question.params.message, question.params.mode === "url" ? question.params.url : undefined]
      : []).filter(Boolean).join(" ");
    super(text?.trim() ? text : `${app}.${tool}: ${asking ? "additional input required" : "tool failed"}${asked ? `: ${asked}` : ""}`);
    this.result = result;
    this.text = text;
    this.data = result.structuredContent ?? (text !== undefined ? parseJson(text) : undefined);
  }
}

/** Caller-visible application error. Other exceptions are logged and redacted, except the `ToolCallError` of an app that the function called. */
export class ToolError extends Error {
  override name: string = "ToolError";
  readonly data?: Record<string, unknown>;
  constructor(message: string, { data, cause }: { data?: Record<string, unknown>; cause?: unknown } = {}) {
    super(message, { cause });
    this.data = data;
  }
}

/** Where a task is, as the app reports it and as `task.status()` returns it. */
export type TaskState<T> =
  | { status: "working"; message?: string }
  | { status: "completed"; value: T }
  | { status: "failed"; message: string }
  | { status: "cancelled" };

/** A task that a function started: its id, and what to ask about it. The work goes on whoever holds this. */
export interface Task<Out> {
  /** The task's id, to keep and give to the function's `task` later. */
  readonly id: string;
  /** Asks once, without waiting. Resolves to `TaskState<Out>` including `"failed"` and `"cancelled"`. */
  readonly status: (options?: CallOptions) => Promise<TaskState<Out>>;
  /** Waits for the task to end and resolves to its result. Throws `ToolCallError` when failed or cancelled, and MCP's `ProtocolError` when unknown. */
  readonly result: (options?: CallOptions) => Promise<Out>;
  /** Asks the app to stop the work, which it may do later or not at all. */
  readonly cancel: (options?: CallOptions) => Promise<void>;
}

/** One event occurrence yielded by `event.subscribe(...)`. Save `cursor` after processing `data`. */
export interface Event<Data = unknown> {
  readonly id: string;
  readonly cursor: string;
  readonly data: Data;
}

/** Options for subscribing to an event source. */
export interface EventSubscribeOptions {
  /** Where to resume from: the cursor returned by `now()` or the previous event's `cursor`. */
  since: string;
  /** Ends the subscription. */
  signal?: AbortSignal;
  /** Extra HTTP headers sent with subscription requests. */
  headers?: CallOptions["headers"];
  /** Forces push or poll delivery instead of the default preference. */
  delivery?: "push" | "poll";
  /** Called when the server skipped events, for example after it restarted. Read the current state again. */
  onGap?: () => void;
}

/** A tool call as data, to hand to another app that makes it later. */
export type ToolCall = { readonly app: string; readonly name: string; readonly arguments: Record<string, unknown> };
type Input<P> = {} extends P ? [input?: P] : [input: P];

/** One event source on an app client: read the current cursor with `now`, and iterate occurrences with `subscribe`. */
export interface EventSource<I, D> {
  readonly now: (...args: [...Input<I>, options?: CallOptions]) => Promise<string>;
  readonly subscribe: {} extends I
    ? ((options: EventSubscribeOptions) => AsyncIterable<Event<D>>) & ((input: I, options: EventSubscribeOptions) => AsyncIterable<Event<D>>)
    : (input: I, options: EventSubscribeOptions) => AsyncIterable<Event<D>>;
}

/** Arguments as data: at each file argument, the record that a call sends for the file in place of the `File`. */
export type AsData<T> = T extends Blob ? FileInput : T extends (infer E)[] ? E[] extends T ? AsData<E>[] : MembersAsData<T> : T extends object ? MembersAsData<T> : T;
type MembersAsData<T> = { [K in keyof T]: AsData<T[K]> };

/** One server's contract as types. Every client type takes this and nothing else. */
export interface Server {
  /** Each tool's arguments, by tool name. */
  inputs: object;
  /** Each tool's structured output, by tool name. */
  outputs: object;
  /** What each function declared with `app.fn` or `app.task` returns when that is not an object, by tool name. */
  returns: object;
  /** Each contracted resource's JSON contents, by URI. */
  resources: object;
  /** Each event's subscription arguments, by event name. */
  subscriptions: object;
  /** Each event's data, by event name. */
  occurrences: object;
  /** The functions declared with `app.task`, by name. */
  tasks?: object | undefined;
  /** The functions declared with `app.fn.read`, by name. */
  reads?: object | undefined;
}

/** A server without a generated contract. Its client has no tool functions: call its tools by name with `tools.call`. */
export interface Untyped extends Server {
  inputs: Record<string, Record<string, unknown>>;
  outputs: Record<string, unknown>;
  returns: {};
  resources: {};
  subscriptions: Record<string, Record<string, unknown>>;
  occurrences: Record<string, unknown>;
}

type Of<Map, K> = K extends keyof Map ? Map[K] : unknown;
type CallRequest<Name, Arguments> = CallMetadata & { name: Name; arguments: Arguments };

/** A tool whose call can be built without making it. */
export interface Preparable<I> {
  /** Builds the call as data, to hand to another app that makes it later. Throws when an argument holds a `File`, which data cannot carry. */
  readonly prepare: (...input: Input<AsData<I>>) => ToolCall;
}
/** A tool as a function. Resolves to what an app function returned, the structured output of any other tool, or the complete MCP result of one without an output schema, and throws `ToolCallError` for an error result or an unanswered question. */
export type Tool<I, O, Options = ToolCallOptions> = ((...input: [...Input<I>, options?: Options]) => Promise<O>) & Preparable<I>;

/** What a task declared with `app.task` has beside its plain call, which starts the task and waits for its `result`. */
export interface Startable<I, O> {
  /** Resolves once the task has started, after any `confirm` question. The work goes on when this caller leaves. */
  readonly start: (...input: [...Input<I>, options?: ToolCallOptions]) => Promise<Task<O>>;
  /** The task that `start` gave this id, without asking whether it exists. */
  readonly task: (id: string) => Task<O>;
}
/** What a function declared with `app.fn.read` has beside its call. */
export interface Watchable<I, O> {
  /** The function's answers, to loop over with `for await`: the first at once, and then each one that differs from the last. */
  readonly watch: (...input: [...Input<I>, options?: { signal?: AbortSignal }]) => AsyncIterable<O>;
}

/** MCP's own namespaces. These win over a tool or event of the same name. */
export interface Protocol<S extends Server> {
  /** MCP's `tools/call` and `tools/list`, and a call to a tool as data. */
  readonly tools: {
    readonly list: (options?: CallOptions) => Promise<ListedTool[]>;
    readonly call: <K extends keyof S["inputs"] & string>(request: CallRequest<K, S["inputs"][K]>, options?: ToolCallOptions) => Promise<ToolResult<Of<S["outputs"], K>>>;
    readonly prepare: <K extends keyof S["inputs"] & string>(request: { name: K; arguments: AsData<S["inputs"][K]> }) => ToolCall;
  };
  /** MCP's tasks extension. */
  readonly tasks: {
    /** `tools.call` for a server that may answer with a task instead of the result. https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md#task-creation */
    readonly start: <K extends keyof S["inputs"] & string>(request: CallRequest<K, S["inputs"][K]>, options?: ToolCallOptions) => Promise<ToolResult<Of<S["outputs"], K>> | CreateTaskResult>;
    /** https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md#task-polling */
    readonly get: (taskId: string, options?: CallOptions) => Promise<DetailedTask>;
    /** https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md#task-update-requests */
    readonly update: (taskId: string, inputResponses: InputResponses, options?: CallOptions) => Promise<void>;
    /** https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md#task-cancellation */
    readonly cancel: (taskId: string, options?: CallOptions) => Promise<void>;
  };
  /** The contracted JSON resources, by URI. */
  readonly resources: { readonly [U in keyof S["resources"]]: {
    readonly read: (options?: CallOptions) => Promise<S["resources"][U]>;
    readonly watch: (options?: { signal?: AbortSignal }) => AsyncIterable<S["resources"][U]>;
  } };
}

type Taken = keyof Protocol<Server> | "then" | "toJSON" | "toString" | "valueOf" | "toLocaleString";
export const TAKEN: Readonly<Record<Taken, true>> = { tools: true, tasks: true, resources: true, then: true, toJSON: true, toString: true, valueOf: true, toLocaleString: true };
type ToolName<K> = Exclude<string extends K ? never : K, Taken>;
type Result<S extends Server, K> = K extends keyof Returned<S["outputs"], S["returns"]> ? Returned<S["outputs"], S["returns"]>[K] : CompleteResult<unknown>;
type Marked<S, Mark extends "tasks" | "reads"> = S extends { [M in Mark]: infer Names } ? keyof Names : never;
/** A server's tools as the functions of its client, by name: what to hand to code that only calls them. */
export type Tools<S extends Server> = { readonly [K in keyof S["inputs"] as ToolName<K>]: Tool<S["inputs"][K], Result<S, K>> };
/** The client of one server: each tool as a function, each event as `{ now, subscribe }`, and MCP's namespaces (`tools`, `tasks`, `resources`). */
export type AppClient<S extends Server> = {
  readonly [K in keyof S["inputs"] as ToolName<K>]: Tool<S["inputs"][K], Result<S, K>>
    & (K extends Marked<S, "tasks"> ? Startable<S["inputs"][K], Result<S, K>> : unknown)
    & (K extends Marked<S, "reads"> ? Watchable<S["inputs"][K], Result<S, K>> : unknown);
} & {
  readonly [E in keyof S["subscriptions"] as ToolName<E>]: EventSource<S["subscriptions"][E], Of<S["occurrences"], E>>;
} & Protocol<S>;
/** This app's own functions, as calls to hand to another app. `tools.prepare` builds the call to one by name. */
export type OwnApp<S extends Server> = { readonly [K in keyof S["inputs"] as ToolName<K>]: Preparable<S["inputs"][K]> } & { readonly tools: Pick<Protocol<S>["tools"], "prepare"> };
/** What a client can do through a session something else owns, such as an MCP Apps host relaying for a view: call the server's tools and read its resources. */
export type SessionClient<S extends Server> = Tools<S> & { readonly tools: Pick<Protocol<S>["tools"], "call" | "prepare">; readonly resources: { readonly [U in keyof S["resources"]]: Pick<Protocol<S>["resources"][U], "read"> } };

/** An app's clients, which act for the caller of the current request. `actAs` and `asApp` return the same clients acting for someone else. */
export type HolonApps<Apps> = Apps & {
  /** The same clients, calling on behalf of `subject` (RFC 8693). Pass `actor` only when acting for another app whose `mayAct` lists this app. */
  readonly actAs: (subject: string, options?: { actor?: string }) => Apps;
  /** The same clients, calling as this app itself, with no user. */
  readonly asApp: () => Apps;
};
