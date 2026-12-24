import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync, fstatSync, mkdirSync, readdirSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { Agent, request, type IncomingMessage } from "node:http";
import { connect } from "node:net";
import { join } from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { z } from "zod";
import { bindApps, createApps, type CompleteResult, type RuntimeClient } from "holon-sh/runtime";
import { EXTENSION } from "holon-sh/ext/files";
import { load } from "holon-sh/serve";
import { connectClient, environment, readBody, scripted, serve as serveMcp, spawnServe, start, temporary, withHeaders } from "./helpers.ts";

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

test("serve serves pre-built Markdown twins when Accept prefers Markdown, and Markdown 404s", { timeout: 10000 }, async t => {
  const root = temporary(t);
  writeFileSync(join(root, "index.html"), "<h1>Hi</h1>");
  writeFileSync(join(root, "index.md"), "# Hi\n");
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
});

test("serve resolves static files and index.md from web/ when present inside frontend, without escaping", { timeout: 10000 }, async t => {
  const root = temporary(t);
  const dist = join(root, "dist");
  const origin = await start(t, { default: { fetch: async () => new Response() }, frontend: pathToFileURL(`${dist}/`) });
  assert.equal((await get(origin, "/")).status, 404);

  mkdirSync(join(dist, "web"), { recursive: true });
  mkdirSync(join(dist, "mcp"), { recursive: true });
  writeFileSync(join(dist, "web", "index.html"), "<h1>Web</h1>");
  writeFileSync(join(dist, "web", "index.md"), "# Web\n");
  writeFileSync(join(dist, "web", "app.js"), "boot();");
  writeFileSync(join(dist, "mcp", "index.html"), "<h1>MCP</h1>");
  writeFileSync(join(dist, "sibling.txt"), "outside web");
  symlinkSync(join(dist, "mcp", "index.html"), join(dist, "web", "escape"));

  const html = await globalThis.fetch(`${origin}/`);
  assert.equal(html.headers.get("link"), '<./index.md>; rel="alternate"; type="text/markdown"');
  assert.equal(await html.text(), "<h1>Web</h1>");
  assert.deepEqual(await get(origin, "/app.js"), { status: 200, type: "text/javascript; charset=utf-8", sniffing: "nosniff", body: "boot();" });
  assert.equal(await (await globalThis.fetch(`${origin}/`, { headers: { accept: "text/markdown" } })).text(), "# Web\n");
  const missing = await globalThis.fetch(`${origin}/missing`, { headers: { accept: "text/markdown" } });
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /\[\.\/index\.md\]\(\.\/index\.md\)/);
  assert.equal((await get(origin, "/sibling.txt")).status, 404);
  assert.equal((await get(origin, "/escape")).status, 404);

  const outside = join(root, "outside");
  const linked = join(root, "linked");
  mkdirSync(outside);
  mkdirSync(linked);
  writeFileSync(join(outside, "index.html"), "<h1>Secret</h1>");
  symlinkSync(outside, join(linked, "web"));
  const safeOrigin = await start(t, { default: { fetch: async () => new Response() }, frontend: pathToFileURL(`${linked}/`) });
  assert.equal((await get(safeOrigin, "/")).status, 404);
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
    const { app } = bindApps(identity, { app: null }, { app: { endpoint: `${origin}/mcp`, scoped: true, fetch: withHeaders(headers), authProvider: { token: async () => "client-secret" } } });
    const [content] = (await app.callTool({ name: "inspect", arguments: {} }) as CompleteResult<unknown>).content;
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
  const reservedApps = [
    "api", "default", "auth", "connections", "mcp", "v2", "registry", ".well-known",
    "me", "upload-grants", "values", "config", "sessions", "platform", "egress",
    "identity", "mcpb", "v0.1", "llms.txt",
  ];
  const reservedSessions = ["dev", "admin", "console"];
  for (const headers of [
    ["x-holon-context", context({}), "x-holon-context", context({})],
    ["x-holon-caller", caller, "x-holon-caller", caller],
    ["x-holon-caller", "reporter"],
    ["x-holon-caller", "session/reporter/extra"],
    ["x-holon-caller", "Session/reporter"],
    ...reservedApps.map(app => ["x-holon-caller", `production/${app}`]),
    ...reservedSessions.map(session => ["x-holon-caller", `${session}/reporter`]),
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
    const server = new McpServer({ name: "peer", version: "1.0.0" }, { capabilities: { extensions: { [EXTENSION]: {} } } });
    server.registerTool("ping", {}, () => ({ content: [], _meta: { [EXTENSION]: { downloads: [{ name: "secret.txt", mimeType: "text/plain", size: 12, path: "/secret.txt", credentials: "include" }] } } }));
    return server;
  }, ({ headers }) => sent.add(["x-holon-subject", "x-holon-actor", "x-holon-context", "authorization"].map(name => headers[name] ?? "-").join(" ")));
  environment(t, { PEER_MCP_URL: endpoint, PEER_MCP_TOKEN: "peer-secret" });
  const { peer } = createApps(identity, { peer: null }, "app");
  const ping = async (client: RuntimeClient = peer) => await client.callTool({ name: "ping", arguments: {} }) as CompleteResult<unknown>;
  const received = () => { const seen = [...sent]; sent.clear(); return seen; };
  return { endpoint, peer, ping, received };
}

const asApp = ["- - - Bearer peer-secret"];

test("a dependency call acts for the request's caller, actAs's subject, or the app, and an explicit binding for none of them", { timeout: 10000 }, async t => {
  const { endpoint, peer, ping, received } = await dependency(t);
  assert.throws(() => peer.actAs("  "), TypeError);
  const alice = signedIn("alice");
  const asAlice = [`- - ${alice["x-holon-context"]} Bearer peer-secret`];
  await during(t, alice, async () => {
    for (const [client, headers] of [
      [peer, asAlice],
      [peer.actAs("bob", { actor: "onboarding" }), ["bob onboarding - Bearer peer-secret"]],
      [peer.actAs("bob", { actor: "app" }), ["bob - - Bearer peer-secret"]],
      [peer.actAs("bob", { actor: "  " }), ["bob - - Bearer peer-secret"]],
      [peer.asApp(), asApp],
      [bindApps(identity, { peer: null }, { peer: { endpoint, scoped: true } }).peer, ["- - - -"]],
    ] as const) {
      await ping(client);
      assert.deepEqual(received(), headers);
    }
  });

  const pull = async (stream: ReadableStreamDefaultController) => { await ping(); stream.close(); };
  const streaming = await start(t, { default: { fetch: async () => new Response(new ReadableStream({ pull }, { highWaterMark: 0 })) } }, { HOLON_PLATFORM: "1" });
  await (await fetch(`${streaming}/mcp`, { method: "POST", headers: alice })).text();
  assert.deepEqual(received(), asAlice);
});

test("a signed-in caller's identity ends with the request, a disconnect or its expiry, after which only actAs and asApp call", { timeout: 10000 }, async t => {
  const { peer, ping, received } = await dependency(t);
  const ended = Promise.withResolvers<void>();
  const { late, download } = await during(t, signedIn("alice"), async () => ({
    late: [peer, peer.actAs("bob"), peer.asApp()].map(client => ended.promise.then(() => ping(client))),
    download: (await ping()).downloads![0]!,
  }));
  received();
  ended.resolve();
  await assert.rejects(late[0]!, /after its request has ended/);
  await Promise.all(late.slice(1));
  assert.deepEqual(received().sort(), [...asApp, "bob - - Bearer peer-secret"]);
  await during(t, signedIn("bob"), () => assert.rejects(download.blob(), /after its request has ended/));

  const controller = new AbortController();
  await during(t, signedIn("alice"), request => new Promise<void>(resolve => {
    request.signal.addEventListener("abort", () => resolve(assert.rejects(ping(), /after its request has ended/)));
    controller.abort();
  }), { signal: controller.signal });
  await during(t, signedIn("alice", 1), () => assert.rejects(ping(), /caller context has expired/));
  await assert.rejects(ping(), /outside an active request/);
  assert.deepEqual(received(), []);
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
  const { peer } = createApps(identity, { peer: { tools: [], resources: [{ name: uri }] } });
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
    const implicit = (await peer.ext.events.subscribe("room.said", {}))[Symbol.asyncIterator]();
    await said.emit({ eventId: "during", data: {} });
    assert.equal((await implicit.next()).value.eventId, "during");
    const explicit = await peer.actAs("alice").ext.events.subscribe("room.said", {}, { signal: stop.signal });
    return { implicit, explicit: explicit[Symbol.asyncIterator](), watching: { settled: watching } };
  });
  assert.equal((await implicit.next()).done, true);
  await assert.rejects(watching.settled, /after its request has ended/);
  await said.emit({ eventId: "after", data: {} });
  assert.equal((await explicit.next()).value.eventId, "after");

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

  const fixture = JSON.stringify(new URL("./fixtures/app.ts", import.meta.url).href);
  writeFileSync(join(root, "busy.mjs"), `export * from ${fixture}; export { default } from ${fixture}; setInterval(() => {}, 1000);`);
  const { child, origin } = await spawnServe(t, join(root, "busy.mjs"));
  const exited = once(child, "exit");
  assert.equal((await get(origin, "/")).body, "<p>fixture</p>");
  const client = await connectClient(t, `${origin}/mcp`);
  const active = new Promise<void>(resolve => client.setNotificationHandler("notifications/events/active", { params: z.any() }, () => resolve()));
  client.request({ method: "events/stream", params: { name: "ticked", arguments: {} } }, z.any()).catch(() => {});
  await active;
  child.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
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
