import { createHash } from "node:crypto";
import { lookup } from "node:dns";
import { isIP, type LookupFunction } from "node:net";
import type * as undici from "undici";
import { holder, isServingOnPlatform, type Answering } from "../holder.js";

export { checkCall } from "../holder.js";

export type IdentityOverride = { kind: "user"; subject: string; actor?: string } | { kind: "app" };

export async function base64(blob: Blob): Promise<string> {
  return Buffer.from(await blob.arrayBuffer()).toString("base64");
}

export async function sha256(blob: Blob): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of blob.stream()) hash.update(chunk);
  return hash.digest("base64url");
}

const dispatch = (fetch: typeof undici.fetch, agent: undici.Agent, input: string | URL | Request, init: RequestInit): Promise<Response> =>
  fetch(input as string | URL, { ...init, dispatcher: agent } as Parameters<typeof undici.fetch>[1]) as unknown as Promise<Response>;

let loaded: Promise<{ fetch: typeof undici.fetch; agent: undici.Agent; global: (address: string) => boolean }> | undefined;

export async function fetchGlobal(url: string, init: RequestInit): Promise<Response> {
  const { fetch, agent, global } = await (loaded ??= load());
  const host = new URL(url).hostname.replace(/^\[(.*)\]$/, "$1");
  if (isIP(host) && !global(host)) throw new TypeError("fetch failed", { cause: new Error("the address is not globally reachable") });
  return dispatch(fetch, agent, url, init);
}

let plain: Promise<{ fetch: typeof undici.fetch; agent: undici.Agent }> | undefined;

export function peerScopeSignal(identity?: IdentityOverride): AbortSignal | undefined {
  if (identity) return undefined;
  const request = holder.getStore();
  return request?.authenticated && request.token ? request.signal : undefined;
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
    throw new Error("The active request's caller context has expired; long-running work must call dependencies with actAs(...) or asApp().");
  }
  return { "x-holon-context": request.token };
}

const REASON_PHRASE = /^[\t\x20-\x7e\x80-\xff]*$/;

export async function fetchEndpoint(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const { fetch, agent } = await (plain ??= import("undici").then(({ Agent, fetch }) => ({ fetch, agent: new Agent({ headersTimeout: 0, bodyTimeout: 0 }) })));
  const { body, status, statusText, headers } = await dispatch(fetch, agent, input, init);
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

async function load() {
  const [{ Agent, fetch }, { default: ipaddr }] = await Promise.all([import("undici"), import("ipaddr.js")]);
  const nat64 = ipaddr.parseCIDR("64:ff9b::/96");
  const global = (address: string) => {
    let ip = ipaddr.process(address);
    if (ip.kind() === "ipv6" && ip.match(nat64)) ip = new ipaddr.IPv4(ip.toByteArray().slice(12));
    return ip.range() === "unicast";
  };
  const resolve: LookupFunction = (hostname, options, callback) => lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "");
    const usable = addresses.filter(({ address }) => global(address));
    const [first] = usable;
    if (!first) return callback(Object.assign(new Error("the host has no globally reachable address"), { code: "ENOTFOUND" }), "");
    if (options.all) callback(null, usable);
    else callback(null, first.address, first.family);
  });
  const agent = new Agent({ connect: { lookup: resolve } });
  return { fetch, agent, global };
}
