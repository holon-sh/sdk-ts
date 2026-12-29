import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { temporary } from "./helpers.ts";

const modules = join(import.meta.dirname, "../node_modules");
const declared = `
import type { AppClient, SessionClient } from "holon-sh/runtime";
interface Shop {
  inputs: { placeOrder: { sku: string }; orders: { store: string }; exportOrders: { store?: string } };
  outputs: { placeOrder: { id: number }; orders: { ids: string[] }; exportOrders: { url: string } };
  returns: {};
  resources: {};
  subscriptions: { orderPlaced: { store: string } };
  occurrences: { orderPlaced: { id: number } };
  tasks: { exportOrders: true };
  reads: { orders: true };
}
declare const shop: AppClient<Shop>;
declare const hosted: SessionClient<Shop>;
`;

test("the compiler's errors name a client and its functions, and do not print their structure", t => {
  const placeOrder = "AppFunction<{ sku: string; }, { id: number; }>";
  const cases: [line: string, printed: string][] = [
    [`shop.placeOrder.start({ sku: "mug" });`, `error TS2339: Property 'start' does not exist on type '${placeOrder}'.`],
    ["shop.orders.start();", "error TS2339: Property 'start' does not exist on type 'AppFunction<{ store: string; }, { ids: string[]; }> & Watchable<{ store: string; }, { ids: string[]; }>'."],
    ["shop.exportOrders.watch();", "error TS2339: Property 'watch' does not exist on type 'AppFunction<{ store?: string | undefined; }, { url: string; }> & Startable<{ store?: string | undefined; }, { url: string; }>'."],
    ["shop.orderPlaced.poll();", "error TS2339: Property 'poll' does not exist on type 'EventSource<{ store: string; }, { id: number; }>'."],
    [`hosted.placeOrder.start({ sku: "mug" });`, `error TS2339: Property 'start' does not exist on type '${placeOrder}'.`],
    ["shop.placeOrder satisfies number;", `error TS1360: Type '${placeOrder}' does not satisfy the expected type 'number'.`],
    ["shop.nope;", "error TS2339: Property 'nope' does not exist on type 'AppClient<Shop>'."],
  ];
  const root = temporary(t);
  symlinkSync(modules, join(root, "node_modules"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "es2024", module: "nodenext", types: ["node"], strict: true, noEmit: true }, files: ["calls.ts"] }));
  writeFileSync(join(root, "calls.ts"), declared + cases.map(([line]) => line).join("\n"));
  const { stdout } = spawnSync(process.execPath, [join(modules, "typescript/bin/tsc"), "--pretty", "false"], { cwd: root, encoding: "utf8" });
  assert.deepEqual(stdout.trim().split("\n").map(line => line.replace(/^calls\.ts\(\d+,\d+\): /, "")), cases.map(([, printed]) => printed));
});
