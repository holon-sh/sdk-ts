import { context, propagation } from "@opentelemetry/api";
import { Client, ProtocolError, ProtocolErrorCode, SdkError, SdkErrorCode, SdkHttpError, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { CacheableRequestOptions, ClientCapabilities, ClientExtension, JsonSchemaValidator, PriorDiscovery } from "@modelcontextprotocol/client";
import { EVENTS_EXTENSION_ID } from "@modelcontextprotocol/client/ext/events";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/client/validators/cf-worker";
import { fetchEndpoint, peerCallSignal, peerFetch, peerScopeSignal, type IdentityOverride } from "#platform";
import { filesExtension } from "./ext/files.client.js";
import type { CallOptions } from "./protocol.js";
import type { EndpointBinding, Identity, ToolSession } from "./runtime.js";

export interface Connection {
  client: Client;
  ready: Promise<void>;
  close(): Promise<void>;
}

interface Shared {
  readonly name: string;
  /** Runs with a client and the options to call it with, whose signal also ends with the caller of the request being answered. With `tasks`, it runs at the endpoint that keeps them. */
  session<T>(options: CallOptions | undefined, run: (client: ToolSession, options: CallOptions, connection?: Connection) => Promise<T>, tasks?: ClientExtension): Promise<T>;
}

export interface HostedLink extends Shared { readonly hosted: true }

export interface EndpointLink extends Shared {
  readonly hosted: false;
  connected<T>(options: CallOptions | undefined, run: (connection: Connection, options: CallOptions) => Promise<T>, extension?: ClientExtension, mode?: { cleanup?: boolean }): Promise<T>;
  /** The server's endpoint, or with `kept` the one that keeps its tasks and serves its events. */
  endpoint(kept?: boolean): Endpoint;
  connect(binding: Endpoint, extension?: ClientExtension): Connection;
}

export type Link = HostedLink | EndpointLink;

// Stands in for asking a server what it supports, so that the request itself reaches the server and its refusal reaches the caller.
const peer: PriorDiscovery = { kind: "modern", discover: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {}, extensions: { [EVENTS_EXTENSION_ID]: {} } } } };

type Endpoint = EndpointBinding & { scopeSignal?: AbortSignal; callSignal?: AbortSignal };

const clientCapabilities: ClientCapabilities = { elicitation: { form: {}, url: {} } };

/** Where an app's environment says the server `name` is. On Holon, which keeps its tasks and serves its events, `kept` asks for Holon's own endpoint for that server. */
export function environment(name: string, identity?: IdentityOverride, kept = false): Endpoint {
  const prefix = `${name.toUpperCase().replaceAll("-", "_")}_MCP_`;
  const direct = process.env[`${prefix}URL`];
  if (!direct) throw new Error(`Dependency ${name} is unavailable (${prefix}URL). Provide a binding or set the environment variable.`);
  const holon = kept ? process.env.HOLON_APPS_URL : undefined;
  const endpoint = holon ? `${holon.replace(/\/$/, "")}/${name}/mcp` : direct;
  const token = holon ? undefined : process.env[`${prefix}TOKEN`];
  const scopeSignal = peerScopeSignal(identity);
  const callSignal = peerCallSignal(identity);
  return { endpoint, fetch: peerFetch(identity), ...(scopeSignal && { scopeSignal }), ...(callSignal && { callSignal }), ...(token && { authProvider: { token: async () => token } }) };
}

const STREAM_ENDED = -32000;

type Sent = Parameters<StreamableHTTPClientTransport["send"]>;

class Transport extends StreamableHTTPClientTransport {
  override send(...[message, options]: Sent): Promise<void> {
    if (!("id" in message && "method" in message) || options?.onRequestStreamEnd) return super.send(message, options);
    const onRequestStreamEnd = () => this.onmessage?.({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: STREAM_ENDED, message: "Response stream ended before a result was received; the outcome is unknown" },
    });
    return super.send(message, { ...options, onRequestStreamEnd });
  }
}

const schemas = new CfWorkerJsonSchemaValidator();

function connect(identity: Identity, resolved: Endpoint, extension?: ClientExtension): Connection {
  const client = new Client(
    { name: identity.name, version: identity.version },
    { capabilities: clientCapabilities, extensions: extension ? [filesExtension, extension] : [filesExtension], jsonSchemaValidator: schemas, openTelemetry: true },
  );
  const endpoint = new URL(resolved.endpoint);
  const transport = new Transport(endpoint, {
    authProvider: resolved.authProvider,
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      propagation.inject(context.active(), headers, { set: (carrier, key, value) => carrier.set(key, value) });
      return (resolved.fetch ?? fetchEndpoint)(input, { ...init, headers });
    },
    requestInit: { credentials: "include", redirect: "error" },
  });
  const ready = client.connect(transport, { prior: peer });
  return {
    client,
    ready,
    close: async () => {
      await transport.close();
      await ready.catch(() => {});
    },
  };
}

export function hostedLink(name: string, session: ToolSession): HostedLink {
  return { name, hosted: true, session: async (options = {}, run) => { options.signal?.throwIfAborted(); return run(session, options); } };
}

export function endpointLink(identity: Identity, name: string, endpoint: EndpointLink["endpoint"]): EndpointLink {
  const connected: EndpointLink["connected"] = async (given, run, extension, mode) => {
    given?.signal?.throwIfAborted();
    const resolved = endpoint(extension !== undefined);
    throwIfScopeEnded(resolved.scopeSignal);
    const signal = mode?.cleanup ? given?.signal : scopedSignal(given?.signal, resolved.callSignal);
    const options = signal ? { ...given, signal } : given ?? {};
    options.signal?.throwIfAborted();
    const active = connect(identity, resolved, extension);
    try {
      await untilAborted(active.ready, options.signal);
      return await run(active, options);
    } finally {
      await active.close();
    }
  };
  return {
    name,
    hosted: false,
    session: (options, run, tasks) => connected(options, (connection, options) => run(connection.client, options, connection), tasks),
    connected,
    endpoint,
    connect: (resolved, extension) => connect(identity, resolved, extension),
  };
}

export function sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, signal?.aborted ? 0 : milliseconds);
    signal?.addEventListener("abort", done, { once: true });
  });
}

export function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => {});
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
  const given = signals.filter(signal => signal !== undefined);
  return given.length > 1 ? AbortSignal.any(given) : given[0];
}

export function throwIfScopeEnded(scopeSignal: AbortSignal | undefined, signal?: AbortSignal): void {
  if (scopeSignal?.aborted && !signal?.aborted) {
    throw new Error("Cannot call an environment-bound dependency after its request has ended without actAs(...) or asApp().");
  }
}

export function patient(options?: CacheableRequestOptions): CacheableRequestOptions {
  return options?.timeout === undefined
    ? { ...options, timeout: 2 ** 31 - 1 }
    : { onprogress: () => {}, resetTimeoutOnProgress: true, ...options };
}

/** Whether an error came from a function, a server or a network that broke, so that the same request may work later. Anything else is a refusal. */
export function isPassing(error: unknown): boolean {
  if (SdkHttpError.isInstance(error)) return error.status === undefined || error.status === 429 || error.status >= 500;
  if (ProtocolError.isInstance(error)) return error.code === ProtocolErrorCode.InternalError || error.code === STREAM_ENDED;
  return error instanceof TypeError || (SdkError.isInstance(error) && [SdkErrorCode.ConnectionClosed, SdkErrorCode.RequestTimeout].includes(error.code));
}

/** How long to wait after so many failures in a row: about twice as long each time, up to half a minute. */
export const retryDelay = (failures: number): number => (0.5 + Math.random() / 2) * Math.min(30_000, 500 * 2 ** failures);

export function expect(schema: object | undefined, label: string): (value: unknown) => void {
  let check: JsonSchemaValidator<unknown> | undefined;
  return value => {
    if (!schema) return;
    const { valid, errorMessage } = value === undefined ? { valid: false, errorMessage: "missing structuredContent" } : (check ??= schemas.getValidator(schema))(value);
    if (!valid) throw new Error(`Invalid ${label}: ${JSON.stringify(errorMessage)}`);
  };
}
