import { createHash } from "node:crypto";
import type * as undici from "undici";
import { holder, isServingOnPlatform, refuse, type Answering } from "../holder.js";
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
    refuse("The caller's identity has expired, so this can no longer call other apps for them. Work that takes longer calls them with actAs(...) or asApp().", ToolError);
  }
  return { "x-holon-context": request.token };
}

const REASON_PHRASE = /^[\t\x20-\x7e\x80-\xff]*$/;

const requestInit = ({ method, headers, redirect, credentials, signal, body }: Request) =>
  ({ method, headers, redirect, credentials, signal, ...(body !== null && { body, duplex: "half" as const }) });

export async function fetchEndpoint(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const { fetch, agent } = await (plain ??= import("undici").then(({ Agent, fetch }) => ({ fetch, agent: new Agent({ headersTimeout: 0, bodyTimeout: 0 }) })));
  const request = input instanceof Request ? new Request(input, init) : undefined;
  const { body, status, statusText, headers } = await (fetch(
    request ? request.url : input as string | URL,
    { ...(request ? requestInit(request) : init), dispatcher: agent } as undici.RequestInit,
  ) as unknown as Promise<Response>);
  return new Response(body, { status, headers, ...(REASON_PHRASE.test(statusText) && { statusText }) });
}

export function peerFetch(identity?: IdentityOverride): typeof fetch {
  const request = identity ? undefined : holder.getStore();
  return async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const given = input instanceof Request ? input : undefined;
    const headers = new Headers(init.headers ?? given?.headers);
    if ((init.credentials ?? given?.credentials) !== "omit") for (const [name, value] of Object.entries(callerHeaders(identity, request))) headers.set(name, value);
    return fetchEndpoint(input, { ...init, headers });
  };
}
