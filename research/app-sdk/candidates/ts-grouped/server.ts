import { defineApp, ToolError, type Context } from "holon-sh/app";
import { orders, type Order } from "./orders.ts";

/** Greet someone by name. */
function greet({ name }: { /** Who to greet. */ name: string }): string {
  return `Hello, ${name}!`;
}

/** Count the open orders. */
function count(): number {
  return orders.open();
}

/** List the caller's orders. */
function mine({ principal }: Context): Order[] {
  return ["ada-1", "eve-1"].map(orders.get).filter(order => order !== undefined).filter(({ owner }) => owner === principal?.subject);
}

/** Remove one of the caller's orders. */
async function remove({ id }: { /** The order's id. */ id: string }, { principal, signal }: Context): Promise<{ removed: string }> {
  own(id, principal);
  await orders.remove(id, { signal });
  return { removed: id };
}

function own(id: string, principal: Context["principal"]): Order {
  const order = orders.get(id);
  if (!order || order.owner !== principal?.subject) throw new ToolError(`You have no order ${id}.`, { data: { code: "not_found" } });
  return order;
}

export default defineApp(import.meta, { name: "com.example/orders", version: "0.1.0", description: "The orders app" }, {
  read: { greet, count, mine },
  destructive: { remove },
  confirm: { remove: ({ id }, { principal }) => `Cancel the order for ${own(id, principal).item}? This cannot be undone.` },
  page: ["greet"],
}, { dist: "./dist/" });
