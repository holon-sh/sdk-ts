import { createHash } from "node:crypto";
import type { AuthInfo } from "@modelcontextprotocol/client";
import type { ServerContext } from "@modelcontextprotocol/server";
import { ToolError } from "./protocol.js";

/** Standard OpenID Connect address claims. */
export interface AddressClaims {
  formatted?: string; street_address?: string; locality?: string; region?: string; postal_code?: string; country?: string;
  [claim: string]: unknown;
}
/** Standard OpenID Connect claims. Holon drops one whose value has the wrong type; other claims pass through as JSON. */
export interface IdentityClaims {
  name?: string; given_name?: string; family_name?: string; middle_name?: string; nickname?: string;
  preferred_username?: string; profile?: string; picture?: string; website?: string; email?: string;
  email_verified?: boolean; gender?: string; birthdate?: string; zoneinfo?: string; locale?: string;
  phone_number?: string; phone_number_verified?: boolean; address?: AddressClaims; updated_at?: number;
  [claim: string]: unknown;
}
/** The user a request acts for, as Holon admitted it. */
export interface Principal { issuer: string; subject: string; clientId: string; scopes: string[]; claims: IdentityClaims; actor?: Record<string, unknown> }
/** The app that made a request, within its session. */
export interface Caller { app: string; session: string; identifier: string }
/** An outbound TCP destination a bound app may reach. */
export interface EgressDestination { host: string; ports: number[] }
/** Environment variables and outbound network access returned by a binding provider's bind tool. */
export interface Binding { env?: Record<string, string>; egress?: EgressDestination[] }
/** The caller of the current MCP request, and the origin it reached the app at. principal is null for anonymous requests, caller for requests no app made, and origin without HTTP. */
export interface RequestContext { principal: Principal | null; caller: Caller | null; origin: string | null }
/** The caller and request context passed to an app function. */
export interface Context extends Readonly<RequestContext> {
  /** Aborted when the caller cancels the call or goes away. */
  readonly signal: AbortSignal;
  /** The MCP SDK's own context of the request. */
  readonly mcp: ServerContext;
}

interface Admitted { iss?: unknown; sub?: unknown; claims?: IdentityClaims; act?: Record<string, unknown>; caller?: unknown }

const appName = /^[a-z0-9](?:[a-z0-9-]{0,47}[a-z0-9])?$/;
const sessionName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const reservedApps = new Set([
  "api", "default", "auth", "connections", "mcp", "v2", "registry", ".well-known",
  "me", "upload-grants", "values", "config", "sessions", "platform", "egress",
  "identity", "mcpb", "v0.1", "llms.txt",
]);
const reservedSessions = new Set(["dev", "admin", "console"]);

const validAppName = (app: string): boolean => appName.test(app) && !reservedApps.has(app);
const validSessionName = (session: string): boolean =>
  session === "production" || (sessionName.test(session) && !reservedSessions.has(session));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function computeIdentifier(app: string, session: string): string {
  const slug = app.replaceAll("-", "_");
  if (session === "production") return `app_${slug}`;
  const digest = createHash("sha256").update(`${session}/${app}`).digest("hex").slice(0, 8);
  const sess = session.replaceAll("-", "_");
  return `dev_${slug.slice(0, 24)}_${sess.slice(0, 16)}_${digest}`;
}

/** Compute the deterministic resource identifier for a calling app and session. */
export function callerIdentifier(app: string, session: string): string {
  if (typeof app !== "string" || !validAppName(app)) {
    throw new RangeError("Caller app must be a non-reserved DNS label of 1 to 49 lowercase alphanumeric characters or hyphens.");
  }
  if (typeof session !== "string" || !validSessionName(session)) {
    throw new RangeError("Caller session must be a non-reserved DNS label of 1 to 63 lowercase alphanumeric characters or hyphens.");
  }
  return computeIdentifier(app, session);
}

/** Read the caller and the app's origin from the context an MCP server receives: a tool callback's ctx.http, or the McpRequestContext of a createMcpHandler factory. */
export function getContext(context: { authInfo?: Pick<AuthInfo, "clientId" | "scopes" | "extra">; req?: Request; requestInfo?: Request }): RequestContext {
  const { authInfo, req = context.requestInfo } = context;
  const { iss, sub, claims, act, caller } = (authInfo?.extra ?? {}) as Admitted;
  const principal = !authInfo || typeof iss !== "string" || !iss || typeof sub !== "string" || !sub ? null
    : {
        issuer: iss,
        subject: sub,
        clientId: authInfo.clientId,
        scopes: [...authInfo.scopes],
        claims: isRecord(claims) ? structuredClone(claims) : {},
        ...(isRecord(act) && { actor: structuredClone(act) }),
      };
  const copiedCaller = isRecord(caller) && typeof caller.app === "string" && typeof caller.session === "string"
    && validAppName(caller.app) && validSessionName(caller.session)
    ? { app: caller.app, session: caller.session, identifier: computeIdentifier(caller.app, caller.session) }
    : null;
  return { principal, caller: copiedCaller, origin: req ? origin(req) : null };
}

/** Return the calling app from an MCP request context, or throw when the request was not made by a Holon app. */
export function requireCaller(context: { authInfo?: Pick<AuthInfo, "clientId" | "scopes" | "extra">; req?: Request; requestInfo?: Request } | undefined): Caller {
  const caller = context ? getContext(context).caller : null;
  if (!caller) throw new ToolError("Request has no Holon app caller.");
  return caller;
}

function forwarded(headers: Headers, name: string): string | undefined {
  const value = headers.get(name)?.split(",")[0]?.trim();
  return value || undefined;
}

function origin({ url, headers }: Request) {
  const { protocol, host } = new URL(url);
  return `${forwarded(headers, "x-forwarded-proto") ?? protocol.slice(0, -1)}://${forwarded(headers, "x-forwarded-host") ?? host}`;
}
