import { createHash } from "node:crypto";
import type { AuthInfo } from "@modelcontextprotocol/client";
import type { ServerContext } from "@modelcontextprotocol/server";
import { sharedStorage } from "./holder.js";
import { isRecord, ToolError } from "./protocol.js";

/**
 * Standard OpenID Connect address claims.
 *
 * @category The caller
 */
export interface AddressClaims {
  formatted?: string; street_address?: string; locality?: string; region?: string; postal_code?: string; country?: string;
  [claim: string]: unknown;
}
/**
 * Standard OpenID Connect claims, such as `name` and `email`. Holon drops one whose value has the wrong type; other claims
 * pass through as JSON.
 *
 * @category The caller
 */
export interface IdentityClaims {
  name?: string; given_name?: string; family_name?: string; middle_name?: string; nickname?: string;
  preferred_username?: string; profile?: string; picture?: string; website?: string; email?: string;
  email_verified?: boolean; gender?: string; birthdate?: string; zoneinfo?: string; locale?: string;
  phone_number?: string; phone_number_verified?: boolean; address?: AddressClaims; updated_at?: number;
  [claim: string]: unknown;
}
/**
 * The person a request acts for, as Holon admitted them.
 *
 * @category The caller
 */
export interface Principal {
  /** The identity provider that vouches for the person. */
  issuer: string;
  /** The person's id at `issuer`. Another issuer may give the same id to someone else, so compare both. */
  subject: string;
  /** The OAuth client the person signed in through. */
  clientId: string;
  /** The OAuth scopes the request was granted. */
  scopes: string[];
  /** What the identity provider says of the person. */
  claims: IdentityClaims;
  /** The `act` claim of RFC 8693: who acts for the person, such as an app that called with `actAs`. */
  actor?: Record<string, unknown>;
}
/**
 * The app that made a request, within its session.
 *
 * @category The caller
 */
export interface Caller {
  /** The app's name on its installation. */
  app: string;
  /** The session it runs in: `"production"`, or the name of a development session. */
  session: string;
  /** A name for the two in lowercase letters, digits and underscores, at most 63 of them, such as for a database. */
  identifier: string;
}
/**
 * The caller of the current MCP request, and the origin it reached the app at.
 *
 * @category The caller
 */
export interface RequestContext {
  /** The person the request acts for, or `null` when nobody is signed in. */
  principal: Principal | null;
  /**
   * The app that made the request, or `null` when no app did. It is also `null` when an app whose `server.json` says
   * `reach: person` acts for the person, with `actAs`, on an app that it does not require. Then `principal.actor` names it.
   */
  caller: Caller | null;
  /** The address that the request came in at, such as `https://shop.example.com`, or `null` without HTTP. */
  origin: string | null;
}
/**
 * What {@link context} returns: who is calling the function, task or event source that runs, and that request's own
 * signal and MCP context.
 *
 * @category The caller
 */
export interface Context extends Readonly<RequestContext> {
  /**
   * A stable key for data that belongs to the caller: `user:<issuer>:<subject>` for a person, or else the calling app's
   * `identifier`. Reading it throws `ToolError("Sign in first.")` when the caller is neither.
   */
  readonly owner: string;
  /** Aborted when the caller cancels the call or goes away. */
  readonly signal: AbortSignal;
  /** The MCP SDK's own context of the request. */
  readonly mcp: ServerContext;
}

type ContextSource = { authInfo?: Pick<AuthInfo, "clientId" | "scopes" | "extra">; req?: Request; requestInfo?: Request };

const appName = /^[a-z0-9](?:[a-z0-9-]{0,47}[a-z0-9])?$/;
const sessionName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const reservedApps = new Set([
  "api", "default", "auth", "connections", "mcp", "v2", "registry", ".well-known",
  "me", "upload-grants", "values", "config", "sessions", "platform", "egress",
  "identity", "mcpb", "v0.1", "llms.txt",
]);
const reservedSessions = new Set(["dev", "admin", "console"]);

/** Compute the deterministic resource identifier for a calling app and session. */
export function callerIdentifier(app: string, session: string): string {
  if (typeof app !== "string" || !appName.test(app) || reservedApps.has(app)) {
    throw new RangeError("Caller app must be a non-reserved DNS label of 1 to 49 lowercase alphanumeric characters or hyphens.");
  }
  if (typeof session !== "string" || (session !== "production" && (!sessionName.test(session) || reservedSessions.has(session)))) {
    throw new RangeError("Caller session must be a non-reserved DNS label of 1 to 63 lowercase alphanumeric characters or hyphens.");
  }
  const slug = app.replaceAll("-", "_");
  if (session === "production") return `app_${slug}`;
  const digest = createHash("sha256").update(`${session}/${app}`).digest("hex").slice(0, 8);
  return `dev_${slug.slice(0, 24)}_${session.replaceAll("-", "_").slice(0, 16)}_${digest}`;
}

/** The caller that an app and a session name, or nothing when either is not a name Holon gives. */
export function callerOf(app: string, session: string): Caller | undefined {
  try {
    return { app, session, identifier: callerIdentifier(app, session) };
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

/**
 * Reads the caller and the app's origin outside the app's functions, where {@link context} has nothing to return: in a
 * resource or a prompt, from the `ctx.http` that its callback gets, and in `setup`, from its `request`.
 *
 * ```ts
 * const app = new App({
 *   setup: server => {
 *     server.registerResource("Me", "shop://me", {}, async (uri, ctx) => {
 *       const { principal } = getContext(ctx.http ?? {});
 *       return { contents: [{ uri: uri.href, text: principal?.claims.name ?? "Nobody" }] };
 *     });
 *   },
 * });
 * ```
 *
 * @category The caller
 */
export function getContext({ authInfo, requestInfo, req = requestInfo }: ContextSource): RequestContext {
  const { iss, sub, claims, act, caller } = authInfo?.extra ?? {};
  const principal = !authInfo || typeof iss !== "string" || !iss || typeof sub !== "string" || !sub ? null
    : {
        issuer: iss,
        subject: sub,
        clientId: authInfo.clientId,
        scopes: [...authInfo.scopes],
        claims: isRecord(claims) ? structuredClone(claims) as IdentityClaims : {},
        ...(isRecord(act) && { actor: structuredClone(act) }),
      };
  const named = isRecord(caller) && typeof caller.app === "string" && typeof caller.session === "string" ? callerOf(caller.app, caller.session) : undefined;
  return { principal, caller: named ?? null, origin: req ? origin(req) : null };
}

function origin({ url, headers }: Request): string {
  const { protocol, host } = new URL(url);
  const first = (name: string) => headers.get(name)?.split(",")[0]?.trim() || undefined;
  return `${first("x-forwarded-proto") ?? protocol.slice(0, -1)}://${first("x-forwarded-host") ?? host}`;
}

const activeContext = sharedStorage<Context>("holon.context");

export function withContext<T>(raw: ServerContext, run: () => T): T {
  const { principal, caller, origin } = getContext(raw.http ?? {});
  return activeContext.run({
    principal,
    caller,
    origin,
    signal: raw.mcpReq.signal,
    mcp: raw,
    get owner(): string {
      if (principal) return `user:${principal.issuer}:${principal.subject}`;
      if (caller) return caller.identifier;
      throw new ToolError("Sign in first.");
    },
  }, run);
}

/** Returns the active request's abort signal when inside a function, task, or event request. */
export const activeSignal = (): AbortSignal | undefined => activeContext.getStore()?.signal;

/**
 * Returns who is calling, inside a function, a task's or event source's callback, or anything these call.
 *
 * ```ts
 * /** Greet the caller by name. *\/
 * export const greet = app.fn.read((): string => {
 *   const { principal } = context();
 *   if (!principal) throw new ToolError("Sign in first.");
 *   return `Hello, ${principal.claims.name ?? "you"}!`;
 * });
 * ```
 *
 * Throws outside a request, such as in a timer.
 *
 * @category The caller
 */
export function context(): Context {
  const current = activeContext.getStore();
  if (!current) throw new Error("context() can only be called during a function, task, or event request.");
  return current;
}
