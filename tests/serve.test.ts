import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync, fstatSync, mkdirSync, readdirSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { Agent, createServer, request, type IncomingMessage } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { connect } from "node:net";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { setImmediate as turn, setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { z } from "zod";
import { bindApps, createApps, type AppClient, type CompleteResult, type Untyped } from "holon-sh/runtime";
import { load } from "holon-sh/serve";
import { connectClient, environment, listen, readBody, scripted, serve as serveMcp, spawnServe, start, temporary, withHeaders } from "./helpers.ts";

const identity = { name: "app", version: "1.0.0" };

async function get(origin: string, path: string, method = "GET") {
  const response = await new Promise<IncomingMessage>(resolve => request(origin, { path, method }, resolve).end());
  const { "content-type": type, "x-content-type-options": sniffing } = response.headers;
  return { status: response.statusCode, type, sniffing, body: (await readBody(response)).toString() };
}

const context = (claims: object) => `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
const signedIn = (sub: string, exp = Math.floor(Date.now() / 1000) + 300) => ({ "x-holon-context": context({ exp, principal: { iss: "https://issuer.example", sub } }) });

/** Runs `act` while an app is answering a request with `headers`, and settles as it does once the request has ended. */
async function during<T>(t: TestContext, headers: Record<string, string>, act: (request: Request) => Promise<T>, { signal, variables = { HOLON_PLATFORM: "1" } }: { signal?: AbortSignal; variables?: Record<string, string> } = {}): Promise<T> {
  let acted!: Promise<T>;
  const origin = await start(t, { default: { fetch: request => (acted = act(request)).then(() => new Response(), () => new Response()) } }, variables);
  await fetch(`${origin}/mcp`, { method: "POST", headers, signal }).catch(() => {});
  return acted;
}

test("serve runs an app without Holon: its MCP endpoint and its page", { timeout: 10000 }, async t => {
  const root = temporary(t);
  mkdirSync(join(root, "web"));
  const files = [["web/index.html", "<p>page</p>"], ["web/app.mjs", "page()"], ["web/data", "bytes"], ["web/.env", "hidden"], ["secret", "outside"]];
  for (const [name, text] of files) writeFileSync(join(root, name!), text!);
  symlinkSync(join(root, "secret"), join(root, "web/escape"));
  const left = Promise.withResolvers<void>();
  const event = new TextEncoder().encode("data: {}\n\n");
  const fetch = async () => new Response(new ReadableStream({ start: stream => stream.enqueue(event), cancel: left.resolve }));
  const origin = await start(t, { default: { fetch }, frontend: pathToFileURL(join(root, "web/")) });

  const listening = request(`${origin}/mcp/idle`, { method: "POST" }).end();
  await once(listening, "response");
  listening.destroy();
  await left.promise;

  const page = { status: 200, sniffing: "nosniff" };
  const { body: _, ...head } = await get(origin, "/app.mjs", "HEAD");
  assert.deepEqual(head, { ...page, type: "text/javascript; charset=utf-8" });
  assert.deepEqual(await get(origin, "/data"), { ...page, type: "application/octet-stream", body: "bytes" });
  const ranges = [["bytes=0-1", 206, "by", "bytes 0-1/5"], ["bytes=-2", 206, "es", "bytes 3-4/5"], ["bytes=3-", 206, "es", "bytes 3-4/5"], ["bytes=1-99", 206, "ytes", "bytes 1-4/5"], ["bytes=5-", 416, "", "bytes */5"], ["bytes=0-1,3-4", 200, "bytes", undefined]] as const;
  for (const [range, status, body, contentRange] of ranges) {
    const response = await globalThis.fetch(`${origin}/data`, { headers: { range } });
    assert.deepEqual([response.status, await response.text(), response.headers.get("content-range") ?? undefined, response.headers.get("accept-ranges")], [status, body, contentRange, "bytes"], range);
  }
  assert.equal((await globalThis.fetch(`${origin}/data`)).headers.get("content-length"), "5");
  const missing = [["/", "POST"], ["/.env"], ["/%2Eenv"], ["/escape"]];
  for (const [path, method] of missing) assert.equal((await get(origin, path!, method)).status, 404, `${method ?? "GET"} ${path}`);
});

test("serve answers a HEAD and a byte range of a page file too large to hold in memory", { timeout: 10000 }, async t => {
  const root = temporary(t);
  const size = 3 * 1024 ** 3;
  writeFileSync(join(root, "video.mp4"), "");
  truncateSync(join(root, "video.mp4"), size - 3); // A hole, which takes no space on disk.
  appendFileSync(join(root, "video.mp4"), "end");
  const origin = await start(t, { default: { fetch: async () => new Response() }, frontend: pathToFileURL(root) });
  const head = await fetch(`${origin}/video.mp4`, { method: "HEAD" });
  assert.deepEqual([head.status, head.headers.get("content-length")], [200, `${size}`]);
  const range = await fetch(`${origin}/video.mp4`, { headers: { range: "bytes=-3" } });
  assert.deepEqual([range.status, range.headers.get("content-range"), await range.text()], [206, `bytes ${size - 3}-${size - 1}/${size}`, "end"]);
});

test("a page file cut short during its download ends the connection, and a client that leaves releases the file", { timeout: 10000 }, async t => {
  const root = temporary(t);
  const file = join(root, "video.mp4");
  const size = 64 * 1024 ** 2; // More than the sockets hold, so the server is still sending while the client does not read.
  writeFileSync(file, "");
  truncateSync(file, size);
  const { dev, ino } = statSync(file);
  const open = () => readdirSync("/dev/fd").some(fd => {
    try {
      const held = fstatSync(Number(fd));
      return held.dev === dev && held.ino === ino;
    } catch {
      return false; // The descriptor that listed the directory.
    }
  });
  // Node closes a forgotten file when it collects the handle, and warns.
  const forgotten: Error[] = [];
  const warned = (warning: Error) => { if (/garbage collection/.test(warning.message)) forgotten.push(warning); };
  process.on("warning", warned);
  t.after(() => process.off("warning", warned));
  const released = async () => {
    while (open()) await turn();
    for (let i = 0; i < 3; i++) await turn();
    assert.deepEqual(forgotten, []);
  };
  const origin = await start(t, { default: { fetch: async () => new Response() }, frontend: pathToFileURL(root) });

  const leaving = connect(Number(new URL(origin).port), "127.0.0.1");
  leaving.write("GET /video.mp4 HTTP/1.1\r\nHost: app\r\n\r\n".repeat(2));
  await once(leaving, "readable");
  assert.ok(open());
  leaving.destroy();
  await released();

  const response = await new Promise<IncomingMessage>(resolve => request(`${origin}/video.mp4`, resolve).end());
  assert.equal(response.headers["content-length"], `${size}`);
  truncateSync(file, 0);
  await assert.rejects(readBody(response), { code: "ECONNRESET" });
  await released();
});

test("serve serves pre-built Markdown twins from frontend/web when Accept prefers Markdown, and Markdown 404s", { timeout: 10000 }, async t => {
  const root = temporary(t);
  mkdirSync(join(root, "web"));
  writeFileSync(join(root, "web/index.html"), "<h1>Hi</h1>");
  writeFileSync(join(root, "web/index.md"), "# Hi\n");
  const origin = await start(t, { default: { fetch: async () => new Response() }, frontend: pathToFileURL(root) });
  const html = await globalThis.fetch(`${origin}/`);
  assert.equal(html.headers.get("vary"), "Accept");
  assert.equal(html.headers.get("link"), '<./index.md>; rel="alternate"; type="text/markdown"');
  assert.equal(await html.text(), "<h1>Hi</h1>");

  const md = await globalThis.fetch(`${origin}/`, { headers: { accept: "text/markdown, text/html;q=0.9" } });
  assert.equal(md.headers.get("content-type"), "text/markdown; charset=utf-8");
  assert.equal(md.headers.get("vary"), "Accept");
  assert.equal(await md.text(), "# Hi\n");

  const notFound = await globalThis.fetch(`${origin}/docs/missing`, { headers: { accept: "text/markdown" } });
  assert.equal(notFound.status, 404);
  assert.equal(notFound.headers.get("content-type"), "text/markdown; charset=utf-8");
  assert.match(await notFound.text(), /\[..\/index\.md\]\(\.\.\/index\.md\)/);
  const missing = await globalThis.fetch(`${origin}/missing`, { headers: { accept: "text/markdown" } });
  assert.match(await missing.text(), /\[\.\/index\.md\]\(\.\/index\.md\)/);
});

test("serve does not follow a web/ that links out of frontend", { timeout: 10000 }, async t => {
  const root = temporary(t);
  const outside = join(root, "outside");
  const linked = join(root, "linked");
  mkdirSync(outside);
  mkdirSync(linked);
  writeFileSync(join(outside, "index.html"), "<h1>Secret</h1>");
  symlinkSync(outside, join(linked, "web"));
  const origin = await start(t, { default: { fetch: async () => new Response() }, frontend: pathToFileURL(`${linked}/`) });
  assert.equal((await get(origin, "/")).status, 404);
});

test("inside Holon a tool reads its caller from the waypoint's headers, elsewhere every request is anonymous, and the app sees none of them", { timeout: 10000 }, async t => {
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "app", version: "1.0.0" });
    server.registerTool("inspect", {}, ctx => ({ content: [{ type: "text", text: JSON.stringify({
      authInfo: ctx.http?.authInfo ?? null,
      headers: [...ctx.http!.req!.headers.keys()],
    }) }] }));
    return server;
  });
  const inspect = async (origin: string, headers: Record<string, string>) => {
    const { app } = bindApps(identity, { app: null }, { app: { endpoint: `${origin}/mcp`, fetch: withHeaders(headers), authProvider: { token: async () => "client-secret" } } });
    const [content] = (await app.tools.call({ name: "inspect", arguments: {} }) as CompleteResult<unknown>).content;
    return content?.type === "text" && JSON.parse(content.text);
  };
  const inside = await start(t, { default: handler }, { HOLON_PLATFORM: "1" });
  const outside = await start(t, { default: handler });

  const claims = { email: "alice@example.com", email_verified: true };
  const sub = "s".repeat(12288);
  const principal = { iss: "https://issuer.example", sub, client_id: "web", scope: " read  write ", claims, act: { sub: "agent" } };
  const caller = { app: "reporter", session: "session", identifier: "dev_reporter_session_99891b07" };
  const sent = { "x-holon-context": context({ principal }), "x-holon-caller": "session/reporter" };
  for (const [origin, headers, authInfo] of [
    [inside, sent, { token: "", clientId: "web", scopes: ["read", "write"], extra: { iss: "https://issuer.example", sub, claims, act: { sub: "agent" }, caller } }],
    [inside, { ...sent, ...signedIn("alice") }, { token: "", clientId: "", scopes: [], extra: { iss: "https://issuer.example", sub: "alice", caller } }],
    [inside, { ...sent, "x-holon-context": context({}) }, { token: "", clientId: "session/reporter", scopes: [], extra: { caller } }],
    [inside, {}, null],
    [outside, sent, null],
  ] as const) {
    const observed = await inspect(origin, { ...headers, "x-holon-other": "forged" });
    assert.deepEqual(observed.authInfo, authInfo);
    assert.deepEqual(observed.headers.filter((name: string) => name === "authorization" || name.startsWith("x-holon-")), []);
  }
});

test("a malformed Holon context is a bad request", { timeout: 10000 }, async t => {
  const origin = await start(t, { default: { fetch: async () => new Response() } }, { HOLON_PLATFORM: "1" });
  const token = (payload: string) => `e30.${Buffer.from(payload).toString("base64url")}.signature`;
  const caller = "session/reporter";
  for (const headers of [
    ["x-holon-context", context({}), "x-holon-context", context({})],
    ["x-holon-caller", caller, "x-holon-caller", caller],
    ["x-holon-caller", "reporter"],
    ["x-holon-caller", "session/reporter/extra"],
    ["x-holon-caller", "Session/reporter"],
    ["x-holon-caller", "production/platform"],
    ["x-holon-context", "e30.e30=.signature"],
    ["x-holon-context", token("person")],
    ["x-holon-context", token("[]")],
    ["x-holon-context", context({ principal: 1 })],
    ["x-holon-context", context({ principal: { iss: "https://issuer.example" } })],
    ["x-holon-context", context({ principal: { iss: "", sub: "alice" } })],
    ["x-holon-context", context({ principal: { iss: 1, sub: "alice" } })],
    ["x-holon-context", context({ principal: { iss: "https://issuer.example", sub: "alice", claims: [] } })],
  ]) {
    const response = await new Promise<IncomingMessage>((resolve, reject) =>
      request(`${origin}/mcp`, { method: "POST", headers: ["host", new URL(origin).host, ...headers] }, resolve).on("error", reject).end("{}"));
    response.resume();
    assert.equal(response.statusCode, 400, JSON.stringify(headers));
  }
});

async function dependency(t: TestContext) {
  const sent = new Set<string>();
  const { endpoint } = await serveMcp(t, () => {
    const server = new McpServer({ name: "peer", version: "1.0.0" });
    server.registerTool("ping", {}, () => ({ content: [] }));
    return server;
  }, ({ headers }) => sent.add(["x-holon-subject", "x-holon-actor", "x-holon-context", "authorization"].map(name => headers[name] ?? "-").join(" ")));
  environment(t, { PEER_MCP_URL: endpoint, PEER_MCP_TOKEN: "peer-secret" });
  const apps = createApps(identity, { peer: null }, "app");
  const ping = ({ peer }: { peer: AppClient<Untyped> } = apps) => peer.tools.call({ name: "ping", arguments: {} });
  const received = () => { const seen = [...sent]; sent.clear(); return seen; };
  return { endpoint, apps, ping, received };
}

const asApp = ["- - - Bearer peer-secret"];

test("a dependency call acts for the request's caller, actAs's subject, or the app, and an explicit binding for none of them", { timeout: 10000 }, async t => {
  const { endpoint, apps, ping, received } = await dependency(t);
  assert.throws(() => apps.actAs("  "), TypeError);
  for (const view of [apps.actAs("bob"), apps.asApp()]) assert.deepEqual(Object.keys(view).sort(), ["app", "peer"]);
  // No request is active here, and nothing in this process serves on Holon.
  await ping(apps.actAs("bob"));
  assert.deepEqual(received(), ["bob - - Bearer peer-secret"]);
  const alice = signedIn("alice");
  const asAlice = [`- - ${alice["x-holon-context"]} Bearer peer-secret`];
  await during(t, alice, async () => {
    for (const [clients, headers] of [
      [apps, asAlice],
      [apps.actAs("bob", { actor: "onboarding" }), ["bob onboarding - Bearer peer-secret"]],
      [apps.actAs("bob", { actor: "app" }), ["bob - - Bearer peer-secret"]],
      [apps.actAs("bob", { actor: "  " }), ["bob - - Bearer peer-secret"]],
      [apps.asApp(), asApp],
      [bindApps(identity, { peer: null }, { peer: { endpoint } }), ["- - - -"]],
    ] as const) {
      await ping(clients);
      assert.deepEqual(received(), headers);
    }
  });

  const pull = async (stream: ReadableStreamDefaultController) => { await ping(); stream.close(); };
  const streaming = await start(t, { default: { fetch: async () => new Response(new ReadableStream({ pull }, { highWaterMark: 0 })) } }, { HOLON_PLATFORM: "1" });
  await (await fetch(`${streaming}/mcp`, { method: "POST", headers: alice })).text();
  assert.deepEqual(received(), asAlice);
});

test("a signed-in caller's identity ends with the request, a disconnect or its expiry, after which only actAs and asApp call", { timeout: 10000 }, async t => {
  const { apps, ping, received } = await dependency(t);
  const ended = Promise.withResolvers<void>();
  const { late } = await during(t, signedIn("alice"), async () => ({
    late: [apps, apps.actAs("bob"), apps.asApp()].map(clients => ended.promise.then(() => ping(clients))),
  }));
  received();
  ended.resolve();
  await assert.rejects(late[0]!, /after its request has ended/);
  await Promise.all(late.slice(1));
  assert.deepEqual(received().sort(), [...asApp, "bob - - Bearer peer-secret"]);

  const controller = new AbortController();
  await during(t, signedIn("alice"), request => new Promise<void>(resolve => {
    request.signal.addEventListener("abort", () => resolve(assert.rejects(ping(), /after its request has ended/)));
    controller.abort();
  }), { signal: controller.signal });
  await during(t, signedIn("alice", 1), () => assert.rejects(ping(), { name: "ToolError", message: /^The caller's identity has expired/ }));
  await assert.rejects(ping(), /outside an active request/);
  assert.deepEqual(received(), []);
});

test("a call to another app stops when the caller of the request that made it hangs up, unless actAs or asApp made it", { timeout: 10000 }, async t => {
  const peer = new Map<string, { reached: PromiseWithResolvers<void>; left: PromiseWithResolvers<void>; answer: PromiseWithResolvers<void> }>();
  const { endpoint } = await serveMcp(t, () => {
    const server = new McpServer({ name: "peer", version: "1.0.0" });
    server.registerTool("wait", { inputSchema: z.object({ for: z.string() }) }, async ({ for: whom }, ctx) => {
      const { reached, left, answer } = peer.get(whom)!;
      ctx.mcpReq.signal.addEventListener("abort", () => left.resolve());
      reached.resolve();
      await answer.promise;
      return { content: [] };
    });
    return server;
  });
  environment(t, { PEER_MCP_URL: endpoint });
  const apps = createApps(identity, { peer: null });
  const wait = (whom: string, { peer: app }: { peer: AppClient<Untyped> } = apps) => {
    peer.set(whom, { reached: Promise.withResolvers(), left: Promise.withResolvers(), answer: Promise.withResolvers() });
    return app.tools.call({ name: "wait", arguments: { for: whom } });
  };
  for (const [headers, variables] of [[signedIn("alice"), { HOLON_PLATFORM: "1" }], [{ "x-holon-context": context({}) }, { HOLON_PLATFORM: "1" }], [{}, {}]] as const) {
    const caller = new AbortController();
    const { kept } = await during(t, headers, async () => {
      const inherited = assert.rejects(wait("the caller"));
      const kept = [wait("bob", apps.actAs("bob")), wait("the app", apps.asApp())];
      await Promise.all([...peer.values()].map(({ reached }) => reached.promise));
      caller.abort();
      await inherited;
      await peer.get("the caller")!.left.promise;
      return { kept };
    }, { signal: caller.signal, variables });
    for (const { answer } of peer.values()) answer.resolve();
    await Promise.all(kept);

    // One nobody waits for goes on when the request that made it is answered.
    const { unawaited } = await during(t, headers, async () => {
      const unawaited = wait("nobody");
      await peer.get("nobody")!.reached.promise;
      return { unawaited };
    }, { variables });
    peer.get("nobody")!.answer.resolve();
    await unawaited;
  }
});

test("a wait for a task and a watch of a read stop between two requests too, when their caller hangs up", { timeout: 10000 }, async t => {
  const asked: string[] = [];
  const working = { resultType: "complete", taskId: "1", status: "working", createdAt: "2026-11-26T15:04:05Z", lastUpdatedAt: "2026-11-26T15:04:05Z", ttlMs: null, pollIntervalMs: 60_000 };
  environment(t, { PEER_MCP_URL: await scripted(t, ({ method }) => {
    asked.push(method);
    if (method === "tasks/get") return { result: working };
    return method === "tools/call" ? { result: { resultType: "complete", content: [{ type: "text", text: "1" }] } } : { error: { code: -32601, message: "Method not found" } };
  }) });
  const tools = ["pack", "count"].map(name => ({ name, inputSchema: { type: "object" } }) as const);
  const { peer } = createApps(identity, { peer: { tools, returns: { pack: "text", count: "text" }, tasks: { pack: true }, reads: { count: true } } }) as unknown as { peer: AppClient<Untyped> & {
    pack: { task(id: string): { result(): Promise<unknown> } };
    count: { watch(input: {}, onChange: (count: unknown) => void): Promise<void> };
  } };
  const caller = new AbortController();
  await during(t, {}, async () => {
    const read = Promise.withResolvers<unknown>();
    const waits = [peer.pack.task("1").result(), peer.count.watch({}, read.resolve)].map(wait => assert.rejects(wait, { name: "AbortError" }));
    assert.equal(await read.promise, "1");
    while (!asked.includes("tasks/get")) await turn();
    await pause(50);
    caller.abort();
    await Promise.all(waits);
  }, { signal: caller.signal });
  assert.deepEqual(asked.filter(method => method === "tasks/get" || method === "tools/call").toSorted(), ["tasks/get", "tools/call"]);
});

test("a call that goes on keeps its caller's identity for as long as Holon exchanges it, and a subscription ends with it", { timeout: 10000 }, async t => {
  const { ping, received } = await dependency(t);
  const [first, next] = [2, 60].map(seconds => signedIn("alice", Date.now() / 1000 + seconds)["x-holon-context"]);
  const asked: string[] = [];
  const platform = await listen(t, createServer(async (req, res) => {
    const body = await text(req);
    if (req.url !== "/auth/token") {
      const { id, method } = JSON.parse(body);
      const events = method === "events/list" ? [{ name: "said", delivery: ["poll"], inputSchema: { type: "object" }, payloadSchema: {} }] : [];
      return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result: { resultType: "complete", events, cursor: "1" } }));
    }
    asked.push(body);
    res.writeHead(asked.length === 1 ? 200 : 400).end(JSON.stringify({ access_token: next, expires_in: 2 }));
  }));
  environment(t, { HOLON_APPS_URL: new URL(platform).origin, ROOM_MCP_URL: platform });
  await during(t, { "x-holon-context": first! }, async () => {
    await pause(1500);
    await ping();
    assert.deepEqual(received(), [`- - ${next} Bearer peer-secret`]);
    const subscription = await createApps(identity, { room: null }).room.events.subscribe("said", {});
    const ended = { name: "ToolError", message: /^The caller's identity has expired/ };
    await assert.rejects(subscription[Symbol.asyncIterator]().next(), ended);
    await assert.rejects(ping(), ended);
  });
  assert.equal(asked[0], `${new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:token-exchange", subject_token: first!, subject_token_type: "urn:ietf:params:oauth:token-type:jwt" })}`);
});

test("an anonymous request's background calls, and any outside Holon, go on after it ends", { timeout: 10000 }, async t => {
  const { ping, received } = await dependency(t);
  for (const [variables, headers] of [[{ HOLON_PLATFORM: "1" }, { "x-holon-context": context({}) }], [{}, {}]] as const) {
    const ended = Promise.withResolvers<void>();
    const { late } = await during(t, headers, async () => ({ late: ended.promise.then(() => ping()) }), { variables });
    ended.resolve();
    await late;
    assert.deepEqual(received(), asApp);
  }
});

test("an environment-bound subscription or watch ends with its signed-in request, unless actAs is used", { timeout: 10000 }, async t => {
  const events = new EventsExtension();
  const said = events.registerEvent("room.said", { emitOnly: true, inputSchema: z.object({}), payloadSchema: z.object({}) });
  const uri = "orders://summary";
  const { endpoint } = await serveMcp(t, () => {
    const server = new McpServer({ name: "peer", version: "1.0.0" }, { capabilities: { resources: { subscribe: true } }, extensions: [events] });
    server.registerResource("summary", uri, {}, () => ({ ttlMs: 0, cacheScope: "private", contents: [{ uri, text: "{}" }] }));
    return server;
  });
  environment(t, { PEER_MCP_URL: endpoint });
  const apps = createApps(identity, { peer: { tools: [], resources: [{ name: uri }], events: [{ name: "room.said" }] } });
  const { peer } = apps;
  const watch = (onChange = () => {}) => {
    const watching = peer.resources[uri].watch(onChange);
    watching.catch(() => {});
    return watching;
  };
  const stop = new AbortController();
  t.after(() => stop.abort());

  const { implicit, explicit, watching } = await during(t, signedIn("alice"), async () => {
    const read = Promise.withResolvers<void>();
    const watching = watch(read.resolve);
    await read.promise;
    const implicit = (await peer.events.subscribe("room.said", {}))[Symbol.asyncIterator]();
    await said.emit({ eventId: "during", data: {} });
    assert.equal((await implicit.next()).value.eventId, "during");
    const explicit = await apps.actAs("alice").peer.events.subscribe("room.said", {}, { signal: stop.signal });
    return { implicit, explicit: explicit[Symbol.asyncIterator](), watching: { settled: watching } };
  });
  assert.equal((await implicit.next()).done, true);
  await assert.rejects(watching.settled, /after its request has ended/);
  await said.emit({ eventId: "after", data: {} });
  assert.equal((await explicit.next()).value.eventId, "after");

  // Those of an anonymous request end when its caller hangs up.
  const caller = new AbortController();
  await during(t, {}, async () => {
    const read = Promise.withResolvers<void>();
    const watching = watch(read.resolve);
    await read.promise;
    const next = (await peer.events.subscribe("room.said", {}))[Symbol.asyncIterator]().next();
    caller.abort();
    assert.equal((await next).done, true);
    await assert.rejects(watching, { name: "AbortError" });
  }, { signal: caller.signal });

  // A watch that is still discovering its server ends too.
  const discovering = Promise.withResolvers<undefined>();
  environment(t, { PEER_MCP_URL: await scripted(t, () => { discovering.resolve(undefined); return undefined; }) });
  const stalled = await during(t, signedIn("alice"), async () => {
    const settled = watch();
    await discovering.promise;
    return { settled };
  });
  await assert.rejects(stalled.settled, /after its request has ended/);
});

test("holon-serve runs an app's module until SIGTERM and exits cleanly, and load takes only a module serve can run", { timeout: 10000 }, async t => {
  const root = temporary(t);
  writeFileSync(join(root, "plain.mjs"), "export default {};");
  writeFileSync(join(root, "named.mjs"), "export default { fetch() {} }; export const frontend = 'web';");
  await assert.rejects(load(join(root, "plain.mjs")));
  await assert.rejects(load(join(root, "named.mjs")));

  const { child, origin } = await spawnServe(t, join(import.meta.dirname, "fixtures/app.ts"));
  const exited = once(child, "exit");
  assert.equal((await get(origin, "/")).body, "<p>fixture</p>");
  const client = await connectClient(t, `${origin}/mcp`);
  const active = new Promise<void>(resolve => client.setNotificationHandler("notifications/events/active", { params: z.any() }, () => resolve()));
  client.request({ method: "events/stream", params: { name: "ticked", arguments: {} } }, z.any()).catch(() => {});
  await active;
  child.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
});

test("on SIGTERM serve ends its clients' streams, answers the call in flight before it exits, and cuts one still running after 50 seconds", { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  syncBuiltinESMExports();
  t.after(() => { t.mock.timers.reset(); syncBuiltinESMExports(); });
  const exited = t.mock.method(process, "exit", (() => {}) as typeof process.exit).mock;
  for (const cut of [false, true]) {
    const started = Promise.withResolvers<AbortSignal>();
    const answer = Promise.withResolvers<void>();
    const handler = createMcpHandler(() => {
      const server = new McpServer({ name: "app", version: "1.0.0" }, { capabilities: { tools: { listChanged: true } } });
      server.registerTool("work", {}, async ctx => {
        started.resolve(ctx.mcpReq.signal);
        await answer.promise;
        return { content: [{ type: "text", text: "done" }] };
      });
      return server;
    });
    const origin = await start(t, { default: handler });
    const { app } = bindApps(identity, { app: null }, { app: { endpoint: `${origin}/mcp` } });
    const work = () => app.tools.call({ name: "work", arguments: {} });
    const working = work();
    working.catch(() => {});
    const signal = await started.promise;
    const { closed } = await (await connectClient(t, `${origin}/mcp`)).listen({ toolsListChanged: true });
    exited.resetCalls();
    const exit = new Promise<void>(resolve => exited.mockImplementation((() => resolve()) as typeof process.exit));
    process.emit("SIGTERM");
    await closed;
    t.mock.timers.tick(49_999);
    await assert.rejects(work());
    assert.deepEqual([signal.aborted, exited.callCount()], [false, 0]);
    if (cut) {
      t.mock.timers.tick(1);
      await assert.rejects(working);
      assert.equal(signal.aborted, true);
    } else {
      answer.resolve();
      assert.partialDeepStrictEqual(await working, { content: [{ text: "done" }] });
    }
    await exit;
  }
});

test("on SIGTERM serve refuses a request that comes on the connection of a call in flight", { timeout: 10000 }, async t => {
  const exit = new Promise<void>(resolve => t.mock.method(process, "exit", (() => resolve()) as typeof process.exit));
  const started = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const paths: string[] = [];
  const origin = await start(t, { default: { fetch: async ({ url }) => {
    paths.push(new URL(url).pathname);
    started.resolve();
    await answer.promise;
    return new Response("done");
  } } });
  const socket = connect(Number(new URL(origin).port), "127.0.0.1");
  const answered = readBody(socket);
  const send = (path: string) => socket.write(`POST ${path} HTTP/1.1\r\nhost: localhost\r\ncontent-length: 2\r\n\r\n{}`);
  send("/mcp/held");
  await started.promise;
  process.emit("SIGTERM");
  send("/mcp/late");
  await pause(50);
  answer.resolve();
  assert.deepEqual(String(await answered).match(/HTTP\/1\.1 \d+/g), ["HTTP/1.1 200", "HTTP/1.1 503"]);
  assert.deepEqual(paths, ["/mcp/held"]);
  await exit;
});

test("serve closes a connection whose request body the app left unread, and keeps one without a body", { timeout: 10000 }, async t => {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const origin = await start(t, { default: { fetch: async () => new Response("too large", { status: 413 }) } });
  const send = async (path: string, body?: string) => {
    const response = await new Promise<IncomingMessage>((resolve, reject) => request(`${origin}${path}`, { method: body ? "POST" : "GET", agent }, resolve).on("error", reject).end(body));
    return [response.statusCode, response.headers.connection === "close", (await readBody(response)).toString()];
  };
  assert.deepEqual(await send("/mcp", "x".repeat(4096)), [413, true, "too large"]);
  assert.deepEqual(await send("/missing"), [404, false, ""]);
});
