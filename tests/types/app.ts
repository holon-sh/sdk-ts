import { App, ask, fn, type Confirmed, type Context, type Format, type Integer, type Json, type Maximum, type Minimum, type Sent } from "holon-sh/app";
import { testApp } from "holon-sh/testing";

interface Order {
  id: string & { readonly __brand: "OrderId" };
  placedAt: Date;
  totalCents: number & Integer & Minimum<0>;
}

const greet = ({ name }: { name: string; email?: string & Format<"email"> }): string => name;
const count = (): { n: number } => ({ n: 1 });
const mine = (_: { limit?: number & Integer & Maximum<50> } = {}, _ctx: Context): { orders: Order[] } => ({ orders: [] });
const remove = ({ id }: { id: string }, { value }: Confirmed<Order>): { ok: true; removed: string } => ({ ok: true, removed: value.id || id });
const purge = (_ctx: Confirmed): void => {};
const about = { name: "com.example/orders", version: "0.1.0", description: "Customer orders" };

declare const order: Order;

// @ts-expect-error
fn.read(remove);
// @ts-expect-error
fn.read(count, { confirm: () => "Sure?" });
// @ts-expect-error
fn.read(count, { idempotent: true });
// @ts-expect-error
fn.read(greet, { content: (text: string) => text });
// @ts-expect-error
fn.write(remove);
// @ts-expect-error
fn.write(count, { confirm: () => "Sure?" });
// @ts-expect-error
fn.destructive(count, { idempotent: true });
// @ts-expect-error
fn.destructive(remove, { confirm: ({ id }) => `Remove ${id}?` });
// @ts-expect-error
fn.destructive(remove, { confirm: ({ id }) => ask(`Remove ${id}?`, 123) });
// @ts-expect-error
export type Misspelled = string & Format<"emial">;

// @ts-expect-error
export const forged: Confirmed<Order> = { ...({} as Context), value: order };

const functions = {
  greet: fn.read(greet),
  count: fn.write(count, { idempotent: true }),
  mine: fn.read(mine, { content: ({ orders: [first] }) => first?.placedAt.slice(0, 10) ?? "none" }),
  remove: fn.destructive(remove, { confirm: ({ id }, { principal }) => ask(`Remove ${id} of ${principal?.subject}?`, order) }),
  purge: fn.write(purge, { confirm: () => "Purge everything?" }),
  wipe: fn.destructive(count, { confirm: false }),
};
// @ts-expect-error
export const bare = new App({ ...about, functions: { ...functions, plain: greet } });
export const fromManifest = new App({ functions });
export const partialManifest = new App({ name: "com.example/orders", functions });
// @ts-expect-error
export const badName = new App({ name: 123, functions });
// @ts-expect-error
export const badDescription = new App({ description: 123, functions });

const { functions: called } = await testApp(new App({ ...about, functions }));
await called.greet({ name: "Ada", email: "ada@example.com" });
// @ts-expect-error
await called.greet();
// @ts-expect-error
await called.greet({});
await called.count();
await called.mine({ limit: 5 });
export const { orders }: { orders: { id: string; placedAt: string; totalCents: number }[] } = await called.mine();
export const { ok }: { ok: true } = await called.remove({ id: "1" }, { confirm: "Remove 1?" });
export const nothing: void = await called.purge({}, { confirm: "Purge everything?" });
export const json: Json = [1, "x", null, { a: true }] as Sent<Json>;
