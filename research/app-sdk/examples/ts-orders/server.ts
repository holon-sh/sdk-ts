import { defineApp, destructive, read, ToolError, type Context } from "holon-sh/app";
import { orders, type Order } from "./orders.ts";

/** Greet someone by name. */
function greet({ name }: { /** Who to greet. */ name: string }): { result: string } {
  return { result: `Hello, ${name}!` };
}

/** List the caller's own orders. */
const mine = read(({ principal }: Context): { orders: Order[] } => ({ orders: principal ? orders.of(principal) : [] }));

/** Remove one of the caller's orders. */
const remove = destructive(
  async ({ id }: { /** The order's id. */ id: string }, { signal }: Context): Promise<{ removed: string }> => {
    if (!(await orders.remove(id, { signal }))) throw new ToolError(`There is no order ${id}.`, { data: { code: "not_found" } });
    return { removed: id };
  },
  {
    authorize: ({ id }, { principal }) => principal !== null && orders.isOwner(id, principal),
    confirm: ({ id }) => `Remove order ${id}? This cannot be undone.`,
  },
);

export default defineApp(import.meta, { name: "com.example/orders", version: "0.1.0", description: "The orders app" }, { greet, mine, remove });
