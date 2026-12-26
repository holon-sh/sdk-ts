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

type ContextSource = { authInfo?: Pick<AuthInfo, "clientId" | "scopes" | "extra">; req?: Request; requestInfo?: Request };

const appName = /^[a-z0-9](?:[a-z0-9-]{0,47}[a-z0-9])?$/;
const sessionName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const reservedApps = new Set([
  "api", "default", "auth", "connections", "mcp", "v2", "registry", ".well-known",
  "me", "upload-grants", "values", "config", "sessions", "platform", "egress",
  "identity", "mcpb", "v0.1", "llms.txt",
]);
const reservedSessions = new Set(["dev", "admin", "console"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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

function parseCaller(raw: unknown): Caller | null {
  if (!isRecord(raw) || typeof raw.app !== "string" || typeof raw.session !== "string") return null;
  try {
    return { app: raw.app, session: raw.session, identifier: callerIdentifier(raw.app, raw.session) };
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}

/** Read the caller and the app's origin from the context an MCP server receives: a tool callback's ctx.http, or the McpRequestContext of a createMcpHandler factory. */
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
  return { principal, caller: parseCaller(caller), origin: req ? origin(req) : null };
}

/** Return the calling app from an MCP request context, or throw when the request was not made by a Holon app. */
export function requireCaller(context: ContextSource | undefined): Caller {
  const caller = parseCaller(context?.authInfo?.extra?.caller);
  if (!caller) throw new ToolError("Request has no Holon app caller.");
  return caller;
}

function origin({ url, headers }: Request): string {
  const { protocol, host } = new URL(url);
  const first = (name: string) => headers.get(name)?.split(",")[0]?.trim() || undefined;
  return `${first("x-forwarded-proto") ?? protocol.slice(0, -1)}://${first("x-forwarded-host") ?? host}`;
}
