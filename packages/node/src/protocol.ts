import type { AuthProvider as BearerAuthProvider, CallToolRequest, CallToolResult, ElicitRequestParams, ElicitResult, InputRequests, InputRequiredResult, InputResponses, JSONRPCErrorResponse, OAuthClientProvider, RequestOptions, Tool as ListedTool } from "@modelcontextprotocol/client";
import type { FileInput } from "./ext/files.shared.js";

export type Constraint<K extends string, V extends string | number = "true"> = {
  readonly "~holon.constraints"?: { readonly [P in K]?: { readonly [L in `${V}`]?: true } };
};

/** The resource whose updates say that something in an app changed. It holds nothing to read. */
export const CHANGES = "holon://changes";

/**
 * Bearer-token or OAuth provider accepted by the MCP transport.
 *
 * @category Connecting
 */
export type AuthProvider = BearerAuthProvider | OAuthClientProvider;
/**
 * Answers a question that a function asks while it is called, such as that of its `confirm`, so that the call can complete.
 * `params.message` is the question, and `params.mode` tells a form from a URL to open. Returning nothing leaves the
 * question unanswered, and the call throws a {@link CallError}.
 *
 * ```ts
 * await apps.shop.remove({ item: "tea" }, {
 *   elicit: async ({ message }) =>
 *     (await askPerson(message)) ? { action: "accept", content: { confirmation: "tea" } } : { action: "decline" },
 * });
 * ```
 *
 * `content` answers what the question's form asks for. That is the text to type, as `confirmation`, for a `confirm` that
 * wants one typed, and nothing for any other.
 *
 * @category Calling other apps
 */
export type ElicitHandler = (params: ElicitRequestParams) => ElicitResult | undefined | Promise<ElicitResult | undefined>;

/**
 * Options of any call: `signal` ends it, `headers` go with it, and `timeout` limits the wait for an answer, in milliseconds.
 * A call without a timeout waits for as long as it takes, and progress from the server restarts a timeout. A call of a task
 * asks again until the task ends, so to limit all of that, pass a `signal` such as `AbortSignal.timeout(60_000)`.
 *
 * @category Calling other apps
 */
export type CallOptions = Omit<RequestOptions, "allowInputRequired">;
/**
 * The options of a call to a function. `elicit` answers what the function asks, so that the call returns the completed result.
 *
 * @category Calling other apps
 */
export type ToolCallOptions = CallOptions & { elicit?: ElicitHandler };
/**
 * MCP's request metadata, and what goes on from a result that asked something: its `requestState` with the `inputResponses`.
 *
 * @category MCP's own calls
 */
export type CallMetadata = Omit<CallToolRequest["params"], "name" | "arguments"> & { inputResponses?: InputResponses; requestState?: string };
type Completed = { [K in keyof CallToolResult as string extends K ? never : number extends K ? never : Exclude<K, "structuredContent" | "isError">]: CallToolResult[K] } & { resultType: "complete" };
/**
 * Successful tool result with contract-typed structured content.
 *
 * @category MCP's own calls
 */
export type CompleteResult<Output> = Completed & { isError?: false; structuredContent: Output };
/**
 * What `tools.call` returns, told apart by `isError` and `resultType`: a result, the function's own error, or a question to answer first.
 *
 * @category MCP's own calls
 */
export type ToolResult<Output> = CompleteResult<Output> | (Completed & { isError: true; structuredContent?: unknown }) | InputRequiredResult;

/**
 * What a function declared with `app.fn` or `app.task` returns when that is not an object: nothing, or another JSON value.
 *
 * @category Types of generated clients
 */
export type Returns = "void" | "value";
/**
 * What typed calls return, by tool name: the outputs O, with what the functions F names return in place of what they send.
 *
 * @category Types of generated clients
 */
export type Returned<O, F> = {
  [K in keyof O | keyof F]:
    K extends keyof F
      ? F[K] extends "void" ? void
      : O extends { [P in K]: { result: infer V } } ? V : never
    : K extends keyof O ? O[K] : never;
};

interface TaskFields { taskId: string; statusMessage?: string; createdAt: string; lastUpdatedAt: string; ttlMs: number | null; pollIntervalMs?: number }
/**
 * A task as [MCP's tasks extension](https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md#tasks-1)
 * has it, from `tasks.get`.
 *
 * @category MCP's own calls
 */
export type DetailedTask = TaskFields & (
  | { status: "working" | "cancelled" }
  | { status: "input_required"; inputRequests: InputRequests }
  | { status: "completed"; result: CallToolResult }
  | { status: "failed"; error: JSONRPCErrorResponse["error"] }
);
/**
 * What a server [answers with](https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md#task-creation)
 * when it started a task, from `tasks.start`.
 *
 * @category MCP's own calls
 */
export type CreateTaskResult = TaskFields & { resultType: "task"; status: DetailedTask["status"] };

export const HOLON_PROBLEM_PREFIX = "https://holonlabs.ai/problems/";
export const FN_ERROR_PROBLEM: string = `${HOLON_PROBLEM_PREFIX}fn-error`;

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
export const readHolonProblem = (data: unknown): { type: string; data?: Record<string, unknown> } | undefined => {
  if (!isRecord(data) || typeof data.type !== "string" || !data.type.startsWith(HOLON_PROBLEM_PREFIX)) return undefined;
  const payload = data.type === FN_ERROR_PROBLEM ? data.structuredContent : data;
  return { type: data.type, ...(isRecord(payload) && { data: payload }) };
};
const textOf = (content: CallToolResult["content"]): string => content.flatMap(part => part.type === "text" ? part.text : []).join("\n");

/**
 * What a call throws when the function refused it, with the function's own message, or asked something that nobody
 * answered. A task's `result()` throws it too when the task refused or was cancelled. A function that lets it pass
 * refuses its own caller with the same message and structured data.
 *
 * ```ts
 * try {
 *   await apps.shop.order({ item: "tea" });
 * } catch (error) {
 *   if (!(error instanceof CallError)) throw error;
 *   console.log(error.message); // tea is not on sale.
 * }
 * ```
 *
 * @category Errors
 */
export class CallError extends Error {
  override name: string = "CallError";
  /** The name of the called app. */
  readonly app: string;
  /** The name of the called tool or function. */
  readonly tool: string;
  /** The whole MCP result that said so. */
  readonly result: Extract<ToolResult<unknown>, { isError: true } | { resultType: "input_required" }>;
  /** The failure's text content, its text blocks joined by newlines. Undefined for questions left unanswered. */
  readonly text?: string;
  /** The failure's structured content, if the server sent one. Its shape is the server's own. */
  readonly data?: unknown;
  /** Whether the call ended because a task was cancelled. */
  readonly cancelled: boolean;
  constructor(app: string, tool: string, result: CallError["result"], { cancelled = false }: { cancelled?: boolean } = {}) {
    const asking = result.resultType === "input_required";
    const text = (asking ? undefined : textOf(result.content)) || undefined;
    const asked = asking && Object.values(result.inputRequests ?? {}).flatMap(question => question.method === "elicitation/create"
      ? [question.params.message, question.params.mode === "url" ? question.params.url : undefined]
      : []).filter(Boolean).join(" ");
    super(text?.trim() ? text : `${app}.${tool}: ${asking ? "additional input required" : "tool failed"}${asked ? `: ${asked}` : ""}`);
    this.app = app;
    this.tool = tool;
    this.result = result;
    this.text = text;
    this.data = asking ? undefined : result.structuredContent;
    this.cancelled = cancelled;
  }
}

/**
 * The error to throw for what a caller should read, such as `new FnError("tea is not on sale.")`. The message of any
 * other error stays in the app's logs, except a {@link CallError} of an app that the function called. `data` is sent with
 * the message as a JSON object, and `cause` is logged on the server and not sent.
 *
 * @category Declarations
 */
export class FnError extends Error {
  override name: string = "FnError";
  /** What callers get with the message, as the `data` of their {@link CallError}. */
  readonly data?: Record<string, unknown>;
  constructor(message: string, { data, cause }: { data?: Record<string, unknown>; cause?: unknown } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.data = data;
  }
}

/**
 * Where a task of another app is, as {@link Task.status} returns it. The `message` of a working task says how far it is,
 * that of a failed one why, and that of one that waits what it waits for. `value` is what a plain call returns.
 *
 * @category Tasks
 */
export type TaskProgress<T> =
  | { status: "working"; message?: string }
  | { status: "completed"; value: T }
  | { status: "input_required"; inputRequests: InputRequests; message?: string }
  | { status: "failed"; message: string }
  | { status: "cancelled" };

/**
 * A task that was started: its id, and what to ask about it. Get one from {@link Startable.start}, or from
 * {@link Startable.task} with an id that was kept. The work goes on whoever holds this.
 *
 * @category Tasks
 */
export interface Task<Out> {
  /** The task's id, to keep and give to the function's `task` later. */
  readonly id: string;
  /** Asks once, without waiting. Resolves to `TaskProgress<Out>` including `"failed"` and `"cancelled"`. */
  readonly status: (options?: CallOptions) => Promise<TaskProgress<Out>>;
  /**
   * Waits for the task to end and resolves to its result. `elicit` answers what the task asks until then. Throws
   * {@link CallError} when refused or cancelled, or when it asks what nobody answers, and MCP's `ProtocolError` when
   * failed or unknown.
   */
  readonly result: (options?: ToolCallOptions) => Promise<Out>;
  /** Asks the app to stop the work, which it may do later or not at all. */
  readonly cancel: (options?: CallOptions) => Promise<void>;
}

/**
 * One event, from {@link EventSource.subscribe}. Save its `cursor` once `data` has been dealt with, and subscribe from there after a restart.
 *
 * @category Watching and events
 */
export interface Event<Data = unknown> {
  /** The same each time this event arrives, so it tells a repeat apart. */
  readonly id: string;
  /** The place after this event, for the `since` of the next subscription. */
  readonly cursor: string;
  /** The row that the event source returned. */
  readonly data: Data;
}

/**
 * Options for subscribing to an event source.
 *
 * @category Watching and events
 */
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

/**
 * A call as data, from {@link Preparable.prepare}, to hand to another app that makes it later, such as a scheduler. It is
 * plain JSON, which an app that takes one runs with `tools.call` or `tasks.start` of its client for `app`.
 *
 * @category Calling other apps
 */
export type ToolCall = { readonly app: string; readonly name: string; readonly arguments: Record<string, unknown> };
type Input<P> = {} extends P ? [input?: P] : [input: P];

/**
 * An event that another app declared with `app.event`, as `apps.<app>.<event>`.
 *
 * ```ts
 * const { order_placed } = apps.withSubject().shop;
 * const since = loadCursor() ?? (await order_placed.now({ store: "main" }));
 * for await (const event of order_placed.subscribe({ store: "main" }, { since })) {
 *   console.log(event.data.item);
 *   saveCursor(event.cursor);
 * }
 * ```
 *
 * @category Watching and events
 */
export interface EventSource<I, D> {
  /** Returns the cursor of the newest event, where a new subscriber starts. */
  readonly now: (...args: [...Input<I>, options?: CallOptions]) => Promise<string>;
  /**
   * The events after `since`, to loop over with `for await`, until `signal` aborts. It connects again by itself while the
   * app is away, and throws when the app refuses to go on.
   */
  readonly subscribe: {} extends I
    ? ((options: EventSubscribeOptions) => AsyncIterable<Event<D>>) & ((input: I, options: EventSubscribeOptions) => AsyncIterable<Event<D>>)
    : (input: I, options: EventSubscribeOptions) => AsyncIterable<Event<D>>;
}

/**
 * Arguments as data: at each file argument, the record that a call sends for the file in place of the `File`.
 *
 * @category Types of generated clients
 */
export type AsData<T> = T extends Blob ? FileInput : T extends (infer E)[] ? E[] extends T ? AsData<E>[] : MembersAsData<T> : T extends object ? MembersAsData<T> : T;
type MembersAsData<T> = { [K in keyof T]: AsData<T[K]> };

/**
 * One server's contract as types. Every client type takes this and nothing else.
 *
 * @category Types of generated clients
 */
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

/**
 * A server without a generated contract. Its client has no tool functions: call its tools by name with `tools.call`.
 *
 * @category Types of generated clients
 */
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

/**
 * What every function of a client has beside its call.
 *
 * @category Calling other apps
 */
export interface Preparable<I> {
  /**
   * Builds the call as data, without making it, to hand to another app that makes it later. Throws when an argument holds
   * a `File`, which data cannot carry.
   *
   * ```ts
   * const digest = apps.reports.send_digest.prepare({ channel: "C1" });
   * await apps.scheduler.schedule({ cron: "0 17 * * 1", call: digest });
   * ```
   */
  readonly prepare: (...input: Input<AsData<I>>) => ToolCall;
}
/**
 * A function of another app, or a tool of any MCP server, as `apps.<app>.<function>(input, options)`. It resolves to what
 * the app's function returned, to the structured output of any other server's tool, or to the whole MCP result of a tool
 * that states no output. It throws a {@link CallError} when the function refuses.
 *
 * @category Calling other apps
 */
// An interface, so that the compiler's errors print its name and not its structure.
export interface Tool<I, O> extends Preparable<I> {
  (...input: [...Input<I>, options?: ToolCallOptions]): Promise<O>;
}

/**
 * What a task has beside its plain call, which starts it and waits for the result. Start it to do something else while
 * the work goes on, and keep its id to come back for the result:
 *
 * ```ts
 * const job = await apps.shop.export_orders.start();
 * await saveJob(job.id);
 *
 * // Later, in another request or process
 * const state = await apps.shop.export_orders.task(id).status();
 * if (state.status === "completed") console.log(state.value);
 * ```
 *
 * @category Tasks
 */
export interface Startable<I, O> {
  /** Resolves once the task has started, after any `confirm` question. The work goes on when this caller leaves. */
  readonly start: (...input: [...Input<I>, options?: ToolCallOptions]) => Promise<Task<O>>;
  /** The task that `start` gave this id, without asking whether it exists. */
  readonly task: (id: string) => Task<O>;
}
/**
 * What a function declared with `app.fn.read` has beside its call.
 *
 * ```ts
 * for await (const { cents } of apps.withSubject().shop.price_of.watch({ item: "tea" }, { signal })) console.log(cents);
 * ```
 *
 * @category Watching and events
 */
export interface Watchable<I, O> {
  /**
   * The function's answers, to loop over with `for await`: the first at once, and then each one that differs from the
   * last, until `signal` aborts. It asks again when the app says that something changed, and at least once a minute. While
   * the app is away the loop waits, and it throws when the function refuses.
   */
  readonly watch: (...input: [...Input<I>, options?: { signal?: AbortSignal }]) => AsyncIterable<O>;
}

/**
 * What every client has of MCP itself: `tools`, `tasks` and `resources`. These names win over a tool or an event with the
 * same one, which is then called with `tools.call`.
 *
 * ```ts
 * const listed = await apps.huggingface.tools.list();
 * const result = await apps.huggingface.tools.call({ name: "hub_repo_details", arguments: { repo_ids: ["google-bert/bert-base-uncased"] } });
 * if (result.resultType === "complete" && !result.isError) console.log(result.structuredContent);
 * ```
 *
 * @category MCP's own calls
 */
export interface Protocol<S extends Server> {
  /** MCP's tools. */
  readonly tools: {
    /** Every tool that the server lists now. */
    readonly list: (options?: CallOptions) => Promise<ListedTool[]>;
    /**
     * Calls a tool by its name and returns the whole result, where the tool's function would throw for a refusal. A function
     * declared with `app.task` answers with its job, which may still go on.
     */
    readonly call: <K extends keyof S["inputs"] & string>(request: CallRequest<K, S["inputs"][K]>, options?: ToolCallOptions) => Promise<ToolResult<K extends Marked<S, "tasks"> ? unknown : Of<S["outputs"], K>>>;
    /** Builds a call to a tool as data, by the tool's name. */
    readonly prepare: <K extends keyof S["inputs"] & string>(request: { name: K; arguments: AsData<S["inputs"][K]> }) => ToolCall;
  };
  /** MCP's tasks, for a server without a generated client. For an app's own, use {@link Startable}. */
  readonly tasks: {
    /** `tools.call` for a server that may [answer with a task](https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md#task-creation) instead of the result. */
    readonly start: <K extends keyof S["inputs"] & string>(request: CallRequest<K, S["inputs"][K]>, options?: ToolCallOptions) => Promise<ToolResult<Of<S["outputs"], K>> | CreateTaskResult>;
    /** [Asks](https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md#task-polling) how a task is. */
    readonly get: (taskId: string, options?: CallOptions) => Promise<DetailedTask>;
    /** [Answers](https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md#task-update-requests) what a task that waits for input asked. */
    readonly update: (taskId: string, inputResponses: InputResponses, options?: CallOptions) => Promise<void>;
    /** [Asks](https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md#task-cancellation) the server to stop a task. */
    readonly cancel: (taskId: string, options?: CallOptions) => Promise<void>;
  };
  /** The contracted JSON resources, by URI. */
  readonly resources: { readonly [U in keyof S["resources"]]: {
    /** Reads the resource and returns its JSON. */
    readonly read: (options?: CallOptions) => Promise<S["resources"][U]>;
    /** What the resource holds, to loop over with `for await`: at once, and again each time it changes. */
    readonly watch: (options?: { signal?: AbortSignal }) => AsyncIterable<S["resources"][U]>;
  } };
}

type Taken = keyof Protocol<Server> | "then" | "toJSON" | "toString" | "valueOf" | "toLocaleString";
export const TAKEN: Readonly<Record<Taken, true>> = { tools: true, tasks: true, resources: true, then: true, toJSON: true, toString: true, valueOf: true, toLocaleString: true };
type ToolName<K> = Exclude<string extends K ? never : K, Taken>;
type Result<S extends Server, K> = K extends keyof Returned<S["outputs"], S["returns"]> ? Returned<S["outputs"], S["returns"]>[K] : CompleteResult<unknown>;
type Marked<S, Mark extends "tasks" | "reads"> = S extends { [M in Mark]: infer Names } ? keyof Names : never;
/**
 * A server's tools as the functions of its client, by name: what to hand to code that only calls them.
 *
 * @category Types of generated clients
 */
export type Tools<S extends Server> = { readonly [K in keyof S["inputs"] as ToolName<K>]: Tool<S["inputs"][K], Result<S, K>> };
/**
 * The client of another app or MCP server, as `apps.<app>`:
 *
 * - each of its functions, as a {@link Tool} to call. One declared with `app.task` is {@link Startable} too, and one
 *   declared with `app.fn.read` is {@link Watchable}.
 * - each of its events, as an {@link EventSource}.
 * - MCP's own `tools`, `tasks` and `resources`, as {@link Protocol} has them.
 *
 * @category Calling other apps
 */
export type AppClient<S extends Server> = {
  readonly [K in keyof S["inputs"] as ToolName<K>]: Tool<S["inputs"][K], Result<S, K>>
    & (K extends Marked<S, "tasks"> ? Startable<S["inputs"][K], Result<S, K>> : unknown)
    & (K extends Marked<S, "reads"> ? Watchable<S["inputs"][K], Result<S, K>> : unknown);
} & {
  readonly [E in keyof S["subscriptions"] as ToolName<E>]: EventSource<S["subscriptions"][E], Of<S["occurrences"], E>>;
} & Protocol<S>;
/**
 * This app's own functions, as `apps.<own name>`: they can only be prepared, as calls to hand to another app. To run one now, call the function itself. `tools.prepare` builds the call to one by its name.
 *
 * @category Calling other apps
 */
export type OwnApp<S extends Server> = { readonly [K in keyof S["inputs"] as ToolName<K>]: Preparable<S["inputs"][K]> } & { readonly tools: Pick<Protocol<S>["tools"], "prepare"> };
/**
 * What a client can do through a session something else owns, such as an MCP Apps host relaying for a view: call the server's tools and read its resources.
 *
 * @category Types of generated clients
 */
export type SessionClient<S extends Server> = Tools<S> & { readonly tools: Pick<Protocol<S>["tools"], "call" | "prepare">; readonly resources: { readonly [U in keyof S["resources"]]: Pick<Protocol<S>["resources"][U], "read"> } };

/**
 * The `apps` of a generated `#holon-sh` module: one client for each app that `server.json` requires.
 *
 * A call made while the app answers a request carries that request's caller: the called app sees the same person, and this
 * app as its `caller`. That lasts until the request ends, and no longer than its identity, which Holon issues for five
 * minutes. After that, and outside a request, such as on a timer, a call throws unless it says whom it is for, with
 * `withSubject`.
 *
 * @category Calling other apps
 */
export type HolonApps<Apps> = Apps & {
  /**
   * The same clients, calling for a person who need not be there, once they have allowed it. `subject` is the
   * `principal.subject` that the app read from an earlier request of theirs. Never take it from an argument.
   *
   * ```ts
   * for (const subject of subscribers) await apps.withSubject(subject).crm.list_accounts();
   * ```
   *
   * `actor` names another app to make the call for, one that lets this app act for it with `mayAct` in its `server.json`.
   *
   * With no argument, they call as this app itself, for nobody: outside a request, such as to watch or subscribe in the
   * background, and inside one, for an answer that is the same for everyone or work that goes on after the request.
   */
  readonly withSubject: { (): Apps; (subject: string, options?: { actor?: string }): Apps };
};
