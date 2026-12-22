import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { acceptedContent, createMcpHandler, inputRequired, McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { addTools, defineApp, resource, tool, ToolError } from "holon-sh/app";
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

test("an app is the MCP server its definition spells out", async t => {
  const dist = built(t);
  const sugar = defineApp(manifest, {
    page: dist,
    tools: {
      greet: tool.read({
        description: "Greet someone by name.",
        input: z.strictObject({ name: z.string().describe("Who to greet.") }),
        output: z.strictObject({ result: z.string() }),
        page: true,
        run: ({ name }) => ({ result: `Hello, ${name}!` }),
      }),
    },
  });
  const page = createPage(new URL("mcp/index.html", dist));
  const raw = createMcpHandler(() => {
    const server = new McpServer(manifest, { extensions: [page] });
    server.registerTool(
      "greet",
      {
        description: "Greet someone by name.",
        inputSchema: z.strictObject({ name: z.string().describe("Who to greet.") }),
        outputSchema: z.strictObject({ result: z.string() }),
        annotations: { readOnlyHint: true },
        _meta: page.meta,
      },
      ({ name }) => ({ structuredContent: { result: `Hello, ${name}!` } }),
    );
    return server;
  });
  t.after(() => Promise.all([sugar.close(), raw.close()]));
  assert.deepEqual(await listed(sugar), await listed(raw));
  assert.equal(sugar.frontend?.href, new URL("web/", dist).href);
  const app = await testApp(sugar);
  t.after(() => app.close());
  const greeting = await app.tools.greet({ name: "Ada" });
  assert.deepEqual(greeting, { result: "Hello, Ada!" });
  // @ts-expect-error a tool's input is typed by its definition
  await assert.rejects(app.tools.greet({ name: 1 }), ToolCallError);
  // @ts-expect-error and so is its output
  void greeting.text;
});

test("a tool is defined by its effect, which becomes annotations that cannot contradict each other", async t => {
  const run = () => "done";
  const app = defineApp(manifest, {
    tools: {
      look: tool.read({ description: "Looks.", openWorld: false, run }),
      add: tool.write({ description: "Adds.", idempotent: true, run }),
      remove: tool.destructive({ description: "Removes.", confirm: false, run }),
    },
  });
  t.after(() => app.close());
  const annotations = Object.fromEntries((await listed(app)).tools.map(({ name, annotations }) => [name, annotations]));
  assert.deepEqual(annotations, {
    look: { readOnlyHint: true, openWorldHint: false },
    add: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    remove: { readOnlyHint: false, destructiveHint: true },
  });
  // @ts-expect-error a read tool has nothing to confirm
  assert.throws(() => tool.read({ description: "Looks.", confirm: () => "Sure?", run }), /read tool does not take confirm/);
  // @ts-expect-error and nothing to repeat
  assert.throws(() => tool.read({ description: "Looks.", idempotent: true, run }), /read tool does not take idempotent/);
  // @ts-expect-error a destructive tool says whether it asks first
  assert.throws(() => tool.destructive({ description: "Removes.", run }), /says whether it asks first/);
  // @ts-expect-error a tool is described
  assert.throws(() => tool.read({ run }), /needs a description/);
  // A misspelt member is refused even when it arrives in a spread, which the compiler lets through.
  const common = { signedin: true };
  assert.throws(() => tool.read({ description: "Looks.", ...common, run }), /does not take signedin/);
});

test("a definition that cannot work fails where it is defined", () => {
  const look = tool.read({ description: "Looks.", run: () => "" });
  assert.throws(() => defineApp(manifest, { tools: { then: look } }), /Tool name then is a name JavaScript calls/);
  assert.throws(() => defineApp(manifest, { tools: { "Bad Name!": look } }), /must be 1 to 128 of the characters/);
  assert.throws(() => defineApp(manifest, { tools: { open: tool.read({ description: "Opens.", page: true, run: () => "" }) } }), /give defineApp its page/);
  assert.throws(() => defineApp(manifest, { tools: { look }, setup: server => void server.registerTool("look", { description: "Again." }, () => ({ content: [] })) }), /already registered/);
  assert.throws(() => defineApp(manifest, { tools: { look }, setup: (async () => {}) as () => void }), /cannot be async/);
  assert.throws(() => defineApp(manifest, { tools: { look }, confirmWithin: -1 }), /whole number of seconds/);
  // A schema JSON Schema cannot state would otherwise fail every tools/list, for every tool.
  assert.throws(() => tool.read({ description: "Looks.", input: z.object({ at: z.coerce.date() }), run: () => "" }), /input must be a schema JSON Schema can state/);
  assert.throws(() => tool.read({ description: "Looks.", output: z.object({ by: z.map(z.string(), z.string()) }), run: () => ({ by: new Map() }) }), /output must be a schema JSON Schema can state/);
});

test("a caller reads the failures meant for it, and no others", async t => {
  const logged: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => void logged.push(args.map(String).join(" ")));
  const secret = Object.assign(new Error("connect ECONNREFUSED 10.0.3.7:5432\norders failed (forged)"), { config: { headers: { Authorization: "Bearer sk-live-123" } } });
  const row = { id: "a1", total: 5, passwordHash: "x", internalNote: "y" };
  const dist = built(t, "");
  const app = await testApp(defineApp(manifest, {
    page: dist,
    tools: {
      find: tool.read({
        description: "Finds an order.",
        input: z.strictObject({ id: z.string().describe("The order's id.").refine(id => { if (id === "refined") throw secret; return true; }) }),
        output: z.object({ id: z.string(), total: z.number() }),
        run: ({ id }) => {
          if (id === "missing") throw new ToolError(`There is no order ${id}.`, { data: { code: "not_found" } });
          if (id === "broken") throw secret;
          if (id === "protocol") throw new ProtocolError(ProtocolErrorCode.InternalError, "Tool billing_secret_tool not found");
          if (id === "wrong") return { ...row, total: "five" as unknown as number };
          return row;
        },
      }),
    },
    resources: { "orders://summary": resource({ output: z.strictObject({ open: z.number() }), read: () => { throw secret; } }) },
  }));
  t.after(() => app.close());
  // Only what the output declares is sent, in the structured result and in the text beside it.
  const found = await app.callTool({ name: "find", arguments: { id: "a1" } });
  assert.deepEqual([found.structuredContent, JSON.stringify(found)].map(part => typeof part === "string" ? /passwordHash|internalNote/.test(part) : part), [{ id: "a1", total: 5 }, false]);
  await assert.rejects(app.tools.find({ id: "missing" }), (error: ToolCallError) => {
    assert.deepEqual([error.text, error.data], ["There is no order missing.", { code: "not_found" }]);
    return true;
  });
  const told = /^(find|orders:\/\/summary) failed\. The app's logs have the cause, under [0-9a-f-]{36}\.$/;
  for (const id of ["broken", "refined", "protocol", "wrong"]) {
    await assert.rejects(app.tools.find({ id }), (error: ToolCallError) => (assert.match(error.text!, told, id), true));
  }
  await assert.rejects(app.read("orders://summary"), (error: Error) => (assert.match(error.message, /orders:\/\/summary failed\. The app's logs have the cause/), assert.doesNotMatch(error.message, /ECONNREFUSED/), true));
  // The cause is in the log, under the reference the caller was given, as one entry no message can forge another in.
  assert.equal(logged.length, 5);
  assert.match(logged[0]!, /^find failed \([0-9a-f-]{36}\)\n  Error: connect ECONNREFUSED 10\.0\.3\.7:5432\\u000aorders failed \(forged\)\n    at /);
  assert.match(logged[3]!, /returned a value its output does not describe: total: /);
  assert.ok(logged.every(entry => !/sk-live-123|passwordHash/.test(entry)));
  // A page that is not built yet says so, and not where it would be.
  const reader = bindApps({ name: "test", version: "0" }, { app: { tools: [], resources: [{ name: "ui://page" }] } }, { app: { endpoint: "http://app.test/mcp", fetch: ((input, init) => defineApp(manifest, { page: dist, tools: {} }).fetch(new Request(input, init))) as typeof fetch } }).app;
  t.after(() => reader.close());
  await assert.rejects(reader.resources["ui://page"]!.read(), (error: Error) => (assert.match(error.message, /The app's page has not been built\./), assert.doesNotMatch(error.message, /dist|ENOENT/), true));
});

test("a signed-in tool has a principal, says so in its types, and is authorized before anything else", async t => {
  const asked: string[] = [];
  const definition = defineApp(manifest, {
    tools: {
      whoami: tool.read({ description: "Names the caller.", signedIn: true, run: (_, { principal }) => principal.subject }),
      // @ts-expect-error without signedIn, there may be no principal
      maybe: tool.read({ description: "Names the caller, if any.", run: (_, { principal }) => principal.subject }),
      via: tool.read({ description: "Names the caller and the app it came through.", run: (_, { principal, caller, origin }) => `${principal?.subject ?? "nobody"} via ${caller?.app ?? "nothing"} at ${origin}` }),
      context: tool.read({ description: "Returns its context.", run: (_, ctx) => JSON.stringify([ctx, ctx.mcp.http?.authInfo?.token]) }),
      remove: tool.destructive({
        description: "Removes an order.",
        input: z.strictObject({ id: z.string().describe("The order's id.") }),
        signedIn: true,
        authorize: ({ id }, { principal }) => id.startsWith(principal.subject),
        confirm: ({ id }) => (asked.push(id), `Remove order ${id}?`),
        run: ({ id }) => `removed ${id}`,
      }),
    },
  });
  const anonymous = await testApp(definition);
  const ada = await anonymous.as({ subject: "ada", claims: { email: "ada@example.com" } });
  const nameless = await anonymous.as({ subject: "" });
  const viaMail = await testApp(definition, { principal: { subject: "ada" }, caller: { app: "mail", session: "s1" } });
  t.after(() => Promise.all([anonymous.close(), ada.close(), nameless.close(), viaMail.close()]));
  assert.equal(await ada.tools.whoami(), "ada");
  assert.match(String(await viaMail.tools.via()), /^ada via mail at http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(String(await anonymous.tools.via()), /^nobody via nothing at /);
  await assert.rejects(anonymous.tools.whoami(), /Sign in to use whoami\./);
  await assert.rejects(nameless.tools.whoami(), /Sign in to use whoami\./);
  // The context Holon signed for the request is not a tool's to hand on.
  const context = String(await ada.tools.context());
  assert.match(context, /"subject":"ada"/);
  assert.doesNotMatch(context, /eyJ|authInfo/);
  assert.deepEqual(JSON.parse(context)[1], "");
  // A caller who may not use the tool is not asked about it.
  await assert.rejects(ada.tools.remove({ id: "eve-1" }, { elicit: accept }), /remove is not allowed for this caller\./);
  assert.deepEqual(asked, []);
  assert.equal(await ada.tools.remove({ id: "ada-1" }, { elicit: accept }), "removed ada-1");
});

test("confirm runs a tool only for what its caller was asked", async t => {
  const removed: string[] = [];
  const sent: string[] = [];
  const definition = defineApp(manifest, {
    tools: {
      remove: tool.destructive({
        description: "Removes an order.",
        input: z.strictObject({ id: z.string().describe("The order's id.") }),
        output: z.strictObject({ removed: z.string() }),
        confirm: ({ id }) => `Remove order ${id}? This cannot be undone.`,
        run: ({ id }) => (removed.push(id), { removed: id }),
      }),
      // The question does not show the address, and the parsed address is not JSON: the arguments as sent are what is sealed.
      send: tool.write({
        description: "Sends the export to an address.",
        input: z.strictObject({ to: z.string().describe("Where to send it.").transform(to => new URL(to)) }),
        confirm: () => "Send the export?",
        run: ({ to }) => (sent.push(to.host), "sent"),
      }),
      blank: tool.write({ description: "Asks nothing.", confirm: () => " ", run: () => "ran" }),
    },
  });
  const app = await testApp(definition, { principal: { subject: "ada" } });
  const eve = await app.as({ subject: "eve" });
  const viaMail = await testApp(definition, { principal: { subject: "ada" }, caller: { app: "mail", session: "s1" } });
  t.mock.method(console, "error", () => {});
  t.after(() => Promise.all([app.close(), eve.close(), viaMail.close()]));

  const questions: string[] = [];
  assert.deepEqual(await app.tools.remove({ id: "a1" }, { elicit: params => (questions.push(params.message), accept()) }), { removed: "a1" });
  assert.deepEqual([questions, removed], [["Remove order a1? This cannot be undone."], ["a1"]]);
  await assert.rejects(app.tools.remove({ id: "a2" }, { elicit: decline }), /remove was not confirmed, so it did nothing\./);
  await assert.rejects(app.tools.remove({ id: "a2" }), /additional input required: Remove order a2\?/);
  await assert.rejects(app.tools.blank({}, { elicit: accept }), /blank failed\. The app's logs have the cause/);

  // An answer nobody was asked for is not an answer: the tool asks.
  const unasked = await app.callTool({ name: "remove", arguments: { id: "a3" }, inputResponses: answer });
  assert.equal(unasked.resultType, "input_required");

  // Nor does the answer to one question settle another: about other arguments, of another caller, through another app, or tampered with.
  const asked = await app.callTool({ name: "remove", arguments: { id: "a4" } });
  const { requestState } = asked as { requestState: string };
  assert.match(requestState, /^holon-confirm\./);
  for (const [client, args, state] of [[app, { id: "a5" }, requestState], [eve, { id: "a4" }, requestState], [viaMail, { id: "a4" }, requestState], [app, { id: "a4" }, `${requestState.slice(0, -2)}xx`]] as const) {
    assert.equal((await client.callTool({ name: "remove", arguments: args, inputResponses: answer, requestState: state })).resultType, "input_required");
  }
  const mine = await app.callTool({ name: "send", arguments: { to: "https://mine.example/in" } });
  const elsewhere = await app.callTool({ name: "send", arguments: { to: "https://evil.example/steal" }, inputResponses: answer, requestState: (mine as { requestState: string }).requestState });
  assert.deepEqual([elsewhere.resultType, removed, sent], ["input_required", ["a1"], []]);

  // The answer to the question that was asked does.
  const done = await app.callTool({ name: "remove", arguments: { id: "a4" }, inputResponses: answer, requestState });
  assert.deepEqual([done.resultType, removed], ["complete", ["a1", "a4"]]);
});

test("the MCP SDK's own tools keep working beside an app's", async t => {
  const removed: string[] = [];
  const confirmation = z.object({ confirm: z.boolean() });
  const verified: string[] = [];
  const app = defineApp(manifest, {
    tools: { remove: tool.destructive({ description: "Removes an order.", confirm: () => "Remove it?", run: () => "removed" }) },
    server: { instructions: "Ask before removing.", requestState: { verify: state => void verified.push(state) } },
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
  assert.equal(await client.tools.remove({}, { elicit: accept }), "removed");
  assert.deepEqual(verified, ["step-2"]);
});

test("tools defined here register on a server made with the MCP SDK", async t => {
  const tools = { greet: tool.read({ description: "Greets.", input: z.strictObject({ name: z.string().describe("Who.") }), run: ({ name }) => `Hello, ${name}!` }) };
  const handler = createMcpHandler(() => {
    const server = new McpServer(manifest);
    addTools(server, tools);
    server.registerTool("raw", { description: "Raw." }, () => ({ content: [{ type: "text", text: "raw" }] }));
    return server;
  });
  const app = await testApp<typeof tools>(handler);
  t.after(() => Promise.all([app.close(), handler.close()]));
  assert.equal(await app.tools.greet({ name: "Ada" }), "Hello, Ada!");
  assert.deepEqual((await listed(handler)).tools.map(({ name }) => name), ["greet", "raw"]);
});

test("a resource holds a value its readers are typed and checked by", async t => {
  let open = 2;
  const app = defineApp(manifest, {
    tools: {},
    resources: {
      "orders://summary": resource({ description: "How many orders are open.", output: z.object({ open: z.number() }), read: () => ({ open, internal: "x" }) }),
      "orders://mine": resource({ output: z.strictObject({ owner: z.string() }), signedIn: true, read: ({ principal }) => ({ owner: principal.subject }) }),
    },
  });
  t.mock.method(console, "error", () => {});
  const client = await testApp(app);
  const ada = await client.as({ subject: "ada" });
  t.after(() => Promise.all([client.close(), ada.close()]));
  assert.deepEqual(await client.read("orders://summary"), { open: 2 });
  assert.deepEqual(await ada.read("orders://mine"), { owner: "ada" });
  await assert.rejects(client.read("orders://mine"), /Sign in to read orders:\/\/mine\./);
  open = "many" as unknown as number;
  await assert.rejects(client.read("orders://summary"), /orders:\/\/summary failed\./);
});

test("holon-serve finds the page of an app that carries it", async t => {
  const root = temporary(t);
  mkdirSync(join(root, "dist/web"), { recursive: true });
  writeFileSync(join(root, "server.mjs"), `
    import { defineApp, tool } from "holon-sh/app";
    export default defineApp({ name: "com.example/orders", version: "0.1.0" }, {
      page: new URL("./dist/", import.meta.url),
      tools: { look: tool.read({ description: "Looks.", run: () => "seen" }) },
    });
  `);
  // The module resolves holon-sh from the SDK's own node_modules.
  mkdirSync(join(root, "node_modules"));
  symlinkSync(join(import.meta.dirname, "../node_modules/holon-sh"), join(root, "node_modules/holon-sh"));
  symlinkSync(join(import.meta.dirname, "../node_modules/@modelcontextprotocol"), join(root, "node_modules/@modelcontextprotocol"));
  const app = await load(join(root, "server.mjs"));
  t.after(() => app.default.close?.());
  assert.equal(app.frontend?.href, pathToFileURL(`${root}/dist/web/`).href);
});
