import { App, ask, context, inputRequired, newTaskId, type Accept, type Binding, type Format, type Integer, type Json, type Maximum, type MaxSize, type Minimum, type Sent, type TaskId, type TaskState } from "holon-sh";
import { testApp } from "holon-sh/testing";

interface Order {
  id: string & { readonly __brand: "OrderId" };
  placedAt: Date;
  totalCents: number & Integer & Minimum<0>;
}

const greet = ({ name }: { name: string; email?: string & Format<"email"> }): string => name;
const count = (): { n: number } => ({ n: 1 });
const mine = (_: { limit?: number & Integer & Maximum<50> } = {}): { orders: Order[] } => ({ orders: [] });
const remove = ({ id }: { id: string }): { ok: true; removed: string } => ({ ok: true, removed: id });
const purge = (): void => {};
const app = new App({ name: "com.example/orders", version: "0.1.0", description: "Customer orders" });

declare const order: Order;

// @ts-expect-error
app.fn.read(count, { confirm: () => "Sure?" });
// @ts-expect-error
app.fn.read(count, { idempotent: true });
// @ts-expect-error
app.fn.read(greet, { content: (text: string) => text });
// @ts-expect-error
app.fn.read(count, { destructive: false });
// @ts-expect-error
app.fn.read((): File => new File([], "a.txt"), { content: () => "Exported." });
// @ts-expect-error
app.fn.read(count, { now: () => null });
// @ts-expect-error
app.fn.write(remove, { confirm: () => {} });
// @ts-expect-error
app.event({ now: () => new Date(), poll: () => [] });
// @ts-expect-error
export type Misspelled = string & Format<"emial">;

const greeting = app.fn.read(greet);
export const attach = app.fn.write(
  async ({ receipt }: { receipt: File & Accept<"image/*" | ".pdf"> & MaxSize<5_000_000> }): Promise<void> => {
    void await receipt.bytes();
    void context().owner;
  },
  { destructive: false },
);
export const placed = app.event({
  now: async ({ store }: { store: string }): Promise<string | null> => (context().principal ? store : null),
  poll: async ({ store }, since): Promise<{ id: string; store: string }[]> => [{ id: since ?? "1", store }],
});
export const pollTyped = app.event({
  now: () => null,
  poll: ({ store }: { store: string }, since: string | null): { id: string; store: string }[] => [{ id: since ?? "1", store }],
});
export const explicitEvent = app.event<{ store: string }, { id: string; store: string }>({
  now: () => null,
  poll: ({ store }, since) => [{ id: since ?? "1", store }],
});
export const ticked = app.event({
  now: async (): Promise<number | null> => null,
  poll: async (since): Promise<{ id: number }[]> => [{ id: Number(since ?? 0) }],
});
export const binding = app.fn.write((): Binding => ({ env: { DATABASE_URL: "postgres://db" }, egress: [{ host: "db", ports: [5432] }] }));
interface Run { run_id: TaskId; workflow: string; state: TaskState; region?: string | null }
declare const save: (run: Run) => Promise<void>;
declare const find: (id: TaskId) => Promise<Run | null>;
const get_run = app.fn.read(({ run_id }: { run_id: TaskId }): Promise<Run | null> => find(run_id));
const begin = async ({ workflow }: { workflow: string }): Promise<Run> => ({ run_id: newTaskId(), workflow, state: inputRequired("Ship it?", { update: "ship" }) });
const running = app.task(app.fn.write(begin, { destructive: false, confirm: ({ workflow }) => `Run ${workflow}?` }), { get: get_run });
const shipping = running.update((run, { yes }: { yes: boolean }) => save({ ...run, workflow: run.state.question, state: { status: yes ? "completed" : "cancelled" } }));
const stopping = running.cancel(run => save({ ...run, state: { status: "cancelled" } }));
const reporting = running.result(({ workflow }): { placedAt: Date } => ({ placedAt: new Date(workflow) }));
export const updates: { "~holon.fn": { input: { run_id: TaskId; question_id: string; question: string; yes: boolean }; effect: "write" } } = shipping;
export const cancels: { "~holon.fn": { input: { run_id: TaskId }; effect: "write" } } = stopping;
export const reads: { "~holon.fn": { input: { run_id: TaskId }; output: { placedAt: Date }; effect: "read" } } = reporting;
running.update((run, { region }: { region: "eu" | "us" | null }) => save({ ...run, region }));
// @ts-expect-error
running({ workflow: "deploy" });
// @ts-expect-error
export const handMade: Run = { run_id: "run-1", workflow: "deploy", state: { status: "completed" } };
// @ts-expect-error
export const unnamed: TaskState = { status: "input_required", question: "Ship it?" };
// @ts-expect-error
export const twice: TaskState = { status: "input_required", id: "1", question: "Sign it.", url: "https://sign.example/1", update: "sign" };
// @ts-expect-error
inputRequired("Sign it.", { url: "https://sign.example/1", update: "sign" });
// @ts-expect-error
app.task(app.fn(begin), { get: app.fn.read((_: { run_id: string }): Promise<Run | null> => find(newTaskId())) });
// @ts-expect-error
app.task(app.fn(begin), { get: app.fn.read((): Promise<Run | null> => find(newTaskId())) });
// @ts-expect-error
app.task(app.fn(begin), { get: app.fn.read((_: { run_id: TaskId; org_id: TaskId }): Promise<Run | null> => find(newTaskId())) });
// @ts-expect-error
app.task(app.fn(begin), { get: app.fn(({ run_id }: { run_id: TaskId }): Promise<Run | null> => find(run_id)) });
// @ts-expect-error
app.task(app.fn(begin), { get: app.fn.read(async ({ run_id }: { run_id: TaskId }): Promise<{ run_id: TaskId; workflow: string }> => ({ run_id, workflow: "" })) });
// @ts-expect-error
app.task(app.fn(count), { get: get_run });
// @ts-expect-error
app.task(app.fn(async (_: { workflow: string }): Promise<Run & { queue: string }> => ({ ...await begin(_), queue: "q" })), { get: get_run });
interface Survey { question: TaskId; state: TaskState }
declare const survey: Survey;
const surveying = app.task(app.fn((): Survey => survey), { get: app.fn.read((_: { question: TaskId }): Survey => survey) });
// @ts-expect-error
surveying.update((_, answer: { yes: boolean }) => void answer);
// @ts-expect-error
running.update(run => save(run));
// @ts-expect-error
running.update((run, _: { size: number }) => save(run));
// @ts-expect-error
running.update((run, _: { yes?: boolean }) => save(run));
// @ts-expect-error
running.update((run, _: { a: boolean; b: boolean }) => save(run));
// @ts-expect-error
running.update((run, _: { a: boolean } | { b: boolean }) => save(run));
// @ts-expect-error
running.update((run, _: { question: string | null }) => save(run));
// @ts-expect-error
running.update((run, _: { run_id: TaskId | null }) => save(run));
// @ts-expect-error
running.update((run, { yes }: { yes: boolean }) => ({ ...run, workflow: String(yes) }));
running.update((run, _: { yes: boolean }) => {
  // @ts-expect-error
  run.state = { status: "completed" };
});
app.changed();
const mining = app.fn.read(mine, { content: ({ orders: [first] }) => first?.placedAt.slice(0, 10) ?? "none" });
const removing = app.fn.write(remove, { confirm: ({ id }) => (context().principal ? ask(`Remove ${id} of ${context().principal!.subject}?`, { typed: id }) : null) });
const purging = app.fn(purge, { title: "Purge", confirm: () => `Purge everything of ${context().principal?.subject}?` });
const renaming = app.fn.write(remove, { title: "Rename", confirm: ({ id }) => `Rename ${id}?`, content: ({ removed }: { removed: string }) => removed });
export const clearing: { "~holon.fn": { effect: "destructive" } } = app.fn(count, { destructive: order.totalCents > 0 });
// @ts-expect-error
export const destroying: { "~holon.fn": { effect: "write" } } = app.fn.write(count, { destructive: order.totalCents > 0 });

const client = await testApp(app);
// @ts-expect-error
await client.call(greet, { name: "Ada" });
await client.call(greeting, { name: "Ada", email: "ada@example.com" });
// @ts-expect-error
await client.call(greeting);
// @ts-expect-error
await client.call(greeting, {});
await client.call(mining, { limit: 5 });
export const { orders }: { orders: { id: string; placedAt: string; totalCents: number }[] } = await client.call(mining);
export const { ok }: { ok: true } = await client.call(removing, { id: "1" }, { confirm: "Remove 1?", typed: "1" });
export const renamed: { ok: true } = await client.call(renaming, { id: "1" }, { confirm: "Rename 1?" });
export const nothing: void = await client.call(purging, {}, { confirm: "Purge everything of ada?" });
const run_id: string = await client.call(running, { workflow: "deploy" }).then(({ run_id }) => run_id);
export const found: { run_id: string; workflow: string } | null = await client.call(get_run, { run_id });
await client.call(shipping, { run_id, question_id: "1", question: "Ship it?", yes: true });
// @ts-expect-error
await client.call(shipping, { run_id, yes: true });
export const { placedAt }: { placedAt: string } = await client.call(reporting, { run_id });
export const json: Json = [1, "x", null, { a: true }] as Sent<Json>;
