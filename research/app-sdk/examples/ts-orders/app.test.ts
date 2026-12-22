import assert from "node:assert/strict";
import test from "node:test";
import { testApp } from "holon-sh/testing";
import app from "./server.ts";

test("the functions, called as their clients call them", async t => {
  const ada = await testApp(app, { principal: { subject: "ada" } });
  const anonymous = await ada.as(null);
  t.after(() => Promise.all([ada.close(), anonymous.close()]));
  assert.deepEqual(await ada.functions.greet({ name: "Ada" }), { result: "Hello, Ada!" });
  // A date is sent as the text of one, and typed so.
  assert.deepEqual(await ada.functions.mine(), { orders: [{ id: "ada-1", item: "tea", placedAt: "2026-12-01T09:00:00.000Z" }] });
  assert.deepEqual(await anonymous.functions.mine(), { orders: [] });
  await assert.rejects(ada.functions.remove({ id: "eve-1" }), /not allowed/);
  await assert.rejects(anonymous.functions.remove({ id: "ada-1" }), /not allowed/);
  // The test says what a person is asked, and the call runs only for an accept of that.
  assert.deepEqual(await ada.functions.remove({ id: "ada-1" }, { confirm: "Remove order ada-1? This cannot be undone." }), { removed: "ada-1" });
  // @ts-expect-error callers are typed by the function's own parameter
  await assert.rejects(ada.functions.greet({ name: 7 }), /Input validation error/);
});
