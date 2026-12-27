import { test } from "node:test";
import assert from "node:assert/strict";
import { App, context, getContext } from "holon-sh";
import { openApp } from "./helpers.ts";

const reservedApps = [
  "api", "default", "auth", "connections", "mcp", "v2", "registry", ".well-known",
  "me", "upload-grants", "values", "config", "sessions", "platform", "egress",
  "identity", "mcpb", "v0.1", "llms.txt",
] as const;
const reservedSessions = ["dev", "admin", "console"] as const;
const withCaller = (caller: Record<string, unknown>) => ({ authInfo: { clientId: "", scopes: [], extra: { caller } } });

test("getContext maps the caller Holon admitted and rejects empty iss/sub or malformed caller labels", () => {
  const claims = { email: "user@example.com", email_verified: true };
  for (const [authInfo, principal] of [
    [
      { clientId: "web", scopes: ["read", "write"], extra: { iss: "https://id.example", sub: "user", claims, act: { sub: "agent" } } },
      { issuer: "https://id.example", subject: "user", clientId: "web", scopes: ["read", "write"], claims, actor: { sub: "agent" } },
    ],
    [
      { clientId: "web", scopes: [], extra: { iss: "https://id.example", sub: "user" } },
      { issuer: "https://id.example", subject: "user", clientId: "web", scopes: [], claims: {} },
    ],
    [{ clientId: "web", scopes: [], extra: { iss: "", sub: "user" } }, null],
    [{ clientId: "", scopes: [], extra: { hook: { event: "installed" } } }, null],
  ] satisfies Array<[unknown, unknown]>) assert.deepEqual(getContext({ authInfo }).principal, principal);

  const maxApp = "b".repeat(49);
  const maxSession = "a".repeat(63);
  for (const [app, session, expected] of [
    ["excalidraw-chat", "production", "app_excalidraw_chat"],
    [maxApp, "production", `app_${maxApp}`],
    ["orders", "dev-1", "dev_orders_dev_1_91f6dfb5"],
    ["my-app", "pr-42", "dev_my_app_pr_42_83a9c06f"],
    [maxApp, maxSession, `dev_${"b".repeat(24)}_${"a".repeat(16)}_596c9750`],
  ] as const) {
    assert.deepEqual(getContext(withCaller({ app, session, identifier: "forged" })).caller, { app, session, identifier: expected });
  }

  for (const [app, session] of [
    ["", "production"], ["digest", ""], ["digest", "Production"], ["my_app", "production"],
    ["-digest", "production"], ["digest-", "production"], ["digest", "-pr"], ["digest", "pr-"],
    ["b".repeat(50), "production"], ["digest", "a".repeat(64)],
    ...reservedApps.map(app => [app, "production"] as const),
    ...reservedSessions.map(session => ["digest", session] as const),
  ] as const) {
    assert.equal(getContext(withCaller({ app, session })).caller, null);
  }
});

test("getContext reads the first forwarded origin, or else the request origin", () => {
  const forwarded = { "x-forwarded-host": "app.example, proxy.internal", "x-forwarded-proto": "https, http" };
  assert.equal(getContext({ requestInfo: new Request("http://127.0.0.1:3000/mcp", { headers: forwarded }) }).origin, "https://app.example");
  assert.equal(getContext({ req: new Request("http://127.0.0.1:3000/mcp") }).origin, "http://127.0.0.1:3000");
});

test("changing what getContext returned leaves the request's authInfo as it was", () => {
  const authInfo = {
    clientId: "web",
    scopes: ["read"],
    extra: { iss: "https://id.example", sub: "user", claims: { address: { country: "US" } }, act: { act: { sub: "scheduler" } }, caller: { app: "reporter", session: "session" } },
  };
  const before = structuredClone(authInfo);
  const { principal, caller } = getContext({ authInfo });
  principal!.scopes.push("admin");
  principal!.claims.address!.country = "XX";
  (principal!.actor!.act as Record<string, unknown>).sub = "evil";
  caller!.app = "evil";
  assert.deepEqual(authInfo, before);
});

const owned = new App({ name: "com.example/owned", version: "1.0.0", description: "Ownership" });

/** Return the caller's owner key. */
const whoOwns = owned.fn.read((): string => context().owner);

/** Return the caller's subject or guest without touching owner. */
const maybe = owned.fn.read((): string => context().principal?.subject ?? "guest");

test("context().owner identifies signed-in users and apps, refuses anonymous callers, and context() throws outside a request", async t => {
  assert.throws(() => context(), /only be called during a function, task, or event request/);
  const user = await openApp(t, owned, { principal: { issuer: "https://auth.example", subject: "ada" }, caller: { app: "shop", session: "production" } });
  const appOnly = await openApp(t, owned, { caller: { app: "shop", session: "production" } });
  const anon = await openApp(t, owned);

  assert.equal(await user.call(whoOwns), "user:https://auth.example:ada");
  assert.equal(await appOnly.call(whoOwns), "app_shop");
  await assert.rejects(anon.call(whoOwns), { name: "ToolCallError", text: "Sign in first." });
  assert.equal(await anon.call(maybe), "guest");
});
