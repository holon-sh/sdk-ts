import { context, propagation } from "@opentelemetry/api";
import type { CacheableRequestOptions, Client, ClientExtension, JsonSchemaValidator, PriorDiscovery, ProtocolError, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/client/validators/cf-worker";
import { fetchEndpoint, peerAccess } from "#platform";
import { filesExtension } from "./ext/files.client.js";
import type { CallOptions } from "./protocol.js";
import type { EndpointBinding, Identity, ToolSession } from "./runtime.js";

export interface Connection {
  client: Client;
  close(): Promise<void>;
}

export type IdentityOverride = { kind: "user"; subject: string; actor?: string } | { kind: "app" };
export type Endpoint = EndpointBinding & { ask?: boolean; scopeSignal?: AbortSignal; callSignal?: AbortSignal; headers?: CallOptions["headers"] };
type Session = <T>(options: CallOptions | undefined, run: (client: ToolSession, options: CallOptions, connection?: Connection) => Promise<T>, tasks?: ClientExtension) => Promise<T>;

export interface EndpointLink {
  readonly name: string;
  readonly hosted: false;
  /** Runs with a client and the options to call it with, whose signal also ends with the caller of the request being answered. */
  session: Session;
  connected<T>(options: CallOptions | undefined, run: (connection: Connection, options: CallOptions) => Promise<T>, extension?: ClientExtension): Promise<T>;
  /** The server's endpoint, or with `events` the one that serves its events. */
  endpoint(events?: boolean): Endpoint;
  open(binding: Endpoint, signal?: AbortSignal, extension?: ClientExtension): Promise<Connection>;
}

export type Link = { readonly name: string; readonly hosted: true; session: Session } | EndpointLink;

// Stands in for asking a server what it supports, so that the request itself reaches the server and its refusal reaches the caller.
const peer: PriorDiscovery = { kind: "modern", discover: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {}, extensions: { "io.modelcontextprotocol/events": {} } } } };
const STREAM_ENDED = -32000;
const schemas = new CfWorkerJsonSchemaValidator();
const noop = () => {};

let loadedClient: typeof import("@modelcontextprotocol/client") | undefined;
let clientRuntime: Promise<{ Client: typeof Client; Transport: typeof StreamableHTTPClientTransport }> | undefined;

const loadClient = () => (clientRuntime ??= import("@modelcontextprotocol/client").then(mod => ({
  Client: (loadedClient = mod).Client,
  Transport: class extends mod.StreamableHTTPClientTransport {
    override send(...[message, options]: Parameters<StreamableHTTPClientTransport["send"]>): Promise<void> {
      if (!("id" in message && "method" in message) || options?.onRequestStreamEnd) return super.send(message, options);
      return super.send(message, {
        ...options,
        onRequestStreamEnd: () => this.onmessage?.({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: STREAM_ENDED, message: "Response stream ended before a result was received; the outcome is unknown" },
        }),
      });
    }
  },
})).catch((error: unknown) => {
  clientRuntime = undefined;
  throw error;
}));

export const isProtocolError = (error: unknown, ...codes: number[]): error is ProtocolError =>
  Boolean(loadedClient?.ProtocolError.isInstance(error) && codes.includes(error.code));

export const createProtocolError = (code: number, message: string, data?: unknown): ProtocolError =>
  new loadedClient!.ProtocolError(code, message, data);

/** Where an app's environment says the server `name` is. On Holon, which serves its events, `events` asks for Holon's own endpoint for that server. */
export function environment(name: string, identity?: IdentityOverride, events = false): Endpoint {
  const prefix = `${name.toUpperCase().replaceAll("-", "_")}_MCP_`;
  const direct = process.env[`${prefix}URL`];
  const apps = process.env.HOLON_APPS_URL;
  const holon = apps && (events || !direct) ? `${apps.replace(/\/$/, "")}/${encodeURIComponent(name)}/mcp` : undefined;
  const endpoint = holon ?? direct;
  if (!endpoint) throw unavailable(name, prefix);
  const token = holon ? undefined : process.env[`${prefix}TOKEN`];
  return { endpoint, ask: !direct && !events, ...peerAccess(identity), ...(token && { authProvider: { token: async () => token } }) };
}

const unavailable = (name: string, prefix: string) => new Error(`Dependency ${name} is unavailable (${prefix}URL). Provide a binding or set the environment variable.`);

async function locate(name: string, endpoint: string | URL, signal?: AbortSignal | null): Promise<string | Response> {
  const answer = await fetchEndpoint(endpoint, { redirect: "manual", signal });
  if (answer.status >= 500) return answer;
  await answer.body?.cancel();
  const at = answer.headers.get("location");
  if (answer.status === 307 && at) return at;
  throw unavailable(name, `${name.toUpperCase().replaceAll("-", "_")}_MCP_`);
}

export function hostedLink(name: string, session: ToolSession): Extract<Link, { hosted: true }> {
  return { name, hosted: true, session: async (options = {}, run) => { options.signal?.throwIfAborted(); return run(session, options); } };
}

export function endpointLink(identity: Identity, name: string, endpoint: EndpointLink["endpoint"]): EndpointLink {
  const open: EndpointLink["open"] = async (resolved, signal, extension) => {
    signal?.throwIfAborted();
    const { Client, Transport } = await untilAborted(loadClient(), signal);
    const client = new Client(
      { name: identity.name, version: identity.version },
      { capabilities: { elicitation: { form: {}, url: {} } }, extensions: extension ? [filesExtension, extension] : [filesExtension], jsonSchemaValidator: schemas, openTelemetry: true },
    );
    const transport = new Transport(new URL(resolved.endpoint), {
      authProvider: resolved.authProvider,
      fetch: async (input, init) => {
        const at = resolved.ask ? await locate(name, input, init?.signal) : input;
        if (at instanceof Response) return at;
        const headers = new Headers(init?.headers);
        propagation.inject(context.active(), headers, { set: (carrier, key, value) => carrier.set(key, value) });
        return (resolved.fetch ?? fetchEndpoint)(at, { ...init, headers });
      },
      requestInit: { credentials: "include", redirect: "error", headers: resolved.headers },
    });
    const ready = client.connect(transport, { prior: peer });
    const close = async () => {
      await transport.close();
      await ready.catch(noop);
    };
    try {
      await untilAborted(ready, signal);
      return { client, close };
    } catch (error) {
      await close().catch(noop);
      throw error;
    }
  };
  const connected: EndpointLink["connected"] = async (given, run, extension) => {
    given?.signal?.throwIfAborted();
    const resolved = endpoint();
    throwIfScopeEnded(resolved.scopeSignal);
    const options = { ...given, signal: scopedSignal(given?.signal, resolved.callSignal) };
    const active = await open(resolved, options.signal, extension);
    try {
      return await run(active, options);
    } catch (error) {
      if (options.signal?.aborted && loadedClient?.SdkError.isInstance(error) && error.code === loadedClient.SdkErrorCode.RequestTimeout) {
        throw options.signal.reason;
      }
      throw error;
    } finally {
      await active.close();
    }
  };
  return {
    name,
    hosted: false,
    session: (options, run, tasks) => connected(options, (connection, opts) => run(connection.client, opts, connection), tasks),
    connected,
    endpoint,
    open,
  };
}

export function scoped(link: EndpointLink, signal?: AbortSignal, kept?: boolean, extra?: AbortSignal): { resolved: Endpoint; stopSignal: AbortSignal | undefined } {
  const resolved = link.endpoint(kept);
  throwIfScopeEnded(resolved.scopeSignal, signal);
  return { resolved, stopSignal: scopedSignal(signal, resolved.scopeSignal, resolved.callSignal, extra) };
}

export function sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, milliseconds);
    signal?.addEventListener("abort", done, { once: true });
  });
}

export function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(noop);
    return Promise.reject(signal.reason);
  }
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener("abort", aborted, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
  });
}

/** A signal that aborts with the first of these to abort. */
export function scopedSignal(...signals: (AbortSignal | undefined)[]): AbortSignal | undefined {
  const given = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  return given.length > 1 ? AbortSignal.any(given) : given[0];
}

export function throwIfScopeEnded(scopeSignal: AbortSignal | undefined, signal?: AbortSignal): void {
  if (scopeSignal?.aborted && !signal?.aborted) {
    throw new Error("Cannot call an environment-bound dependency after its request has ended without withSubject(...).");
  }
}

export function patient(options?: CacheableRequestOptions): CacheableRequestOptions {
  return options?.timeout === undefined
    ? { ...options, timeout: 2 ** 31 - 1 }
    : { onprogress: noop, resetTimeoutOnProgress: true, ...options };
}

/** Whether an error came from a function, a server or a network that broke, so that the same request may work later. Anything else is a refusal. */
export function isPassing(error: unknown): boolean {
  if (!loadedClient) return error instanceof TypeError;
  const { ProtocolErrorCode, SdkError, SdkErrorCode, SdkHttpError } = loadedClient;
  if (SdkHttpError.isInstance(error)) return error.status === undefined || error.status === 429 || error.status >= 500;
  if (isProtocolError(error, ProtocolErrorCode.InternalError, STREAM_ENDED)) return true;
  return error instanceof TypeError || (SdkError.isInstance(error) && [SdkErrorCode.ConnectionClosed, SdkErrorCode.RequestTimeout].includes(error.code));
}

/** How long to wait after so many failures in a row: about twice as long each time, up to half a minute. */
export const retryDelay = (failures: number): number => (0.5 + Math.random() / 2) * Math.min(30_000, 500 * 2 ** failures);

export function expect(schema: object | undefined, label: string): (value: unknown) => void {
  if (!schema) return noop;
  let check: JsonSchemaValidator<unknown> | undefined;
  return value => {
    const { valid, errorMessage } = value === undefined ? { valid: false, errorMessage: "missing structuredContent" } : (check ??= schemas.getValidator(schema))(value);
    if (!valid) throw new Error(`Invalid ${label}: ${JSON.stringify(errorMessage)}`);
  };
}
