import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { ProtocolError } from "@modelcontextprotocol/client";
import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { EventsError, EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { z } from "zod";
import { bindApps, type Contract, type EndpointBinding, type Event } from "holon-sh/runtime";
import { scripted, serve } from "./helpers.ts";

const defaultContract = { tools: [], events: [{ name: "roomSaid" }, { name: "roomLeft" }] } as const;

async function rooms(t: TestContext, onRequest?: (req: { headers: Record<string, string | string[] | undefined> }) => void) {
  const events = new EventsExtension({ defaultNextPollMs: 100 });
  const said = events.registerEvent("roomSaid", {
    emitOnly: true,
    inputSchema: z.object({ room: z.string() }),
    payloadSchema: z.object({ text: z.string() }),
  });
  const { endpoint } = await serve(t, () => {
    const server = new McpServer({ name: "test", version: "1.0.0" }, { extensions: [events] });
    server.registerTool("roomSaid", { inputSchema: z.object({ room: z.string() }) }, ({ room }) => ({ content: [{ type: "text", text: `history:${room}` }] }));
    return server;
  }, onRequest);
  const client = <const C extends Contract = typeof defaultContract>(contract: C = defaultContract as unknown as C, binding?: Partial<EndpointBinding>) =>
    bindApps({ name: "test", version: "1.0.0" }, { app: contract }, { app: { endpoint, ...binding } }).app;
  return { said, client, say: (text: string) => said.emit({ eventId: text, data: { text } }) };
}

async function take(stream: AsyncIterable<Event>, count: number) {
  const got: Event[] = [];
  for await (const event of stream) {
    got.push(event);
    if (got.length === count) break;
  }
  return got;
}

test("an event property gets the current cursor via now() and streams occurrences by push and poll until terminated", { timeout: 20_000 }, async t => {
  const { said, client, say } = await rooms(t);
  const app = client();
  assert.ok(!("events" in app));

  const since = await app.roomSaid.now({ room: "a" });
  assert.ok(since);
  const pushed = take(app.roomSaid.subscribe({ room: "a" }, { since, delivery: "push" }), 2);
  const polled = take(app.roomSaid.subscribe({ room: "a" }, { since, delivery: "poll" }), 2);
  await say("one");
  await say("two");
  for (const got of [await pushed, await polled]) {
    assert.deepEqual(got.map(({ id, data }) => [id, data]), [["one", { text: "one" }], ["two", { text: "two" }]]);
  }

  await assert.rejects(app.roomLeft.now({}), error => ProtocolError.isInstance(error));
  const strict = client({ tools: [], events: [{ name: "roomSaid", outputSchema: { type: "object", required: ["volume"] } }] });
  const bad = take(strict.roomSaid.subscribe({ room: "a" }, { since }), 1);
  await say("quiet");
  await assert.rejects(bad, /Invalid data of app roomSaid/);

  const after = await app.roomSaid.now({ room: "a" });
  const ended = take(app.roomSaid.subscribe({ room: "a" }, { since: after, delivery: "push" }), 1);
  await new Promise(resolve => setTimeout(resolve, 100));
  await said.terminate(new EventsError("forbidden", "Access revoked"));
  await assert.rejects(ended, error => ProtocolError.isInstance(error));

  // Same-name tool and event: both remain reachable on the same client property.
  const shared = client({
    tools: [{ name: "roomSaid", inputSchema: { type: "object", properties: { room: { type: "string" } }, required: ["room"] } }],
    events: [{ name: "roomSaid" }],
  });
  assert.deepEqual((await shared.roomSaid({ room: "a" }) as CallToolResult).content, [{ type: "text", text: "history:a" }]);
  assert.deepEqual(shared.roomSaid.prepare({ room: "a" }), { app: "app", name: "roomSaid", arguments: { room: "a" } });
  const sharedSince = await shared.roomSaid.now({ room: "a" });
  const sharedGot = take(shared.roomSaid.subscribe({ room: "a" }, { since: sharedSince }), 1);
  await say("shared");
  assert.deepEqual((await sharedGot).map(e => e.id), ["shared"]);
});

test("breaking early saves a cursor that resumes without skipping events, and aborting signal ends cleanly", { timeout: 15_000 }, async t => {
  const { client, say } = await rooms(t);
  const { roomSaid } = client();
  const start = await roomSaid.now({ room: "a" });
  await say("p1");
  await say("p2");
  const [firstPush] = await take(roomSaid.subscribe({ room: "a" }, { since: start, delivery: "push" }), 1);
  assert.equal(firstPush!.id, "p1");
  await say("p3");
  const restPush = await take(roomSaid.subscribe({ room: "a" }, { since: firstPush!.cursor, delivery: "push" }), 2);
  assert.deepEqual(restPush.map(e => e.id), ["p2", "p3"]);

  // An emitOnly poll shares an opaque batch cursor (not eventId), so mid-batch cursor stays before the batch.
  const pollStart = await roomSaid.now({ room: "a" });
  await say("q1");
  await say("q2");
  const [firstPoll] = await take(roomSaid.subscribe({ room: "a" }, { since: pollStart, delivery: "poll" }), 1);
  assert.equal(firstPoll!.id, "q1");
  const batch = await take(roomSaid.subscribe({ room: "a" }, { since: firstPoll!.cursor, delivery: "poll" }), 2);
  assert.deepEqual(batch.map(e => e.id), ["q1", "q2"]);
  await say("q3");
  const afterBatch = await take(roomSaid.subscribe({ room: "a" }, { since: batch[1]!.cursor, delivery: "poll" }), 1);
  assert.deepEqual(afterBatch.map(e => e.id), ["q3"]);

  const controller = new AbortController();
  const stopped: string[] = [];
  const loop = (async () => {
    for await (const e of roomSaid.subscribe({ room: "a" }, { since: pollStart, delivery: "poll", signal: controller.signal })) {
      stopped.push(e.id);
      controller.abort();
    }
  })();
  await loop;
  assert.deepEqual(stopped, ["q1"]);
  assert.throws(() => roomSaid.subscribe({ room: "a" }, { since: "" }), TypeError);
});

test("now() and subscribe() forward request headers, honor timeouts, surface server refusals, reject cursorless events, and retry while server is away", { timeout: 15_000 }, async t => {
  const { client, say } = await rooms(t);
  const gated: typeof fetch = (input, init) => new Headers(init?.headers).get("x-workspace") === "a" ? fetch(input, init) : Promise.resolve(new Response(null, { status: 403 }));
  const guarded = client(defaultContract, { fetch: gated });
  await assert.rejects(guarded.roomSaid.now({ room: "a" }), { status: 403 });
  const gatedSince = await guarded.roomSaid.now({ room: "a" }, { headers: { "x-workspace": "a" } });
  assert.ok(gatedSince);
  await assert.rejects(take(guarded.roomSaid.subscribe({ room: "a" }, { since: gatedSince }), 1), { status: 403 });
  const gatedEvents = take(guarded.roomSaid.subscribe({ room: "a" }, { since: gatedSince, headers: { "x-workspace": "a" } }), 1);
  await say("gated");
  assert.deepEqual((await gatedEvents).map(e => e.id), ["gated"]);

  const stalled: typeof fetch = (input, init) => new Headers(init?.headers).get("mcp-method") === "events/list" ? new Promise(() => {}) : fetch(input, init);
  await assert.rejects(client(defaultContract, { fetch: stalled }).roomSaid.now({ room: "a" }, { timeout: 50 }), { name: "TimeoutError" });

  const refusal = { code: 1001, message: "Connect your account to continue." };
  const refusing = await scripted(t, ({ method }) => ({ error: method === "initialize" ? { code: -32601, message: "Method not found" } : refusal }));
  const refusingApp = bindApps({ name: "test", version: "1.0.0" }, { app: defaultContract }, { app: { endpoint: refusing } }).app;
  await assert.rejects(refusingApp.roomSaid.now({}), refusal);
  await assert.rejects(refusingApp.roomSaid.now({ about: new File(["a"], "a.txt") }), refusal);
  await assert.rejects(take(refusingApp.roomSaid.subscribe({}, { since: "1" }), 1), refusal);

  const cursorlessResults: Record<string, object> = {
    "events/list": { events: [{ name: "roomSaid", delivery: ["push", "poll"], inputSchema: { type: "object" }, payloadSchema: { type: "object" } }] },
    "events/poll": { events: [], cursor: null, nextPollMs: 1000 },
  };
  const cursorless = await scripted(t, ({ method }) => cursorlessResults[method] ? { result: { resultType: "complete", ...cursorlessResults[method] } } : { error: { code: -32603, message: "no streams here" } });
  await assert.rejects(bindApps({ name: "test", version: "1.0.0" }, { app: defaultContract }, { app: { endpoint: cursorless } }).app.roomSaid.now({}), /has no cursor/);

  let asked = 0;
  const flaky = client(defaultContract, { fetch: async (input, init) => {
    if (++asked === 1) throw new TypeError("fetch failed");
    return asked === 3 || asked === 4 ? Response.json({ jsonrpc: "2.0", id: JSON.parse(String(init?.body)).id, error: { code: -32603, message: "no database" } }) : fetch(input, init);
  } });
  const since = await flaky.roomSaid.now({ room: "a" });
  assert.ok(since);
  const next = take(flaky.roomSaid.subscribe({ room: "a" }, { since }), 1);
  await say("recovered");
  assert.deepEqual((await next).map(e => e.id), ["recovered"]);
});
