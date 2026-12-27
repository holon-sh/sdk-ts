import { App, ask, context, type Accept, type Binding, type Format, type Integer, type Json, type Maximum, type MaxSize, type Minimum, type Sent, type TaskState } from "holon-sh";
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
const begin = async ({ id }: { id: string }): Promise<string> => id;
const getStatus = async (_: string): Promise<TaskState<Order> | null> => (context().principal ? { status: "completed", value: order } : null);
const app = new App({ name: "com.example/orders", version: "0.1.0", description: "Customer orders" });

declare const order: Order;

// @ts-expect-error
app.fn(remove);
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
app.task.read({ start: begin, status: getStatus, destructive: false });
// @ts-expect-error
app.task.read({ start: begin, status: getStatus, confirm: () => "Sure?" });
// @ts-expect-error
app.task.write({ start: count, status: getStatus });
// @ts-expect-error
app.task.write({ start: begin, status: () => ({ status: "done" }) });
// @ts-expect-error
app.task.write({ start: begin, cancel: () => {} });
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
export const exporting = app.task.write({
  destructive: false,
  start: begin,
  status: getStatus,
  cancel: async (id) => { void id.trim(); },
  content: ({ placedAt }) => placedAt.slice(0, 10),
});
export const binding = app.fn.write((): Binding => ({ env: { DATABASE_URL: "postgres://db" }, egress: [{ host: "db", ports: [5432] }] }));
export const asking = app.task.read({
  start: begin,
  status: (): TaskState<void> => ({ status: "cancelled" }),
  cancel: async (id) => { void id.trim(); },
});
export const confirming = app.task.write({
  start: begin,
  status: getStatus,
  confirm: ({ id }) => `Export ${id}?`,
});
// @ts-expect-error
confirming({ id: "1" });
export const directOrder: Promise<Order> = exporting({ id: "1" });
export const startedId: Promise<string> = exporting.start({ id: "1" });
export const directState: Promise<TaskState<Order> | null> = exporting.status("1");
app.changed();
const mining = app.fn.read(mine, { content: ({ orders: [first] }) => first?.placedAt.slice(0, 10) ?? "none" });
const removing = app.fn.write(remove, { confirm: ({ id }) => (context().principal ? ask(`Remove ${id} of ${context().principal!.subject}?`, { typed: id }) : null) });
const purging = app.fn.write(purge, { title: "Purge", confirm: () => `Purge everything of ${context().principal?.subject}?` });
const renaming = app.fn.write(remove, { title: "Rename", confirm: ({ id }) => `Rename ${id}?`, content: ({ removed }: { removed: string }) => removed });
export const clearing: { "~holon.fn": { effect: "destructive" } } = app.fn.write(count, { destructive: order.totalCents > 0 });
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
export const exported: { id: string; placedAt: string; totalCents: number } = await client.call(exporting, { id: "1" });
export const json: Json = [1, "x", null, { a: true }] as Sent<Json>;
