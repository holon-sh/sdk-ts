import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { ProtocolError } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { App, CallError, context, FnError, inputRequired, newTaskId, type TaskId, type TaskState } from "holon-sh";
import { bindApps, CallError as RuntimeCallError } from "holon-sh/runtime";
import { CallError as TestingCallError } from "holon-sh/testing";
import { connectClient, openApp, scripted, serve, start } from "./helpers.ts";

const about = { name: "com.example/errors", version: "1.0.0", description: "Error boundary tests" };
const TRACE = "0af7651916cd43dd8448eb211c80319c";
const TRACEPARENT = `00-${TRACE}-b7ad6b7169203331-01`;

let peerEndpoint = "";
const peerContract = {
  tools: [
    { name: "reserve", inputSchema: { type: "object" }, outputSchema: { type: "object" } },
    { name: "nonObject", inputSchema: { type: "object" }, outputSchema: { type: "object" } },
    { name: "problem", inputSchema: { type: "object" }, outputSchema: { type: "object" } },
    { name: "job", inputSchema: { type: "object" }, outputSchema: { type: "object" } },
  ],
  tasks: { job: true },
} as const;
const peerClient = () => bindApps(about, { peer: peerContract }, { peer: { endpoint: peerEndpoint } }).peer;

let serverError: unknown = undefined;
let settled: PromiseWithResolvers<void> | undefined;

const app = new App({
  ...about,
  setup: server => {
    for (const method of ["tools/call", "events/poll"] as const) {
      server.server.use(method, async (req, ctx, next) => {
        try {
          return await next(req, ctx);
        } catch (error) {
          serverError = error;
          throw error;
        } finally {
          settled?.resolve();
        }
      });
    }
  },
});

let badData: unknown = undefined;
let customThrow: unknown = undefined;
let abortAction: "abort-reason" | "abort-error" | "crash" | "unaborted-abort-error" = "abort-reason";
let waiting = Promise.withResolvers<void>();

async function runAbortAction(crashMessage: string): Promise<never> {
  if (abortAction === "unaborted-abort-error") throw new DOMException("downstream aborted", "AbortError");
  const { signal } = context();
  waiting.resolve();
  await once(signal, "abort");
  if (abortAction === "abort-reason") throw signal.reason;
  if (abortAction === "abort-error") throw new DOMException("stopped", "AbortError");
  throw new Error(crashMessage);
}

/** Refuse with cause and structured data. */
const refuseWithCause = app.fn.read((): void => {
  throw new FnError("Order is locked.", {
    data: { code: "locked", retryAfter: 30 },
    cause: new Error("pg_lock_timeout 55P03\nforged line"),
  });
});

/** Refuse with dynamically chosen data (for testing non-object data rejection). */
const refuseWithData = app.fn.read((): void => {
  throw new FnError("Should not leak.", { data: badData as Record<string, unknown>, cause: new Error("invalid-data-original-cause") });
});

/** Crash unconditionally. */
const explode = app.fn.read((): void => {
  throw new Error("SELECT secret FROM creds");
});

/** Throw a dynamically chosen error (for boundary crash-safety tests). */
const throwCustom = app.fn.read((): void => {
  throw customThrow;
});

/** Relay a peer CallError without catching it. */
const relayPeer = app.fn.read(async ({ mode }: { mode: "reserve" | "nonObject" | "problem" | "failedTask" }): Promise<void> => {
  const peer = peerClient();
  if (mode === "failedTask") {
    await peer.job.task("job:1").result({ signal: context().signal });
    return;
  }
  await peer[mode]({}, { signal: context().signal });
});

/** Wait for abort, then throw either an abort or a non-abort crash. */
const onAbort = app.fn.read(async (): Promise<void> => {
  await runAbortAction("post-abort cleanup bug");
});

/** Event source that reacts to abort. */
const stream = app.event({
  now: (): number | null => null,
  poll: async (): Promise<{ id: number }[]> => runAbortAction("poll post-abort crash"),
});

interface Job { job_id: TaskId; state: TaskState }
const jobs = new Map<string, Job>();
let taskFailMode: "ok" | "fn-error" | "bad-data" | "crash" = "ok";

/** Look at a job. */
const getJob = app.fn.read(({ job_id }: { job_id: TaskId }): Job | null => jobs.get(job_id) ?? null);

/** Start a job. */
const startJob = app.task(
  app.fn.write(({ state }: { state?: "working" | "ask" }): Job => {
    const job: Job = {
      job_id: newTaskId(),
      state: state === "ask" ? inputRequired("Which drive?") : { status: "working" },
    };
    jobs.set(job.job_id, job);
    return job;
  }, { destructive: false }),
  { get: getJob },
);

/** Answer a job. */
const answerJob = startJob.update((job, { drive }: { drive: string | null }) => {
  if (taskFailMode === "fn-error") throw new FnError("Drive is read-only.", { data: { drive, code: "readonly" }, cause: new Error("EACCES /mnt/ro") });
  if (taskFailMode === "bad-data") throw new FnError("Hidden.", { data: [1, 2] as never });
  if (taskFailMode === "crash") throw new Error("update db exploded");
  jobs.set(job.job_id, { ...job, state: { status: "completed" } });
});

/** Cancel a job. */
const cancelJob = startJob.cancel(job => {
  if (taskFailMode === "fn-error") throw new FnError("Already shipped.", { data: { stage: "shipped" }, cause: new Error("shipment_locked") });
  if (taskFailMode === "bad-data") throw new FnError("Hidden.", { data: "not-an-object" as never });
  if (taskFailMode === "crash") throw new Error("cancel db exploded");
  jobs.set(job.job_id, { ...job, state: { status: "cancelled" } });
});

test("FnError and CallError exports are identical across entrypoints and disjoint from each other", () => {
  assert.equal(CallError, RuntimeCallError);
  assert.equal(CallError, TestingCallError);

  const fnError = new FnError("not found", { data: { code: "not_found" } });
  const callError = new CallError("shop", "price_of", { resultType: "complete", isError: true, content: [{ type: "text", text: "not found" }] });
  assert.equal(fnError instanceof CallError, false);
  assert.equal("cause" in fnError, false);
  assert.equal(callError instanceof FnError, false);
  assert.deepEqual([callError.app, callError.tool, callError.cancelled, callError.data], ["shop", "price_of", false, undefined]);
});

test("FnError logs cause server-side without leaking it on the wire, and non-object data is reclassified as -32603", async t => {
  const warned = t.mock.method(console, "warn", () => {});
  const errored = t.mock.method(console, "error", () => {});
  const client = await openApp(t, app);

  await assert.rejects(client.call(refuseWithCause), error => {
    assert.ok(error instanceof CallError);
    assert.equal(error.message, "Order is locked.");
    assert.equal(error.text, "Order is locked.");
    assert.deepEqual(error.data, { code: "locked", retryAfter: 30 });
    assert.equal(error.cancelled, false);
    assert.equal(error.cause, undefined);
    assert.doesNotMatch(JSON.stringify(error.result), /pg_lock_timeout|55P03|forged line/);
    return true;
  });
  assert.equal(errored.mock.callCount(), 0);
  const warnText = String(warned.mock.calls.at(-1)!.arguments[0]);
  const [head, ...rest] = warnText.split("\n");
  assert.equal(head, "refuseWithCause refused: Order is locked.");
  assert.ok(rest.every(line => line.startsWith("  ")), warnText);
  assert.match(rest.join("\n"), /cause: Error: pg_lock_timeout 55P03/);

  class CustomData {
    toJSON() { return { code: "custom", count: 2 }; }
  }
  for (const [data, expected] of [
    [new CustomData(), { code: "custom", count: 2 }],
    [{ nested: new CustomData() }, { nested: { code: "custom", count: 2 } }],
  ] as const) {
    badData = data;
    warned.mock.resetCalls();
    errored.mock.resetCalls();
    await assert.rejects(client.call(refuseWithData), error => {
      assert.ok(error instanceof CallError);
      assert.equal(error.message, "Should not leak.");
      assert.deepEqual(error.data, expected);
      return true;
    });
    assert.equal(warned.mock.callCount(), 1);
    assert.equal(errored.mock.callCount(), 0);
  }

  const invalidDataCases: unknown[] = [
    [1, 2],
    "text",
    null,
    new Date(),
    { n: Number.NaN },
    { bad: "\uD800" },
    { bad: "\uDC00" },
    { "\uD800": 1 },
    new Map([["k", "v"]]),
    new Set([1, 2]),
    /abc/,
    new Error("secret-error-data"),
    new Uint8Array([1, 2]),
    { nested: new Map([["k", "v"]]) },
    { fn: () => {} },
    { sym: Symbol("s") },
    { arr: [() => {}] },
    { arr: [Symbol("s")] },
    { toJSON() { throw Object.create(null); } },
    { toJSON() { throw { get toString() { throw new Error("secret-tostring"); } }; } },
  ];
  for (const invalid of invalidDataCases) {
    badData = invalid;
    warned.mock.resetCalls();
    errored.mock.resetCalls();
    await assert.rejects(client.call(refuseWithData), error =>
      ProtocolError.isInstance(error)
      && error.code === -32603
      && !/secret-tostring|secret-error-data|Cannot convert/.test(error.message)
      && /^refuseWithData failed\. The app's logs have the cause, under [0-9a-f-]{36}\.$/.test(error.message));
    assert.equal(warned.mock.callCount(), 0);
    assert.equal(errored.mock.callCount(), 1);
    const logged = String(errored.mock.calls[0]!.arguments[0]);
    assert.match(logged, /Should not leak\./);
    assert.match(logged, /invalid-data-original-cause/);
  }
});

test("boundary classification redacts throwing getters/non-string messages and drops invalid CallError data", async t => {
  const warned = t.mock.method(console, "warn", () => {});
  const errored = t.mock.method(console, "error", () => {});
  const client = await openApp(t, app);

  const withGetter = <T extends object>(obj: T, prop: PropertyKey, get: () => unknown): T =>
    Object.defineProperty(obj, prop, { get, configurable: true });
  const baseResult: CallError["result"] = { resultType: "complete", isError: true, content: [{ type: "text", text: "Peer refused." }] };

  for (const badCallData of [{ bad: "\uD800" }, { "\uD800": 1 }, new Map([["k", "v"]]), new Set([1]), { arr: [Symbol("s")] }]) {
    customThrow = new CallError("peer", "op", { ...baseResult, structuredContent: badCallData });
    warned.mock.resetCalls();
    errored.mock.resetCalls();
    await assert.rejects(client.call(throwCustom), error =>
      error instanceof CallError && error.message === "Peer refused." && error.data === undefined);
    assert.equal(warned.mock.callCount(), 1);
    assert.equal(errored.mock.callCount(), 0);
  }

  const secret = "LEAKED_BOUNDARY_GETTER_SECRET";
  const brokenErrors: unknown[] = [
    withGetter(new FnError("Refused."), "data", () => { throw new Error(secret); }),
    withGetter(new FnError("Refused."), "message", () => { throw new Error(secret); }),
    withGetter(new FnError("Refused."), "cause", () => { throw new Error(secret); }),
    withGetter(new FnError("Refused."), "message", () => 12345),
    withGetter(new CallError("peer", "op", baseResult), "message", () => { throw new Error(secret); }),
    withGetter(new CallError("peer", "op", baseResult), "data", () => { throw new Error(secret); }),
    withGetter(new CallError("peer", "op", baseResult), "app", () => { throw new Error(secret); }),
    withGetter(new ProtocolError(1001, "Connect"), "data", () => { throw new Error(secret); }),
    withGetter(new ProtocolError(1001, "Connect", { type: "https://holonlabs.ai/problems/connect-required" }), "message", () => { throw new Error(secret); }),
  ];

  for (const broken of brokenErrors) {
    customThrow = broken;
    warned.mock.resetCalls();
    errored.mock.resetCalls();
    await assert.rejects(client.call(throwCustom), error =>
      ProtocolError.isInstance(error)
      && error.code === -32603
      && !error.message.includes(secret)
      && !error.message.includes("slice")
      && /^throwCustom failed\. The app's logs have the cause, under [0-9a-f-]{36}\.$/.test(error.message));
    assert.equal(warned.mock.callCount(), 0);
    assert.equal(errored.mock.callCount(), 1);
  }
});

test("active traceparent correlates crash references and refusal logs", async t => {
  const warned = t.mock.method(console, "warn", () => {});
  const errored = t.mock.method(console, "error", () => {});
  const origin = await start(t, { default: app });
  const traced = await connectClient(t, `${origin}/mcp`, { headers: { traceparent: TRACEPARENT } });

  await assert.rejects(traced.callTool({ name: "explode", arguments: {} }), {
    code: -32603,
    message: `explode failed. The app's logs have the cause, under ${TRACE}.`,
  });
  const [errHead] = String(errored.mock.calls.at(-1)!.arguments[0]).split("\n");
  assert.equal(errHead, `explode failed (${TRACE})`);

  const refused = await traced.callTool({ name: "refuseWithCause", arguments: {} });
  assert.equal(refused.isError, true);
  const warnText = String(warned.mock.calls.at(-1)!.arguments[0]);
  assert.match(warnText, new RegExp(`^refuseWithCause refused \\(trace_id=${TRACE}\\): Order is locked\\.`));
  assert.match(warnText, /pg_lock_timeout 55P03/);
});

test("CallError relay preserves structured data, drops non-object peer data, and logs peer tag", async t => {
  const warned = t.mock.method(console, "warn", () => {});
  const errored = t.mock.method(console, "error", () => {});
  const { endpoint } = await serve(t, () => {
    const server = new McpServer({ name: "peer", version: "1.0.0" });
    server.registerTool("reserve", {}, () => ({
      isError: true,
      content: [{ type: "text", text: "Only 2 left." }],
      structuredContent: { left: 2, item: "lamp" },
    }));
    server.registerTool("nonObject", {}, () => ({
      isError: true,
      content: [{ type: "text", text: "Plain failure." }],
      structuredContent: "not-an-object",
    }));
    return server;
  });
  peerEndpoint = endpoint;

  const origin = await start(t, { default: app });
  const client = bindApps(about, { app: { tools: [{ name: "relayPeer", inputSchema: { type: "object" } }] } }, { app: { endpoint: `${origin}/mcp` } }).app;

  await assert.rejects(client.relayPeer({ mode: "reserve" }), error => {
    assert.ok(error instanceof CallError);
    assert.equal(error.message, "Only 2 left.");
    assert.deepEqual(error.data, { left: 2, item: "lamp" });
    return true;
  });
  assert.match(String(warned.mock.calls.at(-1)!.arguments[0]), /^relayPeer refused \(peer=peer\.reserve\): Only 2 left\.$/);

  await assert.rejects(client.relayPeer({ mode: "nonObject" }), error => {
    assert.ok(error instanceof CallError);
    assert.equal(error.message, "Plain failure.");
    assert.equal(error.data, undefined);
    return true;
  });
  assert.equal(errored.mock.callCount(), 0);
});

test("Holon gateway RFC 9457 problems convert to Refusal with data, while wire failed tasks and non-problem ProtocolErrors redact as -32603", async t => {
  const warned = t.mock.method(console, "warn", () => {});
  const errored = t.mock.method(console, "error", () => {});
  let response: { result: object } | { error: object } = { error: { code: -32603, message: "boom" } };
  peerEndpoint = await scripted(t, ({ method }) => method === "initialize"
    ? { error: { code: -32601, message: "Method not found" } }
    : response);

  const client = await openApp(t, app);

  const problem1001 = { type: "https://holonlabs.ai/problems/connect-required", title: "Connect account", status: 403, provider: "github" };
  response = { error: { code: 1001, message: "Connect GitHub first.", data: problem1001 } };
  await assert.rejects(client.call(relayPeer, { mode: "problem" }), error =>
    error instanceof CallError && error.message === "Connect GitHub first." && assert.deepEqual(error.data, problem1001) === undefined);
  assert.equal(errored.mock.callCount(), 0);
  assert.match(String(warned.mock.calls.at(-1)!.arguments[0]), /relayPeer refused: Connect GitHub first\.\n  cause: /);

  const problem1002 = { type: "https://holonlabs.ai/problems/delegation-required", title: "Allow app", status: 403 };
  response = { error: { code: 1002, message: "Allow access to peer.", data: problem1002 } };
  await assert.rejects(client.call(relayPeer, { mode: "problem" }), error =>
    error instanceof CallError && error.message === "Allow access to peer." && assert.deepEqual(error.data, problem1002) === undefined);

  response = { error: { code: -32602, message: "Quota reached.", data: { type: "https://holonlabs.ai/problems/fn-error", structuredContent: { limit: 10 } } } };
  await assert.rejects(client.call(relayPeer, { mode: "problem" }), error =>
    error instanceof CallError && error.message === "Quota reached." && assert.deepEqual(error.data, { limit: 10 }) === undefined);

  response = { error: { code: -32602, message: "Quota reached.", data: { type: "https://holonlabs.ai/problems/fn-error" } } };
  await assert.rejects(client.call(relayPeer, { mode: "problem" }), error =>
    error instanceof CallError && error.message === "Quota reached." && error.data === undefined);

  // Non-problem ProtocolError stays a redacted crash.
  warned.mock.resetCalls();
  errored.mock.resetCalls();
  response = { error: { code: 1001, message: "SELECT password FROM users", data: { type: "https://other.example/problem" } } };
  await assert.rejects(client.call(relayPeer, { mode: "problem" }), error =>
    ProtocolError.isInstance(error)
    && !(error instanceof CallError)
    && error.code === -32603
    && error.data === undefined
    && /^relayPeer failed\. The app's logs have the cause, under [0-9a-f-]{36}\.$/.test(error.message));
  assert.equal(warned.mock.callCount(), 0);
  assert.equal(errored.mock.callCount(), 1);

  // Wire task status: "failed" throws ProtocolError and is redacted to -32603 on relay instead of leaking as isError: true.
  warned.mock.resetCalls();
  errored.mock.resetCalls();
  response = {
    result: {
      resultType: "complete",
      taskId: "job:1",
      createdAt: "2026-11-26T15:04:05Z",
      lastUpdatedAt: "2026-11-26T15:04:05Z",
      ttlMs: null,
      status: "failed",
      error: { code: -32001, message: "SELECT secret FROM credentials", data: { sql: "secret" } },
    },
  };
  await assert.rejects(client.call(relayPeer, { mode: "failedTask" }), error =>
    ProtocolError.isInstance(error)
    && !(error instanceof CallError)
    && error.code === -32603
    && error.data === undefined
    && /^relayPeer failed\. The app's logs have the cause, under [0-9a-f-]{36}\.$/.test(error.message));
  assert.equal(warned.mock.callCount(), 0);
  assert.equal(errored.mock.callCount(), 1);
  assert.match(String(errored.mock.calls.at(-1)!.arguments[0]), /SELECT secret FROM credentials/);
});

test("causal abort does not swallow non-abort crashes or unaborted AbortErrors in tools/call or events/poll", async t => {
  const warned = t.mock.method(console, "warn", () => {});
  const errored = t.mock.method(console, "error", () => {});
  void [onAbort, stream];
  const origin = await start(t, { default: app });
  t.after(() => { settled = undefined; });

  const surfaces = [
    {
      label: "tools/call",
      crashPattern: /post-abort cleanup bug/,
      send: (client: Awaited<ReturnType<typeof connectClient>>, signal: AbortSignal) =>
        client.callTool({ name: "onAbort", arguments: {} }, { signal }),
      expectServerAbortError: false,
    },
    {
      label: "events/poll",
      crashPattern: /poll post-abort crash/,
      send: (client: Awaited<ReturnType<typeof connectClient>>, signal: AbortSignal) =>
        client.request({ method: "events/poll", params: { name: "stream", arguments: {}, cursor: "start" } }, z.looseObject({}), { signal }),
      expectServerAbortError: true,
    },
  ] as const;

  const cases = [
    { action: "abort-reason", abort: true, expectLogged: false },
    { action: "abort-error", abort: true, expectLogged: false },
    { action: "crash", abort: true, expectLogged: true },
    { action: "unaborted-abort-error", abort: false, expectLogged: true },
  ] as const;

  for (const surface of surfaces) {
    for (const { action, abort, expectLogged } of cases) {
      abortAction = action;
      waiting = Promise.withResolvers<void>();
      settled = Promise.withResolvers<void>();
      serverError = undefined;
      warned.mock.resetCalls();
      errored.mock.resetCalls();

      const client = await connectClient(t, `${origin}/mcp`);
      const controller = new AbortController();
      const pending = surface.send(client, controller.signal);
      if (abort) {
        await waiting.promise;
        controller.abort();
        await assert.rejects(pending);
      } else {
        await assert.rejects(pending, error =>
          ProtocolError.isInstance(error)
          && error.code === -32603
          && /failed\. The app's logs have the cause/.test(error.message));
      }
      await settled.promise;
      assert.equal(warned.mock.callCount(), 0, `${surface.label} ${action} warn`);
      assert.equal(errored.mock.callCount(), expectLogged ? 1 : 0, `${surface.label} ${action} error`);
      if (expectLogged) {
        assert.match(String(errored.mock.calls[0]!.arguments[0]), abort ? surface.crashPattern : /downstream aborted/);
      }
      if (surface.expectServerAbortError || expectLogged) {
        assert.ok(ProtocolError.isInstance(serverError) && serverError.code === -32603, `${surface.label} ${action} server error: ${String(serverError)}`);
      }
    }
  }
});

test("tasks/update and tasks/cancel decode fn-error refusals to CallError with data, while crashes stay -32603", async t => {
  const warned = t.mock.method(console, "warn", () => {});
  const errored = t.mock.method(console, "error", () => {});
  void [answerJob, cancelJob];
  t.after(() => jobs.clear());

  const person = await openApp(t, app, { principal: { subject: "ada" } });
  const contract = {
    tools: [{ name: "startJob", inputSchema: { type: "object" }, outputSchema: { type: "object" } }],
    annotations: { startJob: { destructiveHint: false } },
    tasks: { startJob: true },
  } as const;
  const client = bindApps(about, { app: contract }, { app: { endpoint: person.url } }).app;

  const asking = await client.startJob.start({ state: "ask" });
  const working = await client.startJob.start({ state: "working" });

  const mutations = [
    {
      label: "tasks/update",
      fnName: "answerJob",
      run: () => asking.result({ elicit: () => ({ action: "accept", content: { drive: "RO" } }) }),
      message: "Drive is read-only.",
      data: { drive: "RO", code: "readonly" },
      causePattern: /EACCES \/mnt\/ro/,
    },
    {
      label: "tasks/cancel",
      fnName: "cancelJob",
      run: () => working.cancel(),
      message: "Already shipped.",
      data: { stage: "shipped" },
      causePattern: /shipment_locked/,
    },
    {
      label: "client.tasks.cancel",
      fnName: "cancelJob",
      run: () => client.tasks.cancel(working.id),
      message: "Already shipped.",
      data: { stage: "shipped" },
      causePattern: /shipment_locked/,
    },
  ] as const;

  for (const mutation of mutations) {
    taskFailMode = "fn-error";
    warned.mock.resetCalls();
    errored.mock.resetCalls();
    await assert.rejects(mutation.run(), error => {
      assert.ok(error instanceof CallError);
      assert.deepEqual([error.app, error.tool, error.cancelled, error.message, error.text], ["app", "startJob", false, mutation.message, mutation.message]);
      assert.deepEqual(error.data, mutation.data);
      assert.equal(error.cause, undefined);
      assert.doesNotMatch(JSON.stringify(error.result), mutation.causePattern);
      return true;
    }, `${mutation.label} refusal`);
    assert.equal(errored.mock.callCount(), 0);
    assert.match(String(warned.mock.calls.at(-1)!.arguments[0]), mutation.causePattern);

    for (const mode of ["bad-data", "crash"] as const) {
      taskFailMode = mode;
      warned.mock.resetCalls();
      errored.mock.resetCalls();
      await assert.rejects(mutation.run(), error =>
        ProtocolError.isInstance(error)
        && !(error instanceof CallError)
        && error.code === -32603
        && error.data === undefined
        && new RegExp(`^${mutation.fnName} failed\\. The app's logs have the cause, under [0-9a-f-]{36}\\.$`).test(error.message),
        `${mutation.label} ${mode}`);
      assert.equal(warned.mock.callCount(), 0);
      assert.equal(errored.mock.callCount(), 1);
    }
  }

  // A stored question naming an unknown update function must be redacted inside the boundary on get and update,
  // while both tasks/cancel and the cancel tool can still cancel the waiting task.
  const broken = jobs.get(asking.id.split(":").slice(1).join(":"))!;
  broken.state = { status: "input_required", id: "q-missing", question: "Ghost?", update: "removed_update" } as TaskState;
  const missingKey = createHash("sha256").update(JSON.stringify(["q-missing", "Ghost?", null])).digest("hex").slice(0, 16);
  for (const [label, run] of [
    ["tasks/get unknown update", () => client.tasks.get(asking.id)],
    ["tasks/update unknown update", () => client.tasks.update(asking.id, { [missingKey]: { action: "accept", content: {} } })],
  ] as const) {
    warned.mock.resetCalls();
    errored.mock.resetCalls();
    await assert.rejects(run(), error =>
      ProtocolError.isInstance(error)
      && error.code === -32603
      && !/removed_update/.test(error.message)
      && /^startJob's task failed\. The app's logs have the cause, under [0-9a-f-]{36}\.$/.test(error.message),
      label);
    assert.equal(warned.mock.callCount(), 0);
    assert.equal(errored.mock.callCount(), 1);
  }
  taskFailMode = "ok";
  await client.tasks.cancel(asking.id);
  jobs.set(broken.job_id, { ...broken, state: { status: "input_required", id: "q-missing", question: "Ghost?", update: "removed_update" } as TaskState });
  await person.call(cancelJob, { job_id: broken.job_id });

  // Named task handles preserve their tool name when a peer uses opaque (unprefixed) task IDs.
  const { endpoint: opaqueEndpoint } = await serve(t, () => {
    const server = new McpServer({ name: "opaque", version: "1.0.0" });
    for (const method of ["tasks/get", "tasks/cancel"] as const) {
      server.server.setRequestHandler(method, { params: z.object({ taskId: z.string() }) }, () => {
        throw new ProtocolError(-32602, "Task locked.", {
          type: "https://holonlabs.ai/problems/fn-error",
          structuredContent: { reason: "locked" },
        });
      });
    }
    return server;
  });
  const opaquePeer = bindApps(about, { peer: peerContract }, { peer: { endpoint: opaqueEndpoint } }).peer;
  const opaqueTask = opaquePeer.job.task("opaque-1");
  for (const [label, run] of [
    ["opaque status", () => opaqueTask.status()],
    ["opaque result", () => opaqueTask.result()],
    ["opaque cancel", () => opaqueTask.cancel()],
  ] as const) {
    await assert.rejects(run(), error =>
      error instanceof CallError && error.app === "peer" && error.tool === "job" && error.message === "Task locked." && error.data && (error.data as { reason?: string }).reason === "locked",
      label);
  }
});

test("peer call aborted by caller disconnect classifies as aborted, not a crash", { timeout: 5_000 }, async t => {
  const errored = t.mock.method(console, "error", () => {});
  const entered = Promise.withResolvers<void>();
  let releasePeer = () => {};
  const { endpoint } = await serve(t, () => {
    const server = new McpServer({ name: "peer", version: "1.0.0" });
    server.registerTool("reserve", {}, async () => {
      entered.resolve();
      await new Promise<void>(resolve => { releasePeer = resolve; });
      return { content: [] };
    });
    return server;
  });
  t.after(() => releasePeer());
  peerEndpoint = endpoint;

  const origin = await start(t, { default: app });
  const caller = await connectClient(t, `${origin}/mcp`);
  const controller = new AbortController();
  settled = Promise.withResolvers<void>();
  const pending = caller.callTool({ name: "relayPeer", arguments: { mode: "reserve" } }, { signal: controller.signal });
  await entered.promise;
  controller.abort();
  await assert.rejects(pending);
  await settled.promise;
  assert.equal(errored.mock.callCount(), 0);
});
