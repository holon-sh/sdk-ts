import assert from "node:assert/strict";
import test from "node:test";
import { testApp } from "holon-sh/testing";
import app from "./server.ts";

test("orders", async t => {
  const ada = await testApp(app, { principal: { subject: "ada" } });
  t.after(() => Promise.all([ada.close(), app.close()]));
  assert.equal(await ada.functions.greet({ name: "Ada" }), "Hello, Ada!");
  assert.equal(await ada.functions.count(), 2);
  assert.deepEqual((await ada.functions.mine()).map(({ id }) => id), ["ada-1"]);
  await assert.rejects(ada.functions.remove({ id: "eve-1" }), /You have no order eve-1/);
  await assert.rejects(ada.functions.remove({ id: "ada-1" }), /Cancel the order for a lamp/);
  assert.deepEqual(await ada.functions.remove({ id: "ada-1" }, { elicit: () => ({ action: "accept" }) }), { removed: "ada-1" });
});
