// Compile-time type contract tests (verified by `npm run typecheck` and `--exactOptionalPropertyTypes`).
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  App,
  ask,
  fn,
  type Confirmed,
  type Context,
  type Format,
  type Integer,
  type Json,
  type Maximum,
  type Minimum,
} from "holon-sh/app";
import type { Sent, TestApp } from "holon-sh/testing";
import { temporary } from "./helpers.ts";

interface Order {
  id: string;
  item: string;
  placedAt: Date;
  totalCents: number & Integer & Minimum<0>;
}

function greet({ name }: { name: string }): string {
  return `Hi ${name}`;
}
function count(): { n: number } {
  return { n: 1 };
}
function mine({ limit = 10 }: { limit?: number } = {}, _ctx: Context): { orders: Order[] } {
  void limit;
  return { orders: [] };
}
function update({ id }: { id: string }): { id: string } {
  return { id };
}
function remove({ id }: { id: string }, { value: order }: Confirmed<Order>): { removed: string } {
  return { removed: order.id || id };
}
function purgeAll(_ctx: Confirmed): { purged: boolean } {
  return { purged: true };
}
function wipe({ id }: { id: string }): { wiped: string } {
  return { wiped: id };
}
function noop(): void {
  return;
}

// 1. Direct calls to confirmed functions with plain Context or forged object fail to compile.
export function directCallChecks(ctx: Context) {
  // @ts-expect-error Context is not assignable to Confirmed<Order>
  remove({ id: "1" }, ctx);
  // @ts-expect-error Cannot forge Confirmed<Order> (unexported unique symbol)
  remove({ id: "1" }, { ...ctx, value: { id: "1", item: "x", placedAt: new Date(), totalCents: 1 } });

  const wrappedRemove = fn.destructive(remove, {
    confirm: ({ id }) => ask(`Remove ${id}?`, { id, item: "x", placedAt: new Date(), totalCents: 1 }),
  });
  // @ts-expect-error Wrapped confirmed function also refuses plain Context
  wrappedRemove({ id: "1" }, ctx);
}

// 2. fn.read / fn.write / fn.destructive option & confirmation contracts.
export function fnContractChecks() {
  // @ts-expect-error fn.read cannot wrap a Confirmed function
  fn.read(remove);
  // @ts-expect-error fn.read cannot accept confirm
  fn.read(count, { confirm: () => ask("?") });
  // @ts-expect-error fn.read cannot accept idempotent
  fn.read(count, { idempotent: true });
  // @ts-expect-error content is forbidden on string-returning function
  fn.read(greet, { content: (s: string) => s });
  // @ts-expect-error content is forbidden on void-returning function
  fn.write(noop, { content: () => "x" });

  // @ts-expect-error fn.write on Confirmed<Order> requires confirm option
  fn.write(remove);
  // @ts-expect-error fn.write on non-Confirmed function cannot pass confirm callback
  fn.write(update, { confirm: () => ask("Sure?") });

  // @ts-expect-error fn.destructive requires options with confirm
  fn.destructive(wipe);
  // @ts-expect-error fn.destructive without Confirmed requires confirm: false (not omitted)
  fn.destructive(wipe, { idempotent: true });
  // @ts-expect-error fn.destructive without Confirmed cannot pass a confirm callback
  fn.destructive(wipe, { confirm: ({ id }) => ask(`Wipe ${id}?`) });
  // @ts-expect-error fn.destructive with Confirmed<Order> cannot pass confirm: false
  fn.destructive(remove, { confirm: false });
  // @ts-expect-error fn.destructive with Confirmed<Order> must return Prompt<Order>, not plain string
  fn.destructive(remove, { confirm: ({ id }) => `Remove ${id}?` });
  // @ts-expect-error fn.destructive with Confirmed<Order> must return matching payload type
  fn.destructive(remove, { confirm: ({ id }) => ask(`Remove ${id}?`, 123) });

  // Valid void-Confirmed accepts either string or ask(question)
  fn.destructive(purgeAll, { confirm: () => "Purge all?" });
  fn.destructive(purgeAll, { confirm: () => ask("Purge all?") });

  // Content callback receives wire-projected output (`Date` mapped to `string`).
  fn.read(mine, {
    content: ({ orders }) => {
      const iso: string = orders[0]?.placedAt ?? "";
      // @ts-expect-error placedAt is a wire ISO string, not a Date instance
      void orders[0]?.placedAt.toISOString();
      return iso;
    },
  });

  // Standard Schema overload rejects non-matching run return / confirm
  const Win = z.strictObject({ id: z.string() });
  fn.write({
    input: Win,
    run({ id }): { id: string } {
      return { id };
    },
  });
  // @ts-expect-error confirm is required on destructive Standard Schema spec
  fn.destructive({
    input: Win,
    run({ id }): { id: string } {
      return { id };
    },
  });
  // @ts-expect-error clone is forbidden on unconfirmed Standard Schema write
  fn.write({
    input: Win,
    clone: (x: { id: string }) => ({ ...x }),
    run({ id }): { id: string } {
      return { id };
    },
  });
  fn.destructive({
    input: Win,
    // @ts-expect-error clone is forbidden on unconfirmed destructive Standard Schema spec
    confirm: false,
    clone: (x: { id: string }) => ({ ...x }),
    run({ id }): { id: string } {
      return { id };
    },
  });
  // Valid confirmed Standard Schema write accepts clone(input)
  fn.write({
    input: Win,
    clone: ({ id }) => ({ id }),
    confirm: ({ id }) => ask(`Update ${id}?`),
    run({ id }, _ctx: Confirmed): { id: string } {
      return { id };
    },
  });
}

// 3. Bare functions and non-fn helpers cannot be registered in new App or fn.register.
export function registrationChecks(server: McpServer) {
  const nsWithHelper = { ok: fn.read(count), helper: greet };
  void (() =>
    new App({
      name: "bad",
      version: "1",
      description: "bad",
      functions: {
        // @ts-expect-error bare function is not assignable to AnyHolonFn
        count,
      },
    }));

  void (() =>
    new App({
      name: "bad2",
      version: "1",
      description: "bad2",
      // @ts-expect-error namespace containing unwrapped helper fails compile-time check
      functions: { ...nsWithHelper },
    }));

  void (() =>
    fn.register(server, {
      // @ts-expect-error bare function is not assignable to AnyHolonFn
      greet,
    }));
}

// 4. Constraint types, Sent<T>, and TestApp optional inputs.
// @ts-expect-error "emial" is not a valid StringFormat
type _BadFormat = string & Format<"emial">;
type PositiveCents = number & Integer & Minimum<0> & Minimum<1> & Maximum<10_000>;
type OrderId = string & { readonly __brand: "OrderId" };

const _literalOk: PositiveCents = 250;
const _sentNum: number = 0 as Sent<PositiveCents>;
const _sentStr: string = "" as Sent<OrderId>;
const _sentDate: string = "" as Sent<Date>;
const _sentTrue: true = true as Sent<true>;
const _sentFalse: false = false as Sent<false>;
const _sentLit: "ok" = "ok" as Sent<"ok">;
const _sentJson: Json = { a: [1, "x", null, true] } as Sent<Json>;

export function testClientChecks(
  client: TestApp<{
    greet: ReturnType<typeof fn.read<typeof greet>>;
    count: ReturnType<typeof fn.read<typeof count>>;
    mine: ReturnType<typeof fn.read<typeof mine>>;
  }>,
) {
  void client.functions.count();
  void client.functions.mine();
  void client.functions.mine({ limit: 5 });
  void client.functions.greet({ name: "Ada" });
  // @ts-expect-error greet requires { name: string }
  void client.functions.greet();
  // @ts-expect-error greet requires { name: string }
  void client.functions.greet({});
}

void [_literalOk, _sentNum, _sentStr, _sentDate, _sentTrue, _sentFalse, _sentLit, _sentJson];

test("constraint types and App/fn types compile cleanly under --strict --exactOptionalPropertyTypes", t => {
  const dir = temporary(t);
  const appTypes = join(import.meta.dirname, "..", "packages", "node", "dist", "app.d.ts");
  const testingTypes = join(import.meta.dirname, "..", "packages", "node", "dist", "testing.d.ts");
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "es2024",
        lib: ["es2024", "esnext.disposable"],
        module: "nodenext",
        strict: true,
        exactOptionalPropertyTypes: true,
        noEmit: true,
        skipLibCheck: true,
        paths: {
          "holon-sh/app": [appTypes],
          "holon-sh/testing": [testingTypes],
        },
      },
      include: ["check.ts"],
    }),
  );
  writeFileSync(
    join(dir, "check.ts"),
    `
import { App, ask, fn, type Confirmed, type Format, type Integer, type Maximum, type Minimum } from "holon-sh/app";
import { testApp, type Sent } from "holon-sh/testing";

type Cents = number & Integer & Minimum<0>;
type PositiveCents = Cents & Minimum<1> & Maximum<10_000>;
type Email = string & Format<"email">;

/** Charge. */
function charge({ amount, email }: { amount: PositiveCents; email?: Email }, _ctx: Confirmed<string>): { charged: PositiveCents; at: Date; ok: true } {
  void email;
  return { charged: amount, at: new Date(), ok: true };
}

const app = new App({
  name: "eopt",
  version: "0.1.0",
  description: "exactOptionalPropertyTypes check",
  functions: {
    charge: fn.destructive(charge, { confirm: ({ amount }) => ask(\`Charge \${amount}?\`, "tok") }),
  },
});

export async function run() {
  await using client = await testApp(app);
  const res = await client.functions.charge({ amount: 500, email: "a@b.com" }, { confirm: "Charge 500?" });
  const charged: number = res.charged;
  const at: string = res.at;
  const ok: true = res.ok;
  const checkSent: number = 1 as Sent<PositiveCents>;
  return { charged, at, ok, checkSent };
}
`,
  );

  const tscBin = join(import.meta.dirname, "..", "node_modules", ".bin", "tsc");
  execFileSync(tscBin, ["-p", join(dir, "tsconfig.json")], { stdio: "pipe" });
  assert.ok(true);
});
