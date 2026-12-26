import { App, ask, type Cursor, type Format, type Integer, type Json, type Maximum, type Minimum, type Sent } from "holon-sh/app";
import type { Binding } from "holon-sh/binding";
import type { Context } from "holon-sh/context";
import type { File } from "holon-sh/files";
import { task, type TaskState } from "holon-sh/tasks";
import { testApp } from "holon-sh/testing";

interface Order {
  id: string & { readonly __brand: "OrderId" };
  placedAt: Date;
  totalCents: number & Integer & Minimum<0>;
}

const greet = ({ name }: { name: string; email?: string & Format<"email"> }): string => name;
const count = (): { n: number } => ({ n: 1 });
const mine = (_: { limit?: number & Integer & Maximum<50> } = {}, _ctx: Context): { orders: Order[] } => ({ orders: [] });
const remove = ({ id }: { id: string }, _ctx: Context): { ok: true; removed: string } => ({ ok: true, removed: id });
const purge = (_ctx: Context): void => {};
const since = (_: { store: string; since?: Cursor }): { orders: Order[] } => ({ orders: [] });
const begin = async ({ id }: { id: string }): Promise<string> => id;
const get = async (_: string, { principal }: Context): Promise<TaskState<Order> | null> => (principal ? { status: "completed", value: order } : null);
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
app.fn.read((): File => new Blob(), { content: () => "Exported." });
// @ts-expect-error
app.fn.read(mine, { now: () => null });
// @ts-expect-error
app.fn.read(since, { now: () => new Date() });
// @ts-expect-error
app.fn.read(since, { now: ({ since }) => since });
// @ts-expect-error
app.fn.write(since, { now: () => null });
// @ts-expect-error
app.fn(remove, { confirm: () => {} });
// @ts-expect-error
task(begin, { get });
// @ts-expect-error
task(app.fn.write(count), { get });
// @ts-expect-error
task(app.fn.write(begin), { get: () => ({ status: "done" }) });
// @ts-expect-error
task(app.fn.write(begin), { cancel: () => {} });
// @ts-expect-error
export type Misspelled = string & Format<"emial">;

const greeting = app.fn.read(greet);
export const placing = app.fn.read(since, { now: async ({ store }, { principal }) => (principal ? store : null) });
export const exporting = task(app.fn.write(begin, { destructive: false }), { get, content: ({ placedAt }) => placedAt.slice(0, 10) });
export const binding = app.fn.write((): Binding => ({ env: { DATABASE_URL: "postgres://db" }, egress: [{ host: "db", ports: [5432] }] }));
export const asking = task(app.fn.read(begin), { get: (): TaskState<void> => ({ status: "cancelled" }), cancel: async (id, { principal }) => void [id.trim(), principal] });
export const confirming = task(app.fn.write(begin, { confirm: ({ id }) => `Export ${id}?` }), { get });
app.changed();
const mining = app.fn.read(mine, { content: ({ orders: [first] }) => first?.placedAt.slice(0, 10) ?? "none" });
const removing = app.fn(remove, { confirm: ({ id }, { principal }) => (principal ? ask(`Remove ${id} of ${principal.subject}?`, { typed: id }) : null) });
const purging = app.fn.write(purge, { title: "Purge", confirm: ({ principal }) => `Purge everything of ${principal?.subject}?` });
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
export const json: Json = [1, "x", null, { a: true }] as Sent<Json>;
