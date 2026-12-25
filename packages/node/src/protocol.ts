import type { AuthProvider as BearerAuthProvider, CallToolRequest, CallToolResult, ElicitRequestParams, ElicitResult, InputRequests, InputRequiredResult, InputResponses, JSONRPCErrorResponse, OAuthClientProvider, RequestOptions, Tool as ListedTool } from "@modelcontextprotocol/client";
import type { File } from "./ext/files.js";
import type { FileInput } from "./ext/files.shared.js";

export type Constraint<K extends string, V extends string | number = "true"> = {
  readonly "~holon.constraints"?: { readonly [P in K]?: { readonly [L in `${V}`]?: true } };
};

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
type Fields<T> = { [K in keyof T as string extends K ? never : number extends K ? never : K]: T[K] };
type Completed = Omit<Fields<CallToolResult>, "structuredContent" | "isError"> & {
  resultType: "complete";
  /** The files among the content the tool returned: its embedded blob resources. */
  downloads?: File[];
};
/** Successful tool result with contract-typed structured content. */
export type CompleteResult<Output> = Completed & { isError?: false; structuredContent: Output };
/** Full tool result: successful typed output, an application error, or an input-required continuation. */
export type ToolResult<Output> = CompleteResult<Output> | (Completed & { isError: true; structuredContent?: unknown }) | InputRequiredResult;

/** What a function declared with `app.fn` returns when that is not an object: text, nothing, or another JSON value. */
export type Returns = "text" | "void" | "value";
/** What typed calls return, by tool name: the outputs O, with what the functions F names return in place of what they send. */
export type Returned<O, F> = {
  [K in keyof O | keyof F]:
    K extends keyof F ? F[K] extends "text" ? string : F[K] extends "void" ? void : O extends { [P in K]: { result: infer V } } ? V : never :
    K extends keyof O ? O[K] : never;
};

/** https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md#tasks-1 */
interface TaskFields { taskId: string; statusMessage?: string; createdAt: string; lastUpdatedAt: string; ttlMs: number | null; pollIntervalMs?: number }
export type Task = TaskFields & (
  | { status: "working" | "cancelled" }
  | { status: "input_required"; inputRequests: InputRequests }
  | { status: "completed"; result: CallToolResult & Pick<Completed, "downloads"> }
  | { status: "failed"; error: JSONRPCErrorResponse["error"] }
);
/** https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md#task-creation */
export type CreateTaskResult = TaskFields & { resultType: "task"; status: Task["status"] };

function json(text: string | undefined): unknown {
  try { return text === undefined ? undefined : JSON.parse(text); } catch { return undefined; }
}

/** Error thrown by a tool's function for error or input_required results. A failure's message carries its text; `data` is what the server said in a form to branch on. Pass elicit to answer questions in place, or continue later through `tools.call`. */
export class ToolCallError extends Error {
  readonly result: Extract<ToolResult<unknown>, { isError: true } | { resultType: "input_required" }>;
  /** The failure's text content, its text blocks joined by newlines. Undefined for questions left unanswered. */
  readonly text?: string;
  /** The failure's structured content, or else its text parsed as JSON when that text is JSON. Its shape is the server's own. */
  readonly data?: unknown;
  constructor(app: string, tool: string, result: ToolCallError["result"]) {
    const asking = result.resultType === "input_required";
    const text = (asking ? undefined : result.content.filter(part => part.type === "text").map(part => part.text).join("\n")) || undefined;
    const detail = asking
      ? Object.values(result.inputRequests ?? {}).flatMap(question => question.method === "elicitation/create"
        ? [question.params.message, question.params.mode === "url" ? question.params.url : undefined]
        : []).filter(Boolean).join(" ")
      : text;
    super(`${app}.${tool}: ${asking ? "additional input required" : "tool failed"}${detail ? `: ${detail}` : ""}`);
    this.name = "ToolCallError";
    this.result = result;
    this.text = text;
    this.data = result.structuredContent ?? json(text);
  }
}

/** An event type a server offers, as events/list describes it. */
export interface EventType {
  name: string;
  description?: string;
  /** How the server delivers it: any of poll, push and webhook. */
  delivery: string[];
  /** JSON Schema of a subscription's arguments. */
  inputSchema?: Record<string, unknown>;
  /** JSON Schema of an occurrence's data. */
  payloadSchema?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}
/** One occurrence of an event. `eventId` is stable, so an occurrence delivered twice is yielded once. */
export interface EventOccurrence<Data = unknown> { eventId: string; name: string; /** When it happened, in ISO 8601. */ timestamp: string; data: Data }
export interface SubscribeOptions {
  /** Ends the subscription. */
  signal?: AbortSignal;
  /** Where to resume from: a subscription's last cursor. Without one, the subscription starts from now. */
  cursor?: string | null;
  /** Do not replay events older than this many milliseconds. */
  maxAgeMs?: number;
  /** The delivery mode to use, which the server refuses when it does not offer it. Without one, push where the server offers it, and poll otherwise, or an error named NoCompatibleDeliveryMode. */
  delivery?: "push" | "poll";
  /** Called when the server skipped events, for example after it restarted. Read the current state again. */
  onGap?: () => void;
}
/** A subscription to an event: iterate it for the occurrences, in the order the server produced them. */
export interface Subscription<Data = unknown> extends AsyncIterable<EventOccurrence<Data>> {
  readonly delivery: "push" | "poll";
  /** The position after the last occurrence received, to resume from later. Null when the event cannot be replayed. */
  readonly cursor: string | null;
  /** Ends the subscription, as leaving a `for await` loop over it does. */
  cancel(): void;
}

/** A tool call as data, to hand to another app that makes it later. */
export type ToolCall = { readonly app: string; readonly name: string; readonly arguments: Record<string, unknown> };
type Input<P, Q = P> = {} extends P ? [input?: Q] : [input: Q];

type WithFiles<T, As = File> = T extends File ? As : T extends Pick<FileInput, "id" | "mimeType" | "size"> ? T | Extract<As, File> : T extends (infer E)[] ? E[] extends T ? WithFiles<E, As>[] : MembersWithFiles<T, As> : T extends object ? MembersWithFiles<T, As> : T;
type MembersWithFiles<T, As> = { [K in keyof T]: WithFiles<T[K], As> };

/** One server's contract as types. Every client type takes this and nothing else. */
export interface Server {
  /** Each tool's arguments, by tool name. */
  inputs: object;
  /** Each tool's structured output, by tool name. */
  outputs: object;
  /** What each function declared with `app.fn` returns when that is not an object, by tool name. */
  returns: object;
  /** Each contracted resource's JSON contents, by URI. */
  resources: object;
  /** Each event's subscription arguments, by event name. */
  subscriptions: object;
  /** Each event's data, by event name. */
  occurrences: object;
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
  readonly prepare: (...input: Input<I, WithFiles<I, FileInput>>) => ToolCall;
}
/** A tool as a function. It resolves to what a function declared with `app.fn` returned, the structured output of any other tool, or the complete MCP result of one without an output schema, and throws a `ToolCallError` for an error result or a question left unanswered. A `File` of holon-sh/ext/files, such as a Blob, at a file argument (x-mcp-file) is sent inline with the files extension, and one the server does not take fails the call before the tool runs. */
export type Tool<I, O, Options = ToolCallOptions> = ((...input: [...Input<I, WithFiles<I>>, options?: Options]) => Promise<O>) & Preparable<I>;

interface ToolMethods<S extends Server> {
  /** The tools the server lists now. */
  readonly list: (options?: CallOptions) => Promise<ListedTool[]>;
  /** MCP's `tools/call`. Resolves to the full result, with an error result or a question left unanswered as a value. Successful output is contract-validated; the server validates arguments. Reaches every tool of the contract, or any tool when there is no contract. */
  readonly call: <K extends keyof S["inputs"] & string>(request: CallRequest<K, WithFiles<S["inputs"][K]>>, options?: ToolCallOptions) => Promise<ToolResult<Of<S["outputs"], K>>>;
  /** Builds a call to a tool by name as data, to hand to another app that makes it later. Throws when an argument holds a `File`, which data cannot carry. */
  readonly prepare: <K extends keyof S["inputs"] & string>(request: { name: K; arguments: WithFiles<S["inputs"][K], FileInput> }) => ToolCall;
}
interface TaskMethods<S extends Server> {
  /** `tools.call` for a server that may answer with a task instead of the result: `resultType` tells the two apart. https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md#task-creation */
  readonly start: <K extends keyof S["inputs"] & string>(request: CallRequest<K, WithFiles<S["inputs"][K]>>, options?: ToolCallOptions) => Promise<ToolResult<Of<S["outputs"], K>> | CreateTaskResult>;
  /** https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md#task-polling */
  readonly get: (taskId: string, options?: CallOptions) => Promise<Task>;
  /** https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md#task-update-requests */
  readonly update: (taskId: string, inputResponses: InputResponses, options?: CallOptions) => Promise<void>;
  /** https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md#task-cancellation */
  readonly cancel: (taskId: string, options?: CallOptions) => Promise<void>;
}
type ResourceMethods<S extends Server> = { readonly [U in keyof S["resources"]]: {
  /** Reads the resource's first text content as JSON, checked against the contract. */
  readonly read: (options?: CallOptions) => Promise<S["resources"][U]>;
  /** Reads the resource, then again whenever the server says it changed, until aborted. Needs a server that supports subscriptions. */
  readonly watch: (onChange: (value: S["resources"][U]) => void | Promise<void>, options?: { signal?: AbortSignal }) => Promise<void>;
} };
interface EventMethods<S extends Server> {
  /** The event types the server offers. */
  readonly list: (options?: CallOptions) => Promise<EventType[]>;
  /** Resolves once the server has confirmed the subscription, which then reconnects and resumes from its cursor by itself, and rejects when the server offers no such event. A server that refuses or ends the subscription rejects it, or iterating it, with a ProtocolError carrying the server's code and data. An occurrence's data is checked against the contract. */
  readonly subscribe: <K extends keyof S["subscriptions"] & string>(name: K, args: S["subscriptions"][K], options?: SubscribeOptions) => Promise<Subscription<Of<S["occurrences"], K>>>;
}
/** MCP's own namespaces. These are all the names Holon puts on a client, and they win over a tool of the same name. */
export interface Protocol<S extends Server> {
  /** MCP's `tools/call` and `tools/list`, and a call to a tool as data. */
  readonly tools: ToolMethods<S>;
  /** MCP's tasks extension. */
  readonly tasks: TaskMethods<S>;
  /** The contracted JSON resources, by URI. */
  readonly resources: ResourceMethods<S>;
  /** MCP Events (SEP-3415, protocol revision 2026-07-28 and later), a draft that may still change. */
  readonly events: EventMethods<S>;
}

type Taken = keyof Protocol<Server> | "then" | "toJSON" | "toString" | "valueOf" | "toLocaleString";
export const TAKEN: Readonly<Record<Taken, true>> = { tools: true, tasks: true, resources: true, events: true, then: true, toJSON: true, toString: true, valueOf: true, toLocaleString: true };
type Literal<K> = string extends K ? never : K;
type Result<S extends Server, K> = K extends keyof Returned<S["outputs"], S["returns"]> ? Returned<S["outputs"], S["returns"]>[K] : CompleteResult<unknown>;
/** A server's tools as the functions of its client, by name: what to hand to code that only calls them. */
export type Tools<S extends Server> = { readonly [K in keyof S["inputs"] as Exclude<Literal<K>, Taken>]: Tool<S["inputs"][K], Result<S, K>> };

/** The client of one server: each tool of its contract as a function, and MCP's namespaces. A tool named `tools`, `tasks`, `resources`, `events`, `then`, `toJSON`, `toString`, `valueOf` or `toLocaleString` has no function: `tools.call` calls it and `tools.prepare` prepares it. Transport, validation, and protocol errors reject the returned promises. */
export type AppClient<S extends Server> = Tools<S> & Protocol<S>;
/** This app's own functions, as calls to hand to another app. `tools.prepare` builds the call to one by name. */
export type OwnApp<S extends Server> = { readonly [K in keyof S["inputs"] as Exclude<Literal<K>, Taken>]: Preparable<S["inputs"][K]> } & { readonly tools: Pick<ToolMethods<S>, "prepare"> };
/** What a client can do through a session something else owns, such as an MCP Apps host relaying for a view: call the server's tools and read its resources. */
export type SessionClient<S extends Server> = Tools<S> & { readonly tools: Pick<ToolMethods<S>, "call" | "prepare">; readonly resources: { readonly [U in keyof S["resources"]]: Pick<ResourceMethods<S>[U], "read"> } };

/** An app's clients, which act for the caller of the current request. `actAs` and `asApp` return the same clients acting for someone else. */
export type HolonApps<Apps> = Apps & {
  /** The same clients, calling on behalf of `subject` (RFC 8693). Pass `actor` only when acting for another app whose `mayAct` lists this app. */
  readonly actAs: (subject: string, options?: { actor?: string }) => Apps;
  /** The same clients, calling as this app itself, with no user. */
  readonly asApp: () => Apps;
};
