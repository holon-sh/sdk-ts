import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type * as undici from "undici";
import { holder, isServingOnPlatform, type Answering } from "../holder.js";
import { ToolError } from "../protocol.js";
import type { File } from "./files.js";

export { checkCall } from "../holder.js";

export type IdentityOverride = { kind: "user"; subject: string; actor?: string } | { kind: "app" };

export async function base64(file: File): Promise<string> {
  return Buffer.from(await new Response(file.stream()).arrayBuffer()).toString("base64");
}

export async function sha256(file: File): Promise<string | undefined> {
  const hash = createHash("sha256");
  for await (const chunk of file.stream()) hash.update(chunk);
  return hash.digest("base64url");
}

const dispatch = (fetch: typeof undici.fetch, agent: undici.Agent, input: string | URL | Request, init: RequestInit): Promise<Response> =>
  fetch(input as string | URL, { ...init, dispatcher: agent } as Parameters<typeof undici.fetch>[1]) as unknown as Promise<Response>;

let plain: Promise<{ fetch: typeof undici.fetch; agent: undici.Agent }> | undefined;

export function peerScopeSignal(identity?: IdentityOverride): AbortSignal | undefined {
  if (identity) return undefined;
  const request = holder.getStore();
  return request?.authenticated && request.token ? request.signal : undefined;
}

/** A call for the request's caller stops when that caller hangs up or cancels. One for `actAs` or `asApp` goes on. */
export function peerCallSignal(identity?: IdentityOverride): AbortSignal | undefined {
  return identity ? undefined : holder.getStore()?.abandoned?.signal;
}

function callerHeaders(identity: IdentityOverride | undefined, request: Answering | undefined): Record<string, string> {
  if (identity?.kind === "app") return {};
  if (identity) return { "x-holon-subject": identity.subject, ...(identity.actor && { "x-holon-actor": identity.actor }) };
  if (!request && isServingOnPlatform()) throw new Error("Cannot call an environment-bound dependency outside an active request without actAs(...) or asApp().");
  if (!request?.token) return {};
  if (request.ended) {
    if (request.authenticated) throw new Error("Cannot call an environment-bound dependency after its request has ended without actAs(...) or asApp().");
    return {};
  }
  if (request.expiresAt !== undefined && Date.now() / 1000 >= request.expiresAt) {
    throw new ToolError("The caller's identity has expired, so this can no longer call other apps for them. Work that takes longer runs as a task, or calls them with actAs(...) or asApp().");
  }
  return { "x-holon-context": request.token };
}

const REASON_PHRASE = /^[\t\x20-\x7e\x80-\xff]*$/;

export async function fetchEndpoint(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const { fetch, agent } = await (plain ??= import("undici").then(({ Agent, fetch }) => ({ fetch, agent: new Agent({ headersTimeout: 0, bodyTimeout: 0 }) })));
  const { body, status, statusText, headers } = await dispatch(fetch, agent, input, init);
  return new Response(body, { status, headers, ...(REASON_PHRASE.test(statusText) && { statusText }) });
}

/**
 * Keeps the identity of whoever a task runs for until the task ends. Holon signs one for a few minutes, and exchanges it
 * for the next as long as the task runs ([RFC 8693](https://www.rfc-editor.org/rfc/rfc8693.html#section-2.1)).
 */
export async function keepIdentity(request: Answering, ended: AbortSignal): Promise<void> {
  const holon = process.env.HOLON_APPS_URL?.replace(/\/$/, "");
  const left = () => (request.expiresAt ?? 0) * 1000 - Date.now();
  while (holon && request.token && left() > 0) {
    try {
      // Halfway, which leaves time to ask again.
      await sleep(Math.max(1000, left() / 2), undefined, { signal: ended, ref: false });
      const body = new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: request.token,
        subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      });
      const response = await fetchEndpoint(`${holon}/auth/token`, { method: "POST", body, signal: AbortSignal.any([ended, AbortSignal.timeout(10_000)]) });
      const issued = await response.json() as { access_token: string; expires_in: number };
      if (response.ok) Object.assign(request, { token: issued.access_token, expiresAt: Date.now() / 1000 + issued.expires_in });
    } catch {
      if (ended.aborted) return;
    }
  }
}

export function peerFetch(identity?: IdentityOverride): typeof fetch {
  const request = identity ? undefined : holder.getStore();
  return async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(init.headers);
    if (init.credentials !== "omit") for (const [name, value] of Object.entries(callerHeaders(identity, request))) headers.set(name, value);
    return fetchEndpoint(input, { ...init, headers });
  };
}
