// Build the two revisions and pass their package dist directories. For example, from this checkout:
//   baseline=$(mktemp -d "$PWD/node_modules/event-bench.XXXXXX")
//   git archive c3d098b | tar -x -C "$baseline"
//   npm --prefix "$baseline" ci
//   npm --prefix "$baseline" run build
//   npm run build
//   node benchmarks/events.mjs "$baseline/packages/node/dist" packages/node/dist
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const sizes = [1024, 4096, 10_000];
const bursts = [1024, 8192, 32_768];
const identity = { name: "events-bench", version: "1" };
const name = "counter";
const timestamp = "2026-01-01T00:00:00.000Z";
const pollCount = 128;
const replayCount = 16;
const options = index => ({ eventId: String(index), timestamp });
const rows = [];

function fixture(createEvents, onSubscribe) {
  let matches = 0;
  const events = createEvents();
  const emitter = events.event(name, {
    inputSchema: z.object({ exclude: z.boolean().optional() }),
    payloadSchema: z.number(),
    match: (_, { exclude }) => (++matches, !exclude),
    onSubscribe,
  });
  const handlers = new Map();
  // Call the installed handlers directly to measure replay without encoding or transport.
  events.serve({
    registerCapabilities() {},
    setRequestHandler(method, _, handler) { handlers.set(method, handler); },
  });
  const signal = new AbortController().signal;
  return {
    events, emitter,
    fill(size, from = 0) {
      for (let index = from; index < from + size; index++) emitter.emit(index, options(index));
    },
    poll(cursor, params) {
      return handlers.get("events/poll")({ name, cursor, ...params }, { mcpReq: { signal } });
    },
    stream(context) { return handlers.get("events/stream")({ name }, context); },
    matches: () => matches,
  };
}

function timer() {
  const cpu = process.cpuUsage();
  const start = performance.now();
  return () => {
    const ms = performance.now() - start;
    const { user, system } = process.cpuUsage(cpu);
    return { ms, cpuMs: (user + system) / 1000 };
  };
}

async function measure(work) {
  const elapsed = timer();
  const result = await work();
  return [elapsed(), result];
}

function expectEvents(events, count, from = 0) {
  assert.equal(events.length, count);
  for (let index = 0; index < count; index++) {
    assert.equal(events[index].eventId, String(from + index));
    assert.equal(events[index].data, from + index);
  }
}

async function replay(createEvents, size) {
  const { emitter, fill, poll, matches } = fixture(createEvents);
  const before = emitter.cursor();
  const [retentionFill] = await measure(() => fill(size));
  const end = emitter.cursor();
  await poll(null);
  rows.push({ label: "retention fill", size, ...retentionFill });
  for (const [label, cursor, params, repeats, count, hasMore, reached] of [
    ["caught-up polls", end, {}, pollCount, 0, false, end],
    ["limited lagging polls", before, { maxEvents: 4 }, pollCount, 4, true, before.replace(/\.0$/, ".4")],
    ["lagging polls without output", before, { arguments: { exclude: true } }, replayCount, 0, false, end],
    ["lagging polls with output", before, {}, replayCount, size, false, end],
  ]) {
    let ms = 0;
    let cpuMs = 0;
    const matched = matches();
    for (let run = 0; run < repeats; run++) {
      const [elapsed, result] = await measure(() => poll(cursor, params));
      ms += elapsed.ms;
      cpuMs += elapsed.cpuMs;
      expectEvents(result.events, count);
      assert.equal(result.cursor, reached);
      assert.equal(result.hasMore, hasMore);
      assert.equal(result.truncated, false);
    }
    const expectedMatches = params.arguments?.exclude ? size : count;
    assert.equal(matches() - matched, repeats * expectedMatches);
    rows.push({ label, size, ms, cpuMs });
  }
}

async function rollingEvictions(createEvents, size) {
  const { emitter, fill, poll } = fixture(createEvents);
  const start = emitter.cursor();
  fill(10_000);
  const [elapsed] = await measure(() => fill(size, 10_000));
  const result = await poll(start);
  expectEvents(result.events, 10_000, size);
  assert.equal(result.cursor, emitter.cursor());
  assert.equal(result.truncated, true);
  rows.push({ label: "rolling count evictions", size, ...elapsed });
}

async function pinnedEvictions(createEvents, size) {
  let target;
  const { emitter, fill, poll, stream } = fixture(createEvents, ({ subscriptionId }) => { target = subscriptionId; });
  const controller = new AbortController();
  const ready = Promise.withResolvers();
  const holds = 16;
  let active = 0;
  const http = { authInfo: { clientId: "bench", scopes: [], extra: { iss: "https://bench.example", sub: "reader" } } };
  const streams = Array.from({ length: holds }, (_, id) => stream({
    http,
    mcpReq: { id, signal: controller.signal, async notify({ method }) {
      assert.equal(method, "notifications/events/active");
      if (++active === holds) ready.resolve();
    } },
  }));
  await ready.promise;
  assert.ok(target);
  let pinned, eviction;
  let now = Date.now();
  const realNow = Date.now;
  Date.now = () => now;
  try {
    const start = emitter.cursor();
    emitter.emit(-1, { ...options(-1), subscriptionId: target });
    now += 11 * 60_000;
    // Keep the writes in one synchronous burst so the streams cannot advance their holds.
    const elapsed = timer();
    fill(size);
    pinned = elapsed();
    controller.abort();
    await Promise.all(streams);
    const retained = await poll(start);
    expectEvents(retained.events, size);
    assert.equal(retained.truncated, false);
    now += 11 * 60_000;
    [eviction] = await measure(() => emitter.emit(size, options(size)));
    const evicted = await poll(start);
    expectEvents(evicted.events, 1, size);
    assert.equal(evicted.cursor, emitter.cursor());
    assert.equal(evicted.truncated, true);
  } finally {
    Date.now = realNow;
    controller.abort();
  }
  rows.push({ label: "writes behind a pinned event", size, ...pinned });
  rows.push({ label: "bulk age eviction", size, ...eviction });
}

async function drain(subscription, size) {
  const iterator = subscription[Symbol.asyncIterator]();
  const output = new Array(size);
  const [elapsed] = await measure(async () => {
    for (let index = 0; index < size; index++) {
      const { value, done } = await iterator.next();
      if (done) throw new Error(`Subscription ended after ${index} events`);
      output[index] = value;
    }
  });
  expectEvents(output, size);
  await iterator.return();
  assert.deepEqual(await iterator.next(), { value: undefined, done: true });
  return elapsed;
}

async function clientQueue(events, size) {
  const input = Array.from({ length: size }, (_, index) => ({ ...options(index), name, data: index }));
  const endpoint = { endpoint: "http://bench.example/mcp" };
  const link = {
    name,
    endpoint: () => endpoint,
    connected: (_, run) => run({ client: { request: async () => ({ events: input, cursor: "end" }) } }),
  };
  const client = events(link, null, () => {});
  const [enqueue, subscription] = await measure(() => client.subscribe(name, {}, { delivery: "poll" }));
  assert.equal(subscription.cursor, "end");
  const drained = await drain(subscription, size);
  rows.push({ label: "subscribe and enqueue", size, ...enqueue });
  rows.push({ label: "buffered iterator drain", size, ...drained });
}

async function roundTrip(createEvents, createApps, size) {
  const { events, emitter, fill } = fixture(createEvents);
  const cursor = emitter.cursor();
  fill(size);
  const handler = createMcpHandler(() => {
    const server = new McpServer(identity);
    events.serve(server);
    return server;
  }, { legacy: "reject" });
  const endpoint = "http://127.0.0.1/mcp";
  const { app } = createApps(identity, { app: null }, { app: {
    endpoint,
    fetch: (input, init) => handler.fetch(new Request(input, init)),
  } });
  try {
    const [received, subscription] = await measure(() => app.ext.events.subscribe(name, {}, { delivery: "poll", cursor }));
    assert.equal(subscription.cursor, emitter.cursor());
    const drained = await drain(subscription, size);
    rows.push({ label: "MCP poll and drain", size, ms: received.ms + drained.ms, cpuMs: received.cpuMs + drained.cpuMs });
  } finally {
    await app.close();
    await handler.close();
  }
}

async function sample(dist) {
  const load = path => import(pathToFileURL(resolve(dist, path)));
  const { createEvents } = await load("ext/events.js");
  const { events } = await load("ext/events.client.js");
  const { createApps } = await load("runtime.js");
  // Warm up the same paths in each fresh process.
  await replay(createEvents, 256);
  await clientQueue(events, 256);
  await roundTrip(createEvents, createApps, 256);
  rows.length = 0;
  for (const size of sizes) {
    await replay(createEvents, size);
    await rollingEvictions(createEvents, size);
    await roundTrip(createEvents, createApps, size);
  }
  for (const size of bursts) {
    await pinnedEvictions(createEvents, size);
    await clientQueue(events, size);
  }
  console.log(JSON.stringify(rows));
}

if (process.argv[2] === "--sample") {
  await sample(process.argv[3]);
} else {
  const dists = process.argv.slice(2);
  assert.equal(dists.length, 2, "Pass the baseline and changed package dist directories");
  const samples = [[], []];
  console.error(`Node ${process.version}, ${pollCount} caught-up/limited polls and ${replayCount} full replays per sample`);
  for (let run = 0; run < 5; run++) {
    for (const [side, dist] of dists.entries()) {
      const output = execFileSync(process.execPath, [fileURLToPath(import.meta.url), "--sample", dist], { encoding: "utf8", timeout: 120_000 });
      samples[side].push(JSON.parse(output));
    }
    console.error(`Completed pair ${run + 1}/5`);
  }
  const summarize = values => {
    const [min, , median, , max] = values.sort((a, b) => a - b);
    return `${median.toFixed(3)} [${min.toFixed(3)}–${max.toFixed(3)}]`;
  };
  console.log("| Workload | Size | Baseline elapsed ms | Changed elapsed ms | Baseline CPU ms | Changed CPU ms |");
  console.log("| --- | ---: | ---: | ---: | ---: | ---: |");
  for (const [index, { label, size }] of samples[0][0].entries()) {
    const results = ["ms", "cpuMs"].flatMap(metric => samples.map(side => summarize(side.map(run => run[index][metric]))));
    console.log(`| ${label} | ${size} | ${results.join(" | ")} |`);
  }
}
