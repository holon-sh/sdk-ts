import type { AuthProvider as BearerAuthProvider, CallToolRequest, CallToolResult, ElicitRequestParams, ElicitResult, InputRequests, InputRequiredResult, InputResponses, JSONRPCErrorResponse, ListToolsResult, OAuthClientProvider, RequestOptions, Result } from "@modelcontextprotocol/client";
import type { File } from "./ext/files.js";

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

/** Error thrown by the tools convenience methods for error or input_required results. A failure's message carries its text; `data` is what the server said in a form to branch on. Pass elicit to answer questions in place, or continue later through callTool. */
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

export const RESERVED = ["then", "toJSON", "toString", "valueOf", "toLocaleString"] as const;
type Reserved = (typeof RESERVED)[number];
export type ToolCall = { readonly app: string; readonly name: string; readonly arguments: Record<string, unknown> };
type Input<P, Q = P> = {} extends P ? [input?: Q] : [input: Q];
interface Preparable<P> { readonly prepare: (...input: Input<P>) => ToolCall }
export interface OwnClient<P> { readonly tools: { readonly [K in Exclude<keyof P, Reserved>]: Preparable<P[K]> } }

type FileInput = { id: string; mimeType: string; size: number };
type WithFiles<T> = T extends FileInput ? T | File : T extends (infer E)[] ? E[] extends T ? WithFiles<E>[] : MembersWithFiles<T> : T extends object ? MembersWithFiles<T> : T;
type MembersWithFiles<T> = { [K in keyof T]: WithFiles<T[K]> };

/** The client of a server, typed by its tools' inputs and outputs, its resources' contents, its events' arguments and data, and what its functions return. Transport, validation, and protocol errors reject the returned promises. A `File` of holon-sh/ext/files, such as a Blob, at a file argument (x-mcp-file) is sent inline with the files extension, and one the server does not take fails the call before the tool runs. */
export interface ToolClient<I, O, R, A, D, F = {}> {
  /** Close the client's connection to its endpoint. */
  readonly close: () => Promise<void>;
  /** Fetch the live tool catalog. */
  readonly listTools: (options?: CallOptions) => Promise<ListToolsResult>;
  /** Experimental MCP extensions. They follow drafts that are still changing, so what is here may change with them. */
  readonly ext: {
    /**
     * MCP Events (SEP-3415, protocol revision 2026-07-28 and later). subscribe resolves once the server has
     * confirmed the subscription, then reconnects and resumes from its cursor by itself, and rejects when the server
     * offers no such event. A server that refuses or ends the subscription rejects it, or iterating it, with a
     * ProtocolError carrying the server's code and data. A contract types an event's arguments and data by its name,
     * and its data is checked against the contract. Without one, the data is unknown.
     */
    readonly events: {
      readonly list: (options?: CallOptions) => Promise<EventType[]>;
      readonly subscribe: <K extends keyof A & string>(name: K, args: A[K], options?: SubscribeOptions) => Promise<Subscription<K extends keyof D ? D[K] : unknown>>;
    };
  };
  /** Contracted JSON resources. read validates the first text content as JSON. watch needs a server that supports subscriptions; it reads the initial value, then listens for updates until aborted. */
  readonly resources: { readonly [U in keyof R]: {
    readonly read: (options?: CallOptions) => Promise<R[U]>;
    readonly watch: (onChange: (value: R[U]) => void | Promise<void>, options?: { signal?: AbortSignal }) => Promise<void>;
  } };
  /** Convenience methods returning what a function declared with `app.fn` returned, the structured output of any other tool, or the complete MCP result, with its content blocks typed, for one without an output schema. Error results throw ToolCallError, as do questions left unanswered. Reserved object method names remain callable through callTool. */
  readonly tools: { readonly [K in Exclude<keyof I, Reserved>]: ((...input: [...Input<I[K], WithFiles<I[K]>>, options?: ToolCallOptions]) => Promise<K extends keyof Returned<O, F> ? Returned<O, F>[K] : CompleteResult<unknown>>) & Preparable<I[K]> };
  /** Return the full MCP result, preserving error results and questions left unanswered. Successful output is contract-validated; the server validates arguments. */
  readonly callTool: <K extends keyof I & string>(request: CallMetadata & { name: K; arguments: WithFiles<I[K]> }, options?: ToolCallOptions) => Promise<ToolResult<K extends keyof O ? O[K] : unknown>>;
  /** https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md#task-creation */
  readonly startTask: <K extends keyof I & string>(request: CallMetadata & { name: K; arguments: WithFiles<I[K]> }, options?: ToolCallOptions) => Promise<ToolResult<K extends keyof O ? O[K] : unknown> | CreateTaskResult>;
  /** https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md#task-polling */
  readonly getTask: (taskId: string, options?: CallOptions) => Promise<Task>;
  /** https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md#task-update-requests */
  readonly updateTask: (taskId: string, inputResponses: InputResponses, options?: CallOptions) => Promise<Result>;
  /** https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md#task-cancellation */
  readonly cancelTask: (taskId: string, options?: CallOptions) => Promise<Result>;
}

/** An environment-bound client, which inherits the caller of the current request by default and can narrow or override identity per view. */
export interface HolonClient<I, O, R, A, D, F = {}> extends ToolClient<I, O, R, A, D, F> {
  /** Return a client view that calls this app on behalf of `subject` (RFC 8693). Pass `actor` only when acting for another app whose `mayAct` lists this app; naming this app's own name is omitted. */
  readonly actAs: (subject: string, options?: { actor?: string }) => ToolClient<I, O, R, A, D, F>;
  /** Return a client view that calls this app as this application itself, with no user principal. */
  readonly asApp: () => ToolClient<I, O, R, A, D, F>;
}

/** What the client C can do through a session something else owns, such as an MCP Apps host relaying for a view: call its tools and read its resources. */
export type SessionClient<C extends ToolClient<any, any, any, any, any, any>> = Pick<C, "tools" | "callTool"> & { readonly resources: { readonly [U in keyof C["resources"]]: Pick<C["resources"][U], "read"> } };
