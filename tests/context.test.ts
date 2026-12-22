import { test } from "node:test";
import assert from "node:assert/strict";
import { getContext } from "holon-sh/context";

test("getContext maps the caller Holon admitted and rejects empty iss/sub", () => {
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
  const caller = { app: "reporter", session: "session" };
  assert.deepEqual(getContext({ authInfo: { clientId: "", scopes: [], extra: { caller } } }).caller, caller);
});

test("getContext reads the first forwarded origin, or else the request origin", () => {
  const forwarded = { "x-forwarded-host": "app.example, proxy.internal", "x-forwarded-proto": "https, http" };
  assert.equal(getContext({ requestInfo: new Request("http://127.0.0.1:3000/mcp", { headers: forwarded }) }).origin, "https://app.example");
  assert.equal(getContext({ req: new Request("http://127.0.0.1:3000/mcp") }).origin, "http://127.0.0.1:3000");
});

test("getContext isolates returned principal and caller from mutating authInfo", () => {
  const authInfo = {
    clientId: "web",
    scopes: ["read"],
    extra: {
      iss: "https://id.example",
      sub: "user",
      claims: { email: "user@example.com", address: { country: "US" } },
      act: { sub: "agent", act: { sub: "scheduler" } },
      caller: { app: "reporter", session: "session" },
    },
  };
  const first = getContext({ authInfo });
  assert.ok(first.principal);
  assert.ok(first.caller);
  first.principal.scopes.push("admin");
  first.principal.claims.email = "eve@example.com";
  first.principal.claims.address!.country = "XX";
  first.principal.actor!.sub = "eve";
  (first.principal.actor!.act as Record<string, unknown>).sub = "evil";
  first.caller.app = "evil";

  const second = getContext({ authInfo });
  assert.deepEqual(second, {
    principal: {
      issuer: "https://id.example",
      subject: "user",
      clientId: "web",
      scopes: ["read"],
      claims: { email: "user@example.com", address: { country: "US" } },
      actor: { sub: "agent", act: { sub: "scheduler" } },
    },
    caller: { app: "reporter", session: "session" },
    origin: null,
  });
  assert.deepEqual(authInfo, {
    clientId: "web",
    scopes: ["read"],
    extra: {
      iss: "https://id.example",
      sub: "user",
      claims: { email: "user@example.com", address: { country: "US" } },
      act: { sub: "agent", act: { sub: "scheduler" } },
      caller: { app: "reporter", session: "session" },
    },
  });
});
