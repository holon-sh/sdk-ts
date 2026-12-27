import { createHash } from "node:crypto";
import type * as undici from "undici";
import { localAppLabel } from "../context.js";
import { holder, isServingOnPlatform, refuse, type Answering } from "../holder.js";
import { ToolError } from "../protocol.js";

export { checkCall } from "../holder.js";

export type IdentityOverride = { kind: "user"; subject: string; actor?: string } | { kind: "app"; callerApp?: string };

export async function encodeFile(file: Blob): Promise<{ digest?: string; data?: string }> {
  const bytes = Buffer.from(await file.arrayBuffer());
  return { digest: createHash("sha256").update(bytes).digest("base64url"), ...(bytes.length && { data: bytes.toString("base64") }) };
}

let plain: Promise<{ fetch: typeof undici.fetch; agent: undici.Agent }> | undefined;

export function peerScopeSignal(identity?: IdentityOverride): AbortSignal | undefined {
  if (identity) return undefined;
  const request = holder.getStore();
  return request?.authenticated && request.token ? request.signal : undefined;
}

/** A call for the request's caller stops when that caller hangs up. One for `actAs` or `asApp` goes on. */
export function peerCallSignal(identity?: IdentityOverride): AbortSignal | undefined {
  return identity ? undefined : holder.getStore()?.abandoned;
}

function callerHeaders(identity: IdentityOverride | undefined, request: Answering | undefined): Record<string, string> {
  if (identity?.kind === "app") return !isServingOnPlatform() && identity.callerApp ? { "x-holon-caller": `local/${localAppLabel(identity.callerApp)}` } : {};
  if (identity) return { "x-holon-subject": identity.subject, ...(identity.actor && { "x-holon-actor": identity.actor }) };
  if (!request && isServingOnPlatform()) throw new Error("Cannot call an environment-bound dependency outside an active request without actAs(...) or asApp().");
  if (!request) return {};
  if (!request.token) return !request.ended && request.subject ? { "x-holon-subject": request.subject, ...(request.actor && { "x-holon-actor": request.actor }) } : {};
  if (request.ended) {
    if (request.authenticated) throw new Error("Cannot call an environment-bound dependency after its request has ended without actAs(...) or asApp().");
    return {};
  }
  if (request.expiresAt !== undefined && Date.now() / 1000 >= request.expiresAt) {
    refuse("The caller's identity has expired, so this can no longer call other apps for them. Work that takes longer calls them with actAs(...) or asApp().", ToolError);
  }
  return { "txn-token": request.token };
}

const REASON_PHRASE = /^[\t\x20-\x7e\x80-\xff]*$/;

export async function fetchEndpoint(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const { fetch, agent } = await (plain ??= import("undici").then(({ Agent, fetch }) => ({ fetch, agent: new Agent({ headersTimeout: 0, bodyTimeout: 0 }) })));
  const { body, status, statusText, headers } = await (fetch(input as string | URL, { ...init, dispatcher: agent } as Parameters<typeof undici.fetch>[1]) as unknown as Promise<Response>);
  return new Response(body, { status, headers, ...(REASON_PHRASE.test(statusText) && { statusText }) });
}

export function peerFetch(identity?: IdentityOverride): typeof fetch {
  const request = identity ? undefined : holder.getStore();
  return async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(init.headers);
    if (init.credentials !== "omit") for (const [name, value] of Object.entries(callerHeaders(identity, request))) headers.set(name, value);
    return fetchEndpoint(input, { ...init, headers });
  };
}
