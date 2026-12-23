import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { callerIdentifier, getContext, requireCaller, type Binding, type EgressDestination } from "holon-sh/context";

const digest = (session: string, app: string) => createHash("sha256").update(`${session}/${app}`).digest("hex").slice(0, 8);
const reservedApps = [
  "api", "default", "auth", "connections", "mcp", "v2", "registry", ".well-known",
  "me", "upload-grants", "values", "config", "sessions", "platform", "egress",
  "identity", "mcpb", "v0.1", "llms.txt",
] as const;
const reservedSessions = ["dev", "admin", "console"] as const;

test("getContext maps the caller Holon admitted and rejects empty iss/sub or malformed caller labels", () => {
  // @ts-expect-error getContext requires a context object
  void (() => getContext());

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
    ["digest", "production", "app_digest"],
    ["excalidraw-chat", "production", "app_excalidraw_chat"],
    ["my-app", "pr-42", `dev_my_app_pr_42_${digest("pr-42", "my-app")}`],
    ["orders", "dev-1", `dev_orders_dev_1_${digest("dev-1", "orders")}`],
    ["a", "b", `dev_a_b_${digest("b", "a")}`],
    [maxApp, maxSession, `dev_${"b".repeat(24)}_${"a".repeat(16)}_${digest(maxSession, maxApp)}`],
  ] as const) {
    assert.equal(callerIdentifier(app, session), expected);
    assert.deepEqual(
      getContext({ authInfo: { clientId: "", scopes: [], extra: { caller: { app, session, identifier: "forged" } } } }).caller,
      { app, session, identifier: expected },
    );
  }
  assert.equal(callerIdentifier(maxApp, maxSession).length, 54);
  assert.equal(callerIdentifier(maxApp, "production").length, 53);

  for (const [app, session] of [
    ["", "production"],
    ["digest", ""],
    ["Digest", "production"],
    ["digest", "Production"],
    ["my_app", "production"],
    ["digest", "pr_42"],
    ["-digest", "production"],
    ["digest-", "production"],
    ["digest", "-pr"],
    ["digest", "pr-"],
    ["b".repeat(50), "production"],
    ["digest", "a".repeat(64)],
    ["digest\n", "production"],
    ...reservedApps.map(app => [app, "production"] as const),
    ...reservedSessions.map(session => ["digest", session] as const),
  ] as const) {
    assert.throws(() => callerIdentifier(app, session), RangeError);
    assert.equal(getContext({ authInfo: { clientId: "", scopes: [], extra: { caller: { app, session } } } }).caller, null);
    assert.throws(() => requireCaller({ authInfo: { clientId: "", scopes: [], extra: { caller: { app, session } } } }), Error);
  }
});

test("requireCaller returns the admitted caller and throws when none is present", () => {
  // @ts-expect-error requireCaller requires a context argument
  void (() => requireCaller());

  const caller = requireCaller({ authInfo: { clientId: "", scopes: [], extra: { caller: { app: "digest", session: "production" } } } });
  assert.deepEqual(caller, { app: "digest", session: "production", identifier: "app_digest" });

  assert.throws(() => requireCaller(undefined), Error);
  assert.throws(() => requireCaller({}), Error);
  assert.throws(() => requireCaller({ authInfo: { clientId: "", scopes: [], extra: { caller: { app: "BAD", session: "production" } } } }), Error);

  const binding: Binding = {
    env: { DATABASE_URL: "postgresql://db.example:5432/app_digest" },
    egress: [{ host: "db.example", ports: [5432] } satisfies EgressDestination],
  };
  const emptyBinding: Binding = {};
  void [binding, emptyBinding];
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
  caller!.identifier = "evil";
  assert.deepEqual(authInfo, before);
});
