import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { getCallSites } from "node:util";
import { CLIENT_CAPABILITIES_META_KEY, inputRequired as ask } from "@modelcontextprotocol/server";
import type { CallToolResult, ClientCapabilities, InputRequest, InputResponseView, McpServer, ServerContext } from "@modelcontextprotocol/server";
import { context } from "./context.js";
import type { Effect } from "./holder.js";
import type { HolonFn, Signature } from "./index.js";
import { ToolError, type Constraint } from "./protocol.js";

declare const made: unique symbol;

/**
 * The id of a task, from {@link newTaskId}. Nobody can guess it, and it is of use only to the caller that it was made for:
 * a declared function that takes one refuses it from anyone else.
 *
 * @category Tasks
 */
export type TaskId = string & Constraint<"taskId"> & { readonly [made]: true };

const marked = (random: string, owner: string) => random + createHash("sha256").update(`${random}:${owner}`).digest("hex").slice(0, 16);

/**
 * Makes the id of a new task.
 *
 * @param owner - Whose task it is, as {@link Context.owner} said when they called. Without it, the task is the caller's.
 *
 * @category Tasks
 */
export const newTaskId = (owner: string = context().owner): TaskId => marked(randomBytes(12).toString("hex"), owner) as TaskId;

/** What a job asks a person. {@link inputRequired} makes one. */
interface Asking {
  status: "input_required";
  /** What the person is asked. */
  question: string;
  /** Tells this question from every other one of the job. */
  id: string;
}

/**
 * How the work of a job is. A job has one as its `state`, and is stored with it.
 *
 * With `input_required` it waits for a person. `update` names the function that takes the answer, for a task that has
 * several. `url` is a page where the person does what `question` asks, such as signing in. No function gets an answer then,
 * because the page changes the job. The task needs a `cancel`, which runs when the person says no.
 *
 * {@link inputRequired} makes that state. A `get` that works the state out from another system writes it itself, with a new
 * `id` each time the job asks. Other words, or another `url`, are another question.
 *
 * The `message` of working work says how far it is, and that of failed work why, as a {@link ToolError} does.
 *
 * @category Tasks
 */
export type TaskState =
  | { status: "working"; message?: string }
  | (Asking & { update?: string; url?: never })
  | (Asking & { url: string; update?: never })
  | { status: "completed" }
  | { status: "failed"; message: string }
  | { status: "cancelled" };

/**
 * The {@link TaskState} of a job that waits for a person.
 *
 * @category Types of declarations
 */
export type Waits = Extract<TaskState, { status: "input_required" }>;

/** The name of the `get` that runs. */
export const finding: AsyncLocalStorage<string> = new AsyncLocalStorage();
/** The question that a person said no to, for the function that then cancels the job. */
export const declining: AsyncLocalStorage<Waits> = new AsyncLocalStorage();

/**
 * Makes the state of a job that waits for a person. Call it when the work starts to wait, and store what it returns with
 * the job.
 *
 * ```ts
 * const run = { run_id: newTaskId(), workflow, state: inputRequired("Ship it?") };
 * ```
 *
 * @category Tasks
 */
export function inputRequired(question: string, { update, url }: { update?: string; url?: never } | { url: string | URL; update?: never } = {}): Waits {
  const get = finding.getStore();
  if (get) throw new Error(`${get} asks a new question each time it is called. Keep what inputRequired returns with the job, or give the question an id.`);
  if (getCallSites(3)[2]?.scriptName.startsWith("node:internal/modules/")) throw new Error("A question made as the app loads is one and the same for every job. Make it when the work starts to wait.");
  const asking: Asking = { status: "input_required", question, id: randomBytes(8).toString("hex") };
  return url === undefined ? { ...asking, ...(update !== undefined && { update }) } : { ...asking, url: String(url) };
}

export const keyOf = ({ id, question, url }: Waits): string => createHash("sha256").update(JSON.stringify([id, question, url ?? null])).digest("hex").slice(0, 16);

type Awaitable<T> = T | Promise<T>;
type IsUnion<T, U = T> = [T] extends [never] ? false : T extends unknown ? ([U] extends [T] ? false : true) : never;
export type IsOne<T> = [T] extends [never] ? false : IsUnion<T> extends true ? false : true;

export interface Asked {
  /** The ID of the question, from the job's state. */
  question_id: string;
  /** The question, word for word. A person answers it, not you. */
  question: string;
}

type Answers<F extends (...args: never[]) => unknown, Id, A = Parameters<F>[1]> =
  Parameters<F>["length"] extends 2
    ? [A] extends [never] ? unknown
    : [IsOne<A>, IsOne<keyof A>] extends [true, true]
      ? keyof Id extends keyof Asked ? "the id of the job needs another name, which the question has"
      : keyof A extends keyof (Id & Asked) ? "the function already takes something of that name"
      : [A[keyof A]] extends [boolean] ? unknown
      : null extends A[keyof A] ? unknown
      : "an answer is a boolean, or a type or null, which it is when the person declines"
    : "take one named answer"
    : "take the job and the answer";

/**
 * What {@link App.task} adds to the function that starts a task: ways to declare the functions that belong to it. Each gets
 * the job as `get` returned it a moment ago. Another call may have changed it since, so save only where its `state` is still
 * the same. Callers reach each as a function of its own too, which takes the job's id.
 *
 * @category Types of declarations
 */
export interface TaskFn<Job, Id, E extends Effect = Effect> {
  /**
   * Declares the function that saves a person's answer to {@link inputRequired}. It takes the job and one named answer: a
   * `boolean`, or a type or `null`, which it is when the person declines. Where the client can show a form, the person
   * fills in the answer, and the agent can't. A task may have several, for questions of several kinds.
   */
  update<F extends (job: Readonly<Job> & { readonly state: Waits }, answer: never) => Awaitable<void>>(run: F & Answers<F, Id>): F & HolonFn<Id & Asked & Parameters<F>[1], string, E>;
  /** Declares the function that stops the work of a job. It runs only for a job that has not ended. */
  cancel<F extends (job: Readonly<Job>) => Awaitable<void>>(run: F): F & HolonFn<Id, string, E>;
  /** Declares the function that returns what a completed job made, where that is not the job itself. */
  result<F extends (job: Readonly<Job>) => unknown>(run: F): F & HolonFn<Id, F extends (...args: never[]) => infer R ? Awaited<R> : never, "read">;
}

/** A tool that an app offers. */
export interface Offered {
  readonly name: string;
  readonly signature: Signature;
  /** The kind of job that it starts, for a task. */
  readonly jobs?: Jobs;
  /** What its callers get for what the function returned. */
  render(returned: unknown): Promise<CallToolResult>;
  /** Calls it as a client does, but throws what stops it. */
  call(input: unknown, raw: ServerContext): Promise<CallToolResult>;
  register(server: McpServer): void;
}

export type Job = { state: TaskState } & Record<string, unknown>;

/** The caller has no such job. */
export class NoJob extends ToolError {}
/** The job is no longer where its caller believed it to be. */
export class MovedOn extends ToolError {}

/** Refuses the id of a task that was made for someone else. */
export function checkTaskId(id: string): void {
  if (id !== marked(id.slice(0, 24), context().owner)) throw new NoJob("You have none with this id.");
}

/** A kind of job: the read that finds one by its id, and the functions that belong to its tasks. */
export class Jobs {
  readonly updates: Map<string, Offered> = new Map();
  cancel?: Offered;
  result?: Offered;

  readonly get: string;
  readonly id: string;
  readonly #read: (input: Record<string, string>) => Promise<Job>;

  constructor(get: string, id: string, read: (input: Record<string, string>) => Promise<Job>) {
    [this.get, this.id, this.#read] = [get, id, read];
  }

  /** The caller's job with an id, and how it is. */
  async find(id: string): Promise<{ job: Job; state: TaskState }> {
    checkTaskId(id);
    const job = await this.#read({ [this.id]: id });
    return { job, state: this.stateOf(job) };
  }

  /** The job, if it still waits for `update` to take the answer to this question. */
  async asked(update: string, { question_id, question, ...ref }: Asked): Promise<Job> {
    const { job, state } = await this.find((ref as Record<string, string>)[this.id]!);
    if (state.status !== "input_required" || state.url !== undefined) throw new MovedOn("It waits for no answer.");
    if (this.updateFor(state).name !== update || state.id !== question_id || state.question !== question) throw new MovedOn(`It asks another question now. Look at it with ${this.get}.`);
    return job;
  }

  /** How a job is, once it is clear who takes the answer if it waits for one. */
  stateOf({ state }: Job): TaskState {
    if (state.status !== "input_required") return state;
    if (state.url === undefined) this.updateFor(state);
    else if (!URL.canParse(state.url)) throw new Error(`${JSON.stringify(state.question)} has the url ${JSON.stringify(state.url)}, which is not valid`);
    else if (!this.cancel) throw new Error(`${JSON.stringify(state.question)} has a url, and nothing runs when the person says no: the task needs a cancel`);
    return state;
  }

  updateFor({ question, update }: Waits): Offered {
    const [only, ...others] = this.updates.values();
    const found = update === undefined && !others.length ? only : this.updates.get(update ?? "");
    if (!found) throw new Error(`${JSON.stringify(question)} names ${update} as its update, and the task has ${JSON.stringify([...this.updates.keys()])}`);
    return found;
  }

  asks(state: Waits): InputRequest {
    const { question: message, url } = state;
    return url === undefined ? ask.elicit({ message, requestedSchema: this.updateFor(state).signature.answer!.form }) : ask.elicitUrl({ message, url });
  }

  /** What a client reads that can't show its person what a job asks. */
  waits(state: TaskState): string | undefined {
    if (state.status !== "input_required") return undefined;
    if (state.url !== undefined) return `It waits for a person: ${state.question} They do that at ${state.url}`;
    return `It waits for a person's answer: ${state.question} Ask them, then call ${this.updateFor(state).name}.`;
  }

  told(job: Job, result: CallToolResult): CallToolResult {
    const waits = this.waits(this.stateOf(job));
    return waits ? { ...result, content: [...result.content, { type: "text", text: waits }] } : result;
  }

  get taken(): string {
    return `Taken. Look at how it goes on with ${this.get}.`;
  }
}

/** The argument that a person's answer to a form makes, or nothing if they dismissed it. */
export function answered({ name, form, whole }: NonNullable<Signature["answer"]>, { action, content = {} }: Extract<InputResponseView, { kind: "elicit" }>): Record<string, unknown> | undefined {
  if (action === "cancel") return undefined;
  if (!Object.keys(form.properties).length) return { [name]: action === "accept" };
  if (action === "decline") return { [name]: null };
  const value = whole ? content : content[name];
  return value == null ? {} : { [name]: value };
}

/** Whether a client can show its person a form, or open a url for them. */
export function shows(mode: "form" | "url", { mcpReq }: ServerContext, { server }: McpServer): boolean {
  const envelope: { [CLIENT_CAPABILITIES_META_KEY]?: ClientCapabilities } | undefined = mcpReq.envelope;
  const { elicitation } = ((server.getNegotiatedProtocolVersion() ?? "") < "2026-07-28" ? server.getClientCapabilities() : envelope?.[CLIENT_CAPABILITIES_META_KEY]) ?? {};
  return Boolean(elicitation && (mode === "url" ? elicitation.url : elicitation.form || !elicitation.url));
}
