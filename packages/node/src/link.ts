import { context, propagation } from "@opentelemetry/api";
import { Client, DEFAULT_REQUEST_TIMEOUT_MSEC, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { CacheableRequestOptions, ClientCapabilities, ClientExtension, PriorDiscovery, JsonSchemaValidator } from "@modelcontextprotocol/client";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/client/validators/cf-worker";
import { fetchEndpoint, peerFetch, peerScopeSignal, type IdentityOverride } from "#platform";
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
  session<T>(options: CallOptions | undefined, run: (client: ToolSession, connection?: Connection) => Promise<T>, extension?: ClientExtension): Promise<T>;
}

export interface HostedLink extends Shared { readonly hosted: true }

export interface EndpointLink extends Shared {
  readonly hosted: false;
  connected<T>(options: CallOptions | undefined, run: (connection: Connection) => Promise<T>, extension?: ClientExtension): Promise<T>;
  endpoint(): Endpoint;
  /** Connects and, for an extension, first asks the server what it supports, which `connected` does not do. */
  connect(binding: Endpoint, extension?: ClientExtension): Connection;
}

export type Link = HostedLink | EndpointLink;

const peer: PriorDiscovery = { kind: "modern", discover: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } };

type Endpoint = EndpointBinding & { scopeSignal?: AbortSignal };

const clientCapabilities: ClientCapabilities = { elicitation: { form: {}, url: {} } };

export function environment(name: string, identity?: IdentityOverride): Endpoint {
  const prefix = `${name.toUpperCase().replaceAll("-", "_")}_MCP_`;
  const endpoint = process.env[`${prefix}URL`];
  const token = process.env[`${prefix}TOKEN`];
  const scopeSignal = peerScopeSignal(identity);
  if (endpoint) return { endpoint, fetch: peerFetch(identity), ...(scopeSignal && { scopeSignal }), ...(token && { authProvider: { token: async () => token } }) };
  throw new Error(`Dependency ${name} is unavailable (${prefix}URL). Provide a binding or set the environment variable.`);
}

type Sent = Parameters<StreamableHTTPClientTransport["send"]>;

class Transport extends StreamableHTTPClientTransport {
  override send(...[message, options]: Sent): Promise<void> {
    if (!("id" in message && "method" in message) || options?.onRequestStreamEnd) return super.send(message, options);
    const onRequestStreamEnd = () => this.onmessage?.({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32000, message: "Response stream ended before a result was received; the outcome is unknown" },
    });
    return super.send(message, { ...options, onRequestStreamEnd });
  }
}

const schemas = new CfWorkerJsonSchemaValidator();

function connect(identity: Identity, resolved: Endpoint, extension?: ClientExtension, prior?: PriorDiscovery): Connection {
  const client = new Client(
    { name: identity.name, version: identity.version },
    { capabilities: clientCapabilities, extensions: extension ? [filesExtension, extension] : [filesExtension], versionNegotiation: { mode: "auto" }, jsonSchemaValidator: schemas, openTelemetry: true },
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
  const ready = client.connect(transport, prior ? { prior } : undefined);
  return {
    client,
    ready,
    close: async () => {
      const ended = new AbortController();
      await Promise.race([transport.terminateSession().catch(() => {}), sleep(DEFAULT_REQUEST_TIMEOUT_MSEC, ended.signal)]);
      ended.abort();
      await transport.close();
      await ready.catch(() => {});
    },
  };
}

export function hostedLink(name: string, session: ToolSession): HostedLink {
  return { name, hosted: true, session: async (options, run) => { options?.signal?.throwIfAborted(); return run(session); } };
}

export function endpointLink(identity: Identity, name: string, endpoint: () => Endpoint): EndpointLink {
  const connected = async <T>(options: CallOptions | undefined, run: (connection: Connection) => Promise<T>, extension?: ClientExtension): Promise<T> => {
    options?.signal?.throwIfAborted();
    const active = connect(identity, endpoint(), extension, peer);
    try {
      await untilAborted(active.ready, options?.signal);
      return await run(active);
    } finally {
      await active.close();
    }
  };
  return {
    name,
    hosted: false,
    session: (options, run, extension) => connected(options, connection => run(connection.client, connection), extension),
    connected,
    endpoint,
    connect: (resolved, extension) => connect(identity, resolved, extension, extension ? undefined : peer),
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

export function scopedSignal(signal: AbortSignal | undefined, scopeSignal: AbortSignal | undefined): AbortSignal | undefined {
  return signal && scopeSignal ? AbortSignal.any([signal, scopeSignal]) : signal ?? scopeSignal;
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

export function expect(schema: object | undefined, label: string): (value: unknown) => void {
  let check: JsonSchemaValidator<unknown> | undefined;
  return value => {
    if (!schema) return;
    const { valid, errorMessage } = value === undefined ? { valid: false, errorMessage: "missing structuredContent" } : (check ??= schemas.getValidator(schema))(value);
    if (!valid) throw new Error(`Invalid ${label}: ${JSON.stringify(errorMessage)}`);
  };
}
