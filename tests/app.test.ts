import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { acceptedContent, createMcpHandler, createRequestStateCodec, fromJsonSchema, inputRequired, McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { bind, destructive, read, ToolError, write, type Context, type Signatures } from "holon-sh/app";
import { createPage } from "holon-sh/page";
import { bindApps, ToolCallError } from "holon-sh/runtime";
import { load } from "holon-sh/serve";
import { testApp } from "holon-sh/testing";
import { z } from "zod";
import { temporary } from "./helpers.ts";

const manifest = { name: "com.example/orders", version: "0.1.0", description: "The orders app" };
const accept = () => ({ action: "accept" as const, content: {} });
const decline = () => ({ action: "decline" as const });
const answer = { confirm: { action: "accept" as const, content: {} } };

// A function's signature, as holon types generate reads it from the function's types and doc comment.
const object = (properties: Record<string, object>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const text = { type: "string" };
const id = { id: { description: "The order's id.", type: "string" } };

const built = (t: test.TestContext, page = "<!doctype html><title>orders</title>") => {
  const root = temporary(t);
  mkdirSync(join(root, "dist/mcp"), { recursive: true });
  mkdirSync(join(root, "dist/web"), { recursive: true });
  if (page) writeFileSync(join(root, "dist/mcp/index.html"), page);
  return pathToFileURL(`${root}/dist/`);
};

const listed = async (handler: { fetch(request: Request): Promise<Response> }) => {
  const client = bindApps({ name: "test", version: "0" }, { app: null }, { app: { endpoint: "http://app.test/mcp", fetch: ((input, init) => handler.fetch(new Request(input, init))) as typeof fetch } }).app;
  try { return await client.listTools(); } finally { await client.close(); }
};

test("an app is the MCP server its functions spell out", async t => {
  const dist = built(t);
  const signatures = { greet: { description: "Greet someone by name.", inputSchema: object({ name: { description: "Who to greet.", ...text } }), outputSchema: object({ result: text }) } };
  const { defineApp } = bind(signatures);
  const functions = { greet: read(({ name }: { name: string }) => ({ result: `Hello, ${name}!` }), { page: true }) };
  const defined = defineApp(manifest, functions, { page: dist });
  const page = createPage(new URL("mcp/index.html", dist));
  const raw = createMcpHandler(() => {
    const server = new McpServer(manifest, { extensions: [page] });
    server.registerTool(
      "greet",
      { description: "Greet someone by name.", inputSchema: fromJsonSchema<{ name: string }>(signatures.greet.inputSchema as never), outputSchema: fromJsonSchema<{ result: string }>(signatures.greet.outputSchema as never), annotations: { readOnlyHint: true }, _meta: page.meta },
      ({ name }) => ({ structuredContent: { result: `Hello, ${name}!` } }),
    );
    return server;
  });
  t.after(() => Promise.all([defined.close(), raw.close()]));
  assert.deepEqual(await listed(defined), await listed(raw));
  assert.equal(defined.frontend?.href, new URL("web/", dist).href);
  const app = await testApp(defined);
  t.after(() => app.close());
  const greeting = await app.functions.greet({ name: "Ada" });
  assert.deepEqual(greeting, { result: "Hello, Ada!" });
  // A declared function is still a function.
  assert.deepEqual(functions.greet({ name: "Ada" }), { result: "Hello, Ada!" });
  // @ts-expect-error a function's callers are typed by its parameter
  await assert.rejects(app.functions.greet({ name: 1 }), ToolCallError);
  // @ts-expect-error and by its result
  void greeting.text;
});

test("a function says what it does, or says nothing", async t => {
  const run = () => "done";
  const names = ["plain", "look", "add", "remove"];
  const { defineApp } = bind(Object.fromEntries(names.map(name => [name, { description: `${name}.`, text: true }])));
  const app = defineApp(manifest, { plain: run, look: read(run), add: write(run, { idempotent: true }), remove: destructive(run, { confirm: false }) });
  t.after(() => app.close());
  const annotations = Object.fromEntries((await listed(app)).tools.map(({ name, annotations }) => [name, annotations]));
  // A function declared by none of them says nothing, which its callers read as the most it could do.
  assert.deepEqual(annotations, {
    plain: undefined,
    look: { readOnlyHint: true },
    add: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    remove: { readOnlyHint: false, destructiveHint: true },
  });
  // @ts-expect-error a read function has nothing to confirm
  assert.throws(() => read(run, { confirm: () => "Sure?" }), /read function does not take confirm/);
  // @ts-expect-error and nothing to repeat
  assert.throws(() => read(run, { idempotent: true }), /read function does not take idempotent/);
  // @ts-expect-error a destructive function says whether it asks first
  assert.throws(() => destructive(run), /says whether it asks first/);
  // A function is declared once: a second declaration would drop what the first asks before the function runs.
  assert.throws(() => read(destructive(run, { confirm: () => "Sure?" })), /declared once: this one is already declared destructive/);
  // Nor can what it asks first go missing: a check that is named is a function, and options are what is written.
  const rules: Record<string, () => boolean> = {};
  assert.throws(() => write(run, { authorize: rules.rename }), /authorize is a function/);
  assert.throws(() => destructive(run, { confirm: null as unknown as false }), /confirm is a function, or false/);
  assert.throws(() => destructive(run, new (class { confirm() { return "Sure?"; } })()), /options as a plain object/);
  // A function that asks first cannot be called around its asking, by a test or by another function.
  const guarded = destructive(run, { confirm: () => "Sure?" });
  // @ts-expect-error its type refuses the call, and says why
  assert.throws(() => guarded(), /runs only when the app is called/);
  // What is checked is what is kept, however the options were made.
  const hidden = Object.defineProperties({}, { authorize: { value: () => false }, confirm: { value: () => "Sure?" } }) as { confirm: false };
  assert.throws(() => destructive(run, hidden), /says whether it asks first/);
  assert.equal(write(run)(), "done");
  // @ts-expect-error which scopes a function needs is the installation's to say
  assert.throws(() => read(run, { mcp: { scopeChallenge: () => ({ scopes: ["orders:read"] }) } }), /mcp takes icons and _meta/);
  // @ts-expect-error who may reach a function is the installation's to say, not the function's
  assert.throws(() => read(run, { signedIn: true }), /does not take signedIn/);
  // @ts-expect-error and so is what it may reach
  assert.throws(() => read(run, { openWorld: false }), /does not take openWorld/);
});

test("a definition that cannot work fails where it is defined", () => {
  const look = () => "";
  const { defineApp } = bind({ look: { description: "Looks." }, then: { description: "Then." }, "Bad Name!": { description: "Bad." }, open: { description: "Opens." } });
  assert.throws(() => defineApp(manifest, { then: look }), /Function name then is a name JavaScript gives or calls/);
  assert.throws(() => defineApp(manifest, { constructor: look }), /Function name constructor is a name JavaScript gives or calls/);
  // @ts-expect-error an option defineApp does not have
  assert.throws(() => defineApp(manifest, { look }, { confirmwithin: 5 }), /defineApp does not take confirmwithin/);
  assert.throws(() => defineApp(manifest, { "Bad Name!": look }), /must be 1 to 128 of the characters/);
  assert.throws(() => defineApp(manifest, { open: read(look, { page: true }) }), /give defineApp its page/);
  assert.throws(() => defineApp(manifest, { look }, { setup: server => void server.registerTool("look", { description: "Again." }, () => ({ content: [] })) }), /already registered/);
  assert.throws(() => defineApp(manifest, { look }, { setup: (async () => {}) as () => void }), /cannot be async/);
  assert.throws(() => defineApp(manifest, { look }, { confirmWithin: -1 }), /whole number of seconds/);
  // A function added since the signatures were last read has none.
  assert.throws(() => defineApp(manifest, { look, added: look }), /added is not among the functions read from this app's source/);
  // Signatures may be found only when the first app is defined, and are then found once.
  let found = 0;
  const lazy = bind(() => (found++, { look: { description: "Looks.", text: true } }));
  assert.equal(found, 0);
  void lazy.defineApp(manifest, { look }).close();
  void lazy.defineApp(manifest, { look }).close();
  assert.equal(found, 1);
});

test("a caller reads the failures meant for it, and no others", async t => {
  const logged: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => void logged.push(args.map(String).join(" ")));
  const secret = Object.assign(new Error("connect ECONNREFUSED 10.0.3.7:5432\norders failed (forged)"), { config: { headers: { Authorization: "Bearer sk-live-123" } } });
  const row = { id: "a1", total: 5 };
  const dist = built(t, "");
  const hostile = Object.assign(new Error("boom\n    at chargeCard (file:///srv/app/billing.ts:12:3)"), { stack: undefined as unknown as string });
  Object.defineProperty(hostile, "stack", { get: () => { throw new Error("no stack for you"); } });
  const { defineApp } = bind({
    find: { description: "Finds an order.", inputSchema: object(id), outputSchema: object({ id: text, total: { type: "number" } }) },
    shown: { description: "Shows an order.", inputSchema: object(id), outputSchema: object({ id: text, total: { type: "number" } }) },
    quiet: { description: "Says nothing.", inputSchema: object(id) },
  });
  const app = await testApp(defineApp(manifest, {
    // What content makes of the result reaches the caller only as text or content blocks, and cannot change the result.
    shown: read(({ id }: { id: string }): { id: string; total: number } => ({ id, total: 5 }), {
      content: output => {
        if (output.id === "junk") return { text: "not content" } as unknown as string;
        if (output.id === "grow") Object.assign(output, { passwordHash: "x" });
        return `Order ${output.id}`;
      },
    }),
    // A function typed as returning nothing sends nothing, whatever a value typed any brought back.
    quiet: write(async ({ id }: { id: string }): Promise<void> => `DELETE FROM orders WHERE id='${id}' -- host db-7.internal` as unknown as void),
    find: read(({ id }: { id: string }): { id: string; total: number } => {
      if (id === "missing") throw new ToolError(`There is no order ${id}.`, { data: { code: "not_found" } });
      if (id === "bigint") throw new ToolError("No.", { data: { row: 5n } });
      if (id === "hostile") throw hostile;
      if (id === "revoked") { const { proxy, revoke } = Proxy.revocable({}, {}); revoke(); throw proxy; }
      if (id === "long") throw new Error("x".repeat(100_000));
      if (id === "broken") throw secret;
      if (id === "protocol") throw new ProtocolError(ProtocolErrorCode.InternalError, "Tool billing_secret_tool not found");
      if (id === "wrong") return { ...row, total: "five" as unknown as number };
      // The compiler lets a value with more members stand for its type; what is sent is what the type declares.
      if (id === "more") return Object.assign({ passwordHash: "x" }, row);
      // Whatever the value turns into as JSON.
      if (id === "json") return Object.assign(Object.create({ toJSON: () => ({ ...row, passwordHash: "x" }) }), row);
      return row;
    }),
  }, { page: dist }));
  t.after(() => app.close());
  for (const id of ["a1", "more", "json"]) assert.deepEqual(await app.functions.find({ id }), row);
  await assert.rejects(app.functions.find({ id: "missing" }), (error: ToolCallError) => {
    assert.deepEqual([error.text, error.data], ["There is no order missing.", { code: "not_found" }]);
    return true;
  });
  const told = /^find failed\. The app's logs have the cause, under [0-9a-f-]{36}\.$/;
  for (const id of ["broken", "protocol", "wrong", "bigint", "hostile", "revoked", "long"]) {
    await assert.rejects(app.functions.find({ id }), (error: ToolCallError) => (assert.match(error.text!, told, id), true));
  }
  await assert.rejects(app.functions.shown({ id: "junk" }), (error: ToolCallError) => (assert.match(error.text!, /^shown failed\. The app's logs have the cause/), true));
  assert.deepEqual(await app.callTool({ name: "shown", arguments: { id: "grow" } }).then(result => [result.structuredContent, (result as { content: unknown }).content]), [{ id: "grow", total: 5 }, [{ type: "text", text: "Order grow" }]]);
  assert.equal(await app.functions.quiet({ id: "a1" }), undefined);
  // A caller's own mistake is the caller's to read.
  await assert.rejects(app.functions.find({ id: 7 as unknown as string }), /Input validation error/);
  // The cause is in the log, under the reference the caller was given, as one entry no message can forge another in.
  assert.equal(logged.length, 8);
  // An entry is bounded, a message's own lines are not frames, and an error that cannot be printed is still reported.
  assert.ok(logged.every(entry => entry.split("\n").every(line => line.length < 4200)));
  assert.ok(logged.every(entry => !/^    at chargeCard/m.test(entry)));
  assert.match(logged.find(entry => entry.startsWith("find failed") && /could not be printed/.test(entry)) ?? "", /find failed \([0-9a-f-]{36}\)/);
  assert.match(logged[0]!, /^find failed \([0-9a-f-]{36}\)\n  Error: connect ECONNREFUSED 10\.0\.3\.7:5432\\u000aorders failed \(forged\)\n    at /);
  assert.match(logged[2]!, /returned a value its signature does not describe/);
  assert.ok(logged.every(entry => !/sk-live-123/.test(entry)));
  // A page that is not built yet says so, and not where it would be.
  const unbuilt = bind({}).defineApp(manifest, {}, { page: dist });
  const reader = bindApps({ name: "test", version: "0" }, { app: { tools: [], resources: [{ name: "ui://page" }] } }, { app: { endpoint: "http://app.test/mcp", fetch: ((input, init) => unbuilt.fetch(new Request(input, init))) as typeof fetch } }).app;
  t.after(() => reader.close());
  await assert.rejects(reader.resources["ui://page"]!.read(), (error: Error) => (assert.match(error.message, /The app's page has not been built\./), assert.doesNotMatch(error.message, /dist|ENOENT/), true));
});

test("a result is what its type declares: no more, and no less", async t => {
  const account = object({ id: text, balance: { type: "number" } }), frozen = object({ id: text, balance: { type: "number" }, frozenBecause: text });
  const outcome = { anyOf: [object({ ok: { const: true } }), object({ ok: { const: false }, reason: text })] };
  const { defineApp } = bind({
    account: { description: "Finds an account.", inputSchema: object(id), outputSchema: object({ account: { anyOf: [account, frozen] }, by: { type: "object", properties: {}, additionalProperties: { type: "number" } } }) },
    pay: { description: "Pays.", inputSchema: object(id), outputSchema: object({ outcome }) },
    shown: { description: "Shows.", outputSchema: object({ id: text }) },
  });
  const app = await testApp(defineApp(manifest, {
    // A value that fits a later alternative is sent as that alternative, and one with more than any declares loses only the more.
    account: read(({ id }: { id: string }): { account: { id: string; balance: number; frozenBecause?: string }; by: Record<string, number> } => ({
      account: { id, balance: 5, ...(id !== "open" && { frozenBecause: "court order" }), ...(id === "more" && { passwordHash: "x" }) },
      by: { __proto__: 1, eve: 2 } as Record<string, number>,
    })),
    pay: write(({ id }: { id: string }): { outcome: { ok: true } | { ok: false; reason: string } } => ({ outcome: id === "declined" ? { ok: false, reason: "card declined" } : { ok: true } })),
    // What a model reads beside a result may take its time.
    shown: read((): { id: string } => ({ id: "a1" }), { content: async output => `Order ${output.id}` }),
  }));
  t.after(() => app.close());
  assert.deepEqual((await app.functions.account({ id: "open" })).account, { id: "open", balance: 5 });
  assert.deepEqual((await app.functions.account({ id: "frozen" })).account, { id: "frozen", balance: 5, frozenBecause: "court order" });
  assert.deepEqual((await app.functions.account({ id: "more" })).account, { id: "more", balance: 5, frozenBecause: "court order" });
  assert.deepEqual(await app.functions.pay({ id: "declined" }), { outcome: { ok: false, reason: "card declined" } });
  assert.deepEqual((await app.callTool({ name: "shown", arguments: {} }) as { content: unknown }).content, [{ type: "text", text: "Order a1" }]);
  // content is for a result with members to speak of.
  assert.throws(() => bind({ look: { description: "Looks.", text: true } }).defineApp(manifest, { look: read(() => "seen", { content: () => "seen" }) }), /look returns text, which is sent as it is: content is for a function that returns an object/);
});

test("a function is told who Holon admitted, and decides only what the app alone knows", async t => {
  const asked: string[] = [], tokens: unknown[] = [];
  t.mock.method(console, "error", () => {});
  const { defineApp } = bind({ via: { description: "Names the caller.", text: true }, context: { description: "Returns its context.", text: true }, remove: { description: "Removes an order.", inputSchema: object(id), text: true }, peek: { description: "Looks at an order.", inputSchema: object(id), text: true } });
  const definition = defineApp(manifest, {
    // A function with no input takes its context alone.
    via: ({ principal, caller, origin }: Context) => `${principal?.subject ?? "nobody"} via ${caller?.app ?? "nothing"} at ${origin}`,
    context: (ctx: Context) => JSON.stringify([ctx, ctx.mcp.http?.authInfo?.token]),
    remove: destructive(({ id }: { id: string }) => `removed ${id}`, {
      authorize: ({ id }, { principal }) => principal !== null && id.startsWith(principal.subject),
      confirm: ({ id }) => (asked.push(id), `Remove order ${id}?`),
    }),
    peek: read(({ id }: { id: string }) => `saw ${id}`, {
      authorize: ({ id }, { principal }) => {
        if (id === "gone") throw new Error("Cannot read properties of undefined (reading 'owner')");
        return (id === "truthy" ? { allowed: false } : id.startsWith(principal?.subject ?? "\0")) as boolean;
      },
    }),
  }, {
    // Nothing an app registers is handed the context Holon signed, the request a server is created for included.
    setup: (_, { request }) => void tokens.push(request?.authInfo?.token),
  });
  const anonymous = await testApp(definition);
  const ada = await anonymous.as({ subject: "ada", claims: { email: "ada@example.com" } });
  const nameless = await anonymous.as({ subject: "" });
  const viaMail = await testApp(definition, { principal: { subject: "ada" }, caller: { app: "mail", session: "s1" } });
  t.after(() => Promise.all([anonymous.close(), ada.close(), nameless.close(), viaMail.close()]));
  assert.match(String(await viaMail.functions.via({})), /^ada via mail at http:\/\/127\.0\.0\.1:\d+$/);
  // Nobody is refused for being nobody: that is the installation's rule to make. A principal without a name is nobody.
  assert.match(String(await anonymous.functions.via({})), /^nobody via nothing at /);
  assert.match(String(await nameless.functions.via({})), /^nobody via nothing at /);
  // The context Holon signed for the request is not a function's to hand on.
  const context = String(await ada.functions.context({}));
  assert.match(context, /"subject":"ada"/);
  assert.doesNotMatch(context, /eyJ|authInfo/);
  assert.deepEqual(JSON.parse(context)[1], "");
  // A caller who may not use the function is not asked about it.
  await assert.rejects(ada.functions.remove({ id: "eve-1" }, { elicit: accept }), /remove is not allowed for this caller\./);
  await assert.rejects(anonymous.functions.remove({ id: "ada-1" }, { elicit: accept }), /remove is not allowed for this caller\./);
  assert.deepEqual(asked, []);
  assert.equal(await ada.functions.remove({ id: "ada-1" }, { elicit: accept }), "removed ada-1");
  // A check that fails, or answers something other than true, refuses in the same words as one that says no.
  for (const id of ["eve-1", "gone", "truthy"]) await assert.rejects(ada.functions.peek({ id }), (error: ToolCallError) => (assert.equal(error.text, "peek is not allowed for this caller."), true));
  assert.equal(await ada.functions.peek({ id: "ada-1" }), "saw ada-1");
  assert.ok(tokens.length > 1 && tokens.every(token => !token));
});

test("confirm runs a function only for what its caller was asked", async t => {
  const removed: string[] = [];
  const { defineApp } = bind({ remove: { description: "Removes an order.", inputSchema: object(id), outputSchema: object({ removed: text }) }, blank: { description: "Asks nothing." } });
  const definition = defineApp(manifest, {
    remove: destructive(({ id }: { id: string }) => (removed.push(id), { removed: id }), { confirm: ({ id }) => `Remove order ${id}? This cannot be undone.` }),
    blank: write(() => "ran", { confirm: () => " " }),
  });
  const app = await testApp(definition, { principal: { subject: "ada" } });
  const eve = await app.as({ subject: "eve" });
  const viaMail = await testApp(definition, { principal: { subject: "ada" }, caller: { app: "mail", session: "s1" } });
  t.mock.method(console, "error", () => {});
  t.after(() => Promise.all([app.close(), eve.close(), viaMail.close()]));

  const questions: string[] = [];
  assert.deepEqual(await app.functions.remove({ id: "a1" }, { elicit: params => (questions.push(params.message), accept()) }), { removed: "a1" });
  assert.deepEqual([questions, removed], [["Remove order a1? This cannot be undone."], ["a1"]]);
  await assert.rejects(app.functions.remove({ id: "a2" }, { elicit: decline }), /remove was not confirmed, so it did nothing\./);
  await assert.rejects(app.functions.remove({ id: "a2" }), /additional input required: Remove order a2\?/);
  await assert.rejects(app.functions.blank({}, { elicit: accept }), /blank failed\. The app's logs have the cause/);

  // An answer nobody was asked for is not an answer: the function asks.
  const unasked = await app.callTool({ name: "remove", arguments: { id: "a3" }, inputResponses: answer });
  assert.equal(unasked.resultType, "input_required");

  // Nor does the answer to one question settle another: about other arguments, of another caller, through another app, or tampered with.
  const asked = await app.callTool({ name: "remove", arguments: { id: "a4" } });
  const { requestState } = asked as { requestState: string };
  assert.match(requestState, /^holon-confirm\./);
  for (const [client, args, state] of [[app, { id: "a5" }, requestState], [eve, { id: "a4" }, requestState], [viaMail, { id: "a4" }, requestState], [app, { id: "a4" }, `${requestState.slice(0, -2)}xx`]] as const) {
    assert.equal((await client.callTool({ name: "remove", arguments: args, inputResponses: answer, requestState: state })).resultType, "input_required");
  }
  assert.deepEqual(removed, ["a1"]);

  // The answer to the question that was asked does.
  const done = await app.callTool({ name: "remove", arguments: { id: "a4" }, inputResponses: answer, requestState });
  assert.deepEqual([done.resultType, removed], ["complete", ["a1", "a4"]]);
  // Each check is given its own copy of the arguments, and who is calling cannot be changed for the next.
  const seen: unknown[] = [];
  const mutated = bind({ remove: { description: "Removes.", inputSchema: object(id), text: true } }).defineApp(manifest, {
    remove: destructive(({ id }: { id: string }, { principal }: Context) => (seen.push([id, principal?.subject]), "removed"), {
      authorize: (input, { principal }) => {
        input.id = "other";
        try { (principal as { subject: string }).subject = "eve"; } catch { /* frozen */ }
        return true;
      },
      confirm: input => ((input.id = "another"), "Remove it?"),
    }),
  });
  const mine = await testApp(mutated, { principal: { subject: "ada" } });
  t.after(() => mine.close());
  await mine.functions.remove({ id: "mine" }, { elicit: accept });
  assert.deepEqual(seen, [["mine", "ada"]]);
});

test("the MCP SDK's own tools keep working beside an app's functions", async t => {
  const removed: string[] = [];
  const confirmation = z.object({ confirm: z.boolean() });
  const verified: string[] = [];
  const { defineApp } = bind({ remove: { description: "Removes an order.", text: true } });
  const app = defineApp(manifest, { remove: destructive(() => "removed", { confirm: () => "Remove it?" }) }, {
    server: { instructions: "Ask before removing.", requestState: { verify: state => (verified.push(state), state.startsWith("step-") ? undefined : Promise.reject(new Error("not this app's state"))) } },
    setup: server => {
      // The pattern of the SDK's inputRequired example, with state of its own. It runs for an answer nobody was asked for.
      server.registerTool("purge", { description: "Removes an order.", inputSchema: z.strictObject({ id: z.string() }) }, ({ id }, ctx) => {
        if (acceptedContent(ctx.mcpReq.inputResponses, "confirm", confirmation)?.confirm !== true) {
          return inputRequired({ inputRequests: { confirm: inputRequired.elicit({ message: `Remove order ${id}?`, requestedSchema: confirmation }) }, requestState: "step-2" });
        }
        removed.push(`${id} at ${ctx.mcpReq.requestState<string>()}`);
        return { content: [{ type: "text", text: `removed ${id}` }] };
      });
    },
  });
  assert.equal(typeof app.notify.resourceUpdated, "function");
  const client = await testApp(app);
  t.after(() => client.close());
  assert.equal((await client.callTool({ name: "purge" as never, arguments: { id: "a1" } as never })).resultType, "input_required");
  const yes = { confirm: { action: "accept" as const, content: { confirm: true } } };
  await client.callTool({ name: "purge" as never, arguments: { id: "a1" } as never, inputResponses: yes, requestState: "step-2" });
  await client.callTool({ name: "purge" as never, arguments: { id: "a2" } as never, inputResponses: yes });
  assert.deepEqual(removed, ["a1 at step-2", "a2 at undefined"]);
  // The app's own check sees its own state, and not the sealed question of a confirm.
  assert.equal(await client.functions.remove({}, { elicit: accept }), "removed");
  assert.deepEqual(verified, ["step-2"]);
  // A test says what it expects a person to be asked, and fails when they are asked something else, or nothing.
  const asking = bind({ remove: { description: "Removes.", inputSchema: object(id), text: true }, blank: { description: "Clears.", text: true }, quiet: { description: "Keeps.", inputSchema: object(id), text: true } });
  const asks = await testApp(asking.defineApp(manifest, {
    remove: destructive(({ id }: { id: string }) => `removed ${id}`, { confirm: ({ id }) => `Remove order ${id}?` }),
    // A function that takes no input has checks that take none.
    blank: destructive(({ principal }: Context) => `cleared for ${principal?.subject}`, { authorize: ({ principal }) => principal !== null, confirm: ({ principal }) => `Clear every order of ${principal?.subject}?` }),
    quiet: write(({ id }: { id: string }) => `kept ${id}`),
  }), { principal: { subject: "ada" } });
  t.after(() => asks.close());
  assert.equal(await asks.functions.remove({ id: "a1" }, { confirm: "Remove order a1?" }), "removed a1");
  assert.equal(await asks.functions.blank({}, { confirm: "Clear every order of ada?" }), "cleared for ada");
  await assert.rejects(asks.functions.remove({ id: "a1" }, { confirm: "Remove order a2?" }), /remove was expected to ask "Remove order a2\?", and asked "Remove order a1\?"/);
  await assert.rejects(asks.functions.quiet({ id: "a1" }, { confirm: "Keep it?" }), /quiet was expected to ask "Keep it\?", and ran without asking/);
  // A middleware of the app's own that passes a copy of the request on does not lose a confirm's question.
  const copying = await testApp(defineApp(manifest, { remove: destructive(() => "removed", { confirm: () => "Remove it?" }) }, {
    setup: server => void server.server.use("tools/call", (request, ctx, next) => next(request, { ...ctx, mcpReq: { ...ctx.mcpReq } })),
  }));
  t.after(() => copying.close());
  assert.equal(await copying.functions.remove({}, { elicit: accept }), "removed");
  // And it sees every state sent to its own tools, whatever the state calls itself: a confirm's prefix opens nothing.
  await assert.rejects(client.callTool({ name: "purge" as never, arguments: { id: "a3" } as never, inputResponses: yes, requestState: "holon-confirm.forged" }), /requestState/);
  const { requestState: sealed } = (await client.callTool({ name: "remove", arguments: {} })) as { requestState: string };
  await assert.rejects(client.callTool({ name: "purge" as never, arguments: { id: "a3" } as never, inputResponses: yes, requestState: sealed }), /requestState/);
  assert.deepEqual(removed, ["a1 at step-2", "a2 at undefined"]);
});

test("functions register on a server made with the MCP SDK", async t => {
  const signatures: Signatures = { greet: { description: "Greets.", inputSchema: object({ name: text }), text: true }, clear: { description: "Clears.", text: true } };
  const functions = { greet: ({ name }: { name: string }) => `Hello, ${name}!`, clear: destructive(() => "cleared", { confirm: () => "Clear everything?" }) };
  // The server checks request state with a codec of its own, as the MCP SDK documents, and a function's confirm still works on it.
  const codec = createRequestStateCodec<string>({ key: crypto.getRandomValues(new Uint8Array(32)) });
  const { addFunctions } = bind(signatures);
  const handler = createMcpHandler(() => {
    const server = new McpServer(manifest, { requestState: { verify: codec.verify } });
    // Listed in the call, as they must be for their signatures to be read, and so a new object for every request.
    addFunctions(server, { greet: functions.greet, clear: functions.clear });
    server.registerTool("raw", { description: "Raw." }, () => ({ content: [{ type: "text", text: "raw" }] }));
    return server;
  });
  const app = await testApp<typeof functions>(handler);
  t.after(() => Promise.all([app.close(), handler.close()]));
  assert.equal(await app.functions.greet({ name: "Ada" }), "Hello, Ada!");
  assert.equal(await app.functions.clear({}, { elicit: accept }), "cleared");
  await assert.rejects(app.callTool({ name: "raw" as never, arguments: {} as never, requestState: "holon-confirm.forged" }), /requestState/);
  assert.deepEqual((await listed(handler)).tools.map(({ name }) => name), ["greet", "clear", "raw"]);
});

test("holon-serve finds the page of an app that carries it", async t => {
  const root = temporary(t);
  mkdirSync(join(root, "dist/web"), { recursive: true });
  writeFileSync(join(root, "server.mjs"), `
    import { bind, read } from "holon-sh/app";
    const { defineApp } = bind({ look: { description: "Looks.", text: true } });
    export default defineApp({ name: "com.example/orders", version: "0.1.0" }, { look: read(() => "seen") }, { page: new URL("./dist/", import.meta.url) });
  `);
  // The module resolves holon-sh from the SDK's own node_modules.
  mkdirSync(join(root, "node_modules"));
  symlinkSync(join(import.meta.dirname, "../node_modules/holon-sh"), join(root, "node_modules/holon-sh"));
  symlinkSync(join(import.meta.dirname, "../node_modules/@modelcontextprotocol"), join(root, "node_modules/@modelcontextprotocol"));
  const app = await load(join(root, "server.mjs"));
  t.after(() => app.default.close?.());
  assert.equal(app.frontend?.href, pathToFileURL(`${root}/dist/web/`).href);
});
