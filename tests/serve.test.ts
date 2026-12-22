import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { Agent, request, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { z } from "zod";
import { bindApps, createApps, type CompleteResult, type RuntimeClient } from "holon-sh/runtime";
import { EXTENSION, type Download } from "holon-sh/ext/files";
import { load, type App } from "holon-sh/serve";
import { connectClient, environment, readBody, serve as serveMcp, servePage, spawnServe, start, temporary, withHeaders } from "./helpers.ts";

async function get(origin: string, path: string, method = "GET") {
  const response = await new Promise<IncomingMessage>(resolve => request(origin, { path, method }, resolve).end());
  const { "content-type": type, "x-content-type-options": sniffing } = response.headers;
  return { status: response.statusCode, type, sniffing, body: (await readBody(response)).toString() };
}

const context = (claims: object) => `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;

async function call(origin: string, name: string, headers: Record<string, string> = {}) {
  const { app } = bindApps({ name: "test", version: "1.0.0" }, { app: null }, { app: { endpoint: `${origin}/mcp`, scoped: true, fetch: withHeaders(headers), authProvider: { token: async () => "client-secret" } } });
  const [content] = (await app!.callTool({ name, arguments: {} }) as CompleteResult<unknown>).content;
  return content?.type === "text" ? JSON.parse(content.text) : undefined;
}

test("serve runs an app without Holon: its MCP endpoint and its page", { timeout: 10000 }, async t => {
  const root = temporary(t);
  mkdirSync(join(root, "web"));
  const files = [["web/index.html", "<p>page</p>"], ["web/app.mjs", "page()"], ["web/data", "bytes"], ["web/.env", "hidden"], ["secret", "outside"]];
  for (const [name, text] of files) writeFileSync(join(root, name!), text!);
  symlinkSync(join(root, "secret"), join(root, "web/escape"));
  let idle!: Request;
  const left = Promise.withResolvers<void>();
  const fetch = (request: Request) => {
    if (new URL(request.url).pathname !== "/mcp/idle") return Promise.resolve(new Response(null, { status: 202 }));
    idle = request;
    const event = new TextEncoder().encode("data: {}\n\n");
    return Promise.resolve(new Response(new ReadableStream({ start: stream => stream.enqueue(event), cancel: left.resolve })));
  };
  const origin = await start(t, { default: { fetch }, frontend: pathToFileURL(join(root, "web/")) });

  assert.equal((await globalThis.fetch(`${origin}/mcp`, { method: "POST" })).status, 202);

  const listening = request(`${origin}/mcp/idle`, { method: "POST" }).end();
  await once(listening, "response");
  listening.destroy();
  await Promise.all([left.promise, idle.signal.aborted || once(idle.signal, "abort")]);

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
  const missing = [["/", "POST"], ["/missing"], ["/.env"], ["/%2Eenv"], ["/escape"]];
  for (const [path, method] of missing) assert.equal((await get(origin, path!, method)).status, 404, `${method ?? "GET"} ${path}`);

  const unslashed = await start(t, { default: { fetch }, frontend: pathToFileURL(join(root, "web")) });
  assert.equal((await get(unslashed, "/")).body, "<p>page</p>");
});

test("serve serves pre-built Markdown twins when Accept prefers Markdown, and Markdown 404s", { timeout: 10000 }, async t => {
  const origin = await servePage(t, { "index.html": "<h1>Hi</h1>", "index.md": "# Hi\n" });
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

test("inside Holon a tool reads its caller from the waypoint's headers, elsewhere every request is anonymous, and the app sees none of them", { timeout: 10000 }, async t => {
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "app", version: "1.0.0" });
    server.registerTool("inspect", {}, ctx => ({ content: [{ type: "text", text: JSON.stringify({
      authInfo: ctx.http?.authInfo ?? null,
      headers: [...ctx.http!.req!.headers.keys()],
    }) }] }));
    return server;
  });
  const inside = await start(t, { default: handler }, { HOLON_PLATFORM: "1" });
  const outside = await start(t, { default: handler });

  const claims = { email: "alice@example.com", email_verified: true };
  const principal = { iss: "https://issuer.example", sub: "alice", client_id: "web", scope: " read  write ", claims, act: { sub: "agent" } };
  const signedIn = context({ principal });
  const signedOut = context({});
  const caller = { app: "reporter", session: "session" };
  const sent = { "x-holon-context": signedIn, "x-holon-caller": "session/reporter" };
  for (const [origin, headers, authInfo] of [
    [inside, sent, { token: signedIn, clientId: "web", scopes: ["read", "write"], extra: { iss: "https://issuer.example", sub: "alice", claims, act: { sub: "agent" }, caller } }],
    [inside, { ...sent, "x-holon-context": signedOut }, { token: signedOut, clientId: "", scopes: [], extra: { caller } }],
    [inside, {}, null],
    [outside, sent, null],
  ] as const) {
    const observed = await call(origin, "inspect", { ...headers, "x-holon-other": "forged" });
    assert.deepEqual(observed.authInfo, authInfo, JSON.stringify(headers));
    assert.deepEqual(observed.headers.filter((name: string) => name === "authorization" || name.startsWith("x-holon-")), []);
  }

  const large = context({ principal: { ...principal, sub: "s".repeat(12288) } });
  assert.equal((await call(inside, "inspect", { "x-holon-context": large })).authInfo.token, large);
});

test("a malformed Holon context is a bad request", { timeout: 10000 }, async t => {
  const origin = await start(t, { default: { fetch: async () => new Response() } }, { HOLON_PLATFORM: "1" });
  const token = (payload: string) => `e30.${Buffer.from(payload).toString("base64url")}.signature`;
  const caller = "session/reporter";
  for (const headers of [
    ["x-holon-context", context({}), "x-holon-context", context({})],
    ["x-holon-caller", caller, "x-holon-caller", caller],
    ["x-holon-caller", "reporter"],
    ["x-holon-context", "e30.e30=.signature"],
    ["x-holon-context", token("person")],
    ["x-holon-context", token("[]")],
    ["x-holon-context", context({ principal: 1 })],
    ["x-holon-context", context({ principal: {} })],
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

test("an environment-bound dependency acts for the caller, actAs, or asApp, and fails closed after an authenticated request ends or disconnects", { timeout: 10000 }, async t => {
  const sent: string[] = [];
  const peer = await serveMcp(t, () => {
    const server = new McpServer({ name: "peer", version: "1.0.0" });
    server.registerTool("ping", {}, () => ({ content: [] }));
    return server;
  }, req => sent.push(`${req.headers["x-holon-subject"]} ${req.headers["x-holon-actor"]} ${req.headers["x-holon-context"]} ${req.headers.authorization}`));
  const received = () => [...new Set(sent.splice(0))];
  environment(t, { PEER_MCP_URL: peer.endpoint, PEER_MCP_TOKEN: "peer-secret" });
  const identity = { name: "app", version: "1.0.0" };
  const peers = createApps(identity, { peer: null });
  const ping = (client: RuntimeClient = peers.peer) => client.callTool({ name: "ping", arguments: {} });

  assert.throws(() => peers.peer.actAs(""), TypeError);
  assert.throws(() => peers.peer.actAs("   "), TypeError);

  const released = Promise.withResolvers<void>();
  const disconnectStarted = Promise.withResolvers<void>();
  const disconnectResumed = Promise.withResolvers<void>();
  let disconnectCallDone!: Promise<unknown>;
  let disconnectExplicitDone!: Promise<unknown>;
  const phases: string[][] = [];
  let lateImplicit!: Promise<unknown>;
  let lateExplicit!: Promise<unknown>;
  let lateApp!: Promise<unknown>;
  const mcp = createMcpHandler(() => {
    const server = new McpServer({ name: "app", version: "1.0.0" });
    server.registerTool("relay", {}, async () => {
      await ping(peers.peer.actAs("bob"));
      await ping(peers.peer.actAs("bob", { actor: "onboarding" }));
      await ping(peers.peer.actAs("bob", { actor: "  " }));
      await ping(peers.peer.asApp());
      phases.push(received());
      await ping();
      phases.push(received());
      await ping(bindApps(identity, { peer: null }, { peer: { endpoint: peer.endpoint, scoped: true } }).peer);
      phases.push(received());
      lateImplicit = released.promise.then(() => ping());
      lateExplicit = released.promise.then(() => ping(peers.peer.actAs("bob")));
      lateApp = released.promise.then(() => ping(peers.peer.asApp()));
      return { content: [] };
    });
    server.registerTool("slow", {}, async () => {
      disconnectStarted.resolve();
      await disconnectResumed.promise;
      disconnectCallDone = ping();
      await disconnectCallDone.catch(() => {});
      disconnectExplicitDone = ping(peers.peer.actAs("bob"));
      await disconnectExplicitDone;
      return { content: [] };
    });
    return server;
  });
  const fetch: App["default"]["fetch"] = async (request, options) => {
    if (new URL(request.url).pathname !== "/mcp/stream") return mcp.fetch(request, options);
    const chunks = ["first", "second"];
    return new Response(new ReadableStream({
      async pull(stream) {
        const chunk = chunks.shift();
        if (chunk === "second") await ping();
        if (chunk) stream.enqueue(new TextEncoder().encode(chunk));
        else stream.close();
      },
    }));
  };
  const origin = await start(t, { default: { fetch } }, { HOLON_PLATFORM: "1" });
  const token = context({ principal: { iss: "https://issuer.example", sub: "alice", client_id: "web" } });

  await call(origin, "relay", { "x-holon-context": token });
  assert.deepEqual(phases, [
    [
      "bob undefined undefined Bearer peer-secret",
      "bob onboarding undefined Bearer peer-secret",
      "undefined undefined undefined Bearer peer-secret",
    ],
    [`undefined undefined ${token} Bearer peer-secret`],
    ["undefined undefined undefined undefined"],
  ]);

  released.resolve();
  await assert.rejects(lateImplicit, /after its request has ended/);
  await lateExplicit;
  await lateApp;
  assert.deepEqual(received(), [
    "bob undefined undefined Bearer peer-secret",
    "undefined undefined undefined Bearer peer-secret",
  ]);

  // After mid-tool disconnect, caller credentials are revoked (fail closed, never anonymous or left active).
  const controller = new AbortController();
  const { app: slowClient } = bindApps(identity, { app: null }, { app: { endpoint: `${origin}/mcp`, scoped: true, fetch: withHeaders({ "x-holon-context": token }, { signal: controller.signal }) } });
  const slowCall = slowClient.callTool({ name: "slow", arguments: {} }).catch(() => {});
  await disconnectStarted.promise;
  controller.abort();
  await new Promise(resolve => setTimeout(resolve, 30));
  disconnectResumed.resolve();
  await slowCall;
  await assert.rejects(disconnectCallDone, /after its request has ended/);
  await disconnectExplicitDone;
  assert.deepEqual(received(), ["bob undefined undefined Bearer peer-secret"]);

  // Anonymous and standalone requests may still fire background calls after the request ends.
  for (const [vars, headers] of [[{ HOLON_PLATFORM: "1" }, { "x-holon-context": context({}) }], [{}, {}]] as const) {
    const anonReleased = Promise.withResolvers<void>();
    let lateAnon!: Promise<unknown>;
    const anonMcp = createMcpHandler(() => {
      const server = new McpServer({ name: "app", version: "1.0.0" });
      server.registerTool("bg", {}, () => {
        lateAnon = anonReleased.promise.then(() => ping());
        return { content: [] };
      });
      return server;
    });
    await call(await start(t, { default: anonMcp }, vars), "bg", headers);
    anonReleased.resolve();
    await lateAnon;
    assert.deepEqual(received(), ["undefined undefined undefined Bearer peer-secret"]);
  }

  const streamed = await globalThis.fetch(`${origin}/mcp/stream`, { method: "POST", headers: { "x-holon-context": token } });
  assert.equal(await streamed.text(), "firstsecond");
  assert.deepEqual(received(), [`undefined undefined ${token} Bearer peer-secret`]);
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
  const stream = client.request({ method: "events/stream", params: { name: "ticked", arguments: {} } }, z.any()).catch(() => "closed");
  await active;
  child.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
  await client.close();
  assert.equal(await stream, "closed");
});

test("serve closes unread POST bodies cleanly and revokes caller identity before firing disconnect abort", { timeout: 10000 }, async t => {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const rejectOrigin = await start(t, {
    default: {
      fetch: async req => {
        if (Number(req.headers.get("content-length") ?? 0) > 1024) {
          return new Response("too large", { status: 413 });
        }
        await req.text();
        return new Response("ok", { status: 200 });
      },
    },
  });
  const send = (body: string) => new Promise<{ status: number | undefined; connection: string | undefined; text: string }>((resolve, reject) => {
    const req = request(`${rejectOrigin}/mcp`, { method: "POST", agent, headers: { "content-length": String(Buffer.byteLength(body)) } }, res => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, connection: res.headers.connection, text }));
    });
    req.on("error", reject);
    req.end(body);
  });
  const oversized = await send("x".repeat(4096));
  assert.equal(oversized.status, 413);
  assert.equal(oversized.connection, "close");
  const followUp = await send("ok");
  assert.deepEqual([followUp.status, followUp.text], [200, "ok"]);
  const missingResp = await new Promise<{ status: number | undefined; connection: string | undefined }>((resolve, reject) => {
    const req = request(`${rejectOrigin}/missing`, { method: "GET", agent }, res => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode, connection: res.headers.connection }));
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(missingResp.status, 404);
  assert.notEqual(missingResp.connection, "close");

  const peer = await serveMcp(t, () => {
    const server = new McpServer({ name: "peer", version: "1.0.0" });
    server.registerTool("ping", {}, () => ({ content: [] }));
    return server;
  });
  environment(t, { PEER_MCP_URL: peer.endpoint });
  const peers = createApps({ name: "app", version: "1.0.0" }, { peer: null });
  let started!: () => void;
  const isStarted = new Promise<void>(resolve => (started = resolve));
  let release!: () => void;
  const released = new Promise<void>(resolve => (release = resolve));
  let abortListenerError!: Promise<unknown>;
  let postDisconnectError!: Promise<unknown>;
  const origin = await start(t, {
    default: {
      fetch: async req => {
        req.signal.addEventListener("abort", () => {
          abortListenerError = peers.peer.callTool({ name: "ping", arguments: {} }).then(() => undefined, error => error);
        });
        started();
        await released;
        postDisconnectError = peers.peer.callTool({ name: "ping", arguments: {} }).then(() => undefined, error => error);
        await postDisconnectError;
        return new Response(null, { status: 204 });
      },
    },
  }, { HOLON_PLATFORM: "1" });
  const token = context({ principal: { iss: "https://issuer.example", sub: "alice", client_id: "web" } });
  const conn = request(`${origin}/mcp`, { method: "POST", headers: { "x-holon-context": token } });
  conn.on("error", () => {});
  conn.end("{}");
  await isStarted;
  conn.destroy();
  await new Promise(resolve => setTimeout(resolve, 30));
  release();
  assert.match(String(await abortListenerError), /after its request has ended/);
  assert.match(String(await postDisconnectError), /after its request has ended/);
});

test("environment-bound peer calls fail closed outside a served platform request, fail fast on expired context, and bind Download.blob to the originating request", { timeout: 10000 }, async t => {
  const peerContexts: Array<string | undefined> = [];
  const fileBody = "secret-bytes";
  const peerHandler = createMcpHandler(() => {
    const server = new McpServer({ name: "peer", version: "1.0.0" }, { capabilities: { extensions: { [EXTENSION]: {} } } });
    server.registerTool("ping", {}, () => ({ content: [] }));
    server.registerTool("export", {}, () => ({
      content: [],
      _meta: {
        [EXTENSION]: {
          downloads: [{
            name: "secret.txt",
            mimeType: "text/plain",
            size: fileBody.length,
            path: "/secret.txt",
            credentials: "include",
          }],
        },
      },
    }));
    return server;
  });
  const peerOrigin = await start(t, {
    default: {
      fetch: async (req, opts) => {
        peerContexts.push(req.headers.get("x-holon-context") ?? undefined);
        if (new URL(req.url).pathname === "/mcp/secret.txt") return new Response(fileBody);
        return peerHandler.fetch(req, opts);
      },
    },
  });
  environment(t, { PEER_MCP_URL: `${peerOrigin}/mcp` });
  const peers = createApps({ name: "app", version: "1.0.0" }, { peer: null });

  let savedDownload: Download | undefined;
  let expiredErr: unknown;
  let downloadInBobErr: unknown;
  const appHandler = createMcpHandler(() => {
    const server = new McpServer({ name: "app", version: "1.0.0" });
    server.registerTool("expired", {}, async () => {
      try {
        await peers.peer.callTool({ name: "ping", arguments: {} });
      } catch (error) {
        expiredErr = error;
      }
      return { content: [] };
    });
    server.registerTool("alice_export", {}, async () => {
      const res = await peers.peer.callTool({ name: "export", arguments: {} }) as CompleteResult<unknown>;
      savedDownload = res.downloads?.[0];
      return { content: [] };
    });
    server.registerTool("bob_read", {}, async () => {
      try {
        await savedDownload!.blob();
      } catch (error) {
        downloadInBobErr = error;
      }
      return { content: [] };
    });
    return server;
  });
  const origin = await start(t, { default: appHandler }, { HOLON_PLATFORM: "1" });

  // Outside any active request while serving on platform: fail closed without actAs/asApp.
  await assert.rejects(
    peers.peer.callTool({ name: "ping", arguments: {} }),
    /outside an active request/,
  );
  await peers.peer.asApp().callTool({ name: "ping", arguments: {} });

  // Expired X-Holon-Context JWT fails fast locally before contacting peer.
  const expiredToken = context({ exp: 1, principal: { iss: "https://issuer.example", sub: "alice", client_id: "web" } });
  const beforeExpired = peerContexts.length;
  await call(origin, "expired", { "x-holon-context": expiredToken });
  assert.match(String(expiredErr), /caller context has expired/);
  assert.equal(peerContexts.length, beforeExpired);

  // Download.blob() stays bound to Alice's originating request even when awaited inside Bob's request.
  const aliceToken = context({ exp: Math.floor(Date.now() / 1000) + 300, principal: { iss: "https://issuer.example", sub: "alice", client_id: "web" } });
  const bobToken = context({ exp: Math.floor(Date.now() / 1000) + 300, principal: { iss: "https://issuer.example", sub: "bob", client_id: "web" } });
  await call(origin, "alice_export", { "x-holon-context": aliceToken });
  assert.ok(savedDownload);
  await call(origin, "bob_read", { "x-holon-context": bobToken });
  assert.match(String(downloadInBobErr), /after its request has ended/);
});

test("environment-bound event subscriptions and resource watches stop when their authenticated request ends unless actAs is used", { timeout: 10000 }, async t => {
  const uri = "orders://summary";
  const eventsExt = new EventsExtension();
  const said = eventsExt.registerEvent("room.said", {
    emitOnly: true,
    inputSchema: z.object({ room: z.string() }),
    payloadSchema: z.object({ text: z.string() }),
  });
  const peer = await serveMcp(t, () => {
    const server = new McpServer({ name: "peer", version: "1.0.0" }, { capabilities: { resources: { subscribe: true } }, extensions: [eventsExt] });
    server.registerResource("summary", uri, { mimeType: "application/json" }, () => ({
      ttlMs: 0,
      cacheScope: "private",
      contents: [{ uri, mimeType: "application/json", text: JSON.stringify({ total: 1 }) }],
    }));
    return server;
  });
  environment(t, { PEER_MCP_URL: peer.endpoint });
  const contract = { tools: [], resources: [{ name: uri, outputSchema: { type: "object", properties: { total: { type: "number" } }, required: ["total"] } }] };
  const peers = createApps({ name: "app", version: "1.0.0" }, { peer: contract });

  const implicitIds: string[] = [];
  const explicitIds: string[] = [];
  let implicitLoop!: Promise<void>;
  let explicitSub!: Awaited<ReturnType<typeof peers.peer.ext.events.subscribe>>;
  let watchPromise!: Promise<void>;
  let firstWatch!: () => void;
  const watchReady = new Promise<void>(resolve => (firstWatch = resolve));
  const explicitStop = new AbortController();
  t.after(() => explicitStop.abort());

  const appHandler = createMcpHandler(() => {
    const server = new McpServer({ name: "app", version: "1.0.0" });
    server.registerTool("start_streams", {}, async () => {
      const implicitSub = await peers.peer.ext.events.subscribe("room.said", { room: "lobby" }, { delivery: "push" });
      explicitSub = await peers.peer.actAs("alice").ext.events.subscribe("room.said", { room: "lobby" }, { delivery: "push", signal: explicitStop.signal });
      implicitLoop = (async () => {
        for await (const item of implicitSub) implicitIds.push(item.eventId);
      })();
      watchPromise = peers.peer.resources[uri].watch(() => { firstWatch(); });
      void watchPromise.catch(() => {});
      await watchReady;
      await said.emit({ eventId: "during", data: { text: "during" } });
      while (!implicitIds.includes("during")) await new Promise(resolve => setTimeout(resolve, 10));
      return { content: [] };
    });
    return server;
  });
  const origin = await start(t, { default: appHandler }, { HOLON_PLATFORM: "1" });
  const aliceToken = context({ exp: Math.floor(Date.now() / 1000) + 300, principal: { iss: "https://issuer.example", sub: "alice", client_id: "web" } });

  await call(origin, "start_streams", { "x-holon-context": aliceToken });
  await implicitLoop;
  await assert.rejects(watchPromise, /after its request has ended/);

  await said.emit({ eventId: "after", data: { text: "after" } });
  const explicitIter = explicitSub[Symbol.asyncIterator]();
  while (!explicitIds.includes("after")) {
    const step = await explicitIter.next();
    if (step.done) break;
    explicitIds.push(step.value.eventId);
  }
  explicitStop.abort();
  await explicitIter.return?.();

  assert.deepEqual(implicitIds, ["during"]);
  assert.ok(explicitIds.includes("after"));

  // Disconnecting while watch capability discovery is in flight settles immediately.
  let discoverSeen!: () => void;
  const discoverArrived = new Promise<void>(resolve => (discoverSeen = resolve));
  let releaseDiscover!: () => void;
  const discoverDone = new Promise<void>(resolve => (releaseDiscover = resolve));
  t.after(() => releaseDiscover());
  const slowDiscover = await start(t, {
    default: {
      fetch: async () => {
        discoverSeen();
        await discoverDone;
        return new Response(null, { status: 204 });
      },
    },
  });
  environment(t, { PEER_MCP_URL: `${slowDiscover}/mcp` });
  let stalledWatch!: Promise<void>;
  const stallOrigin = await start(t, {
    default: {
      fetch: async () => {
        stalledWatch = peers.peer.resources[uri].watch(() => {});
        void stalledWatch.catch(() => {});
        await discoverArrived;
        return new Response(null, { status: 204 });
      },
    },
  }, { HOLON_PLATFORM: "1" });
  await globalThis.fetch(`${stallOrigin}/mcp`, { method: "POST", headers: { "x-holon-context": aliceToken }, body: "{}" });
  await assert.rejects(stalledWatch, /after its request has ended/);
});
