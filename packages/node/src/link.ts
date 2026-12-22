import { context, propagation } from "@opentelemetry/api";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { CacheableRequestOptions, ClientCapabilities, ClientExtension, PriorDiscovery, ServerCapabilities, StandardSchemaV1, jsonSchemaValidator } from "@modelcontextprotocol/client";
import { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/client/validators/cf-worker";
import { peerFetch, peerScopeSignal, type IdentityOverride } from "#platform";
import { filesExtension } from "./ext/files.client.js";
import type { CallOptions } from "./protocol.js";
import type { EndpointBinding, Identity, ToolSession } from "./runtime.js";

export interface Connection {
  client: Client;
  resolved: EndpointBinding;
  authorization?: string;
  ready: Promise<void>;
  capabilities(options?: CallOptions): Promise<ServerCapabilities | undefined>;
  /** Call a tool that may answer with a task or an upload request, and read tasks. */
  tasks: TasksClientExtension;
  close(): Promise<void>;
}

export interface ConnectOptions {
  extensions?: ClientExtension[];
  discover?: boolean;
  tasks?: boolean;
}

interface Shared {
  readonly name: string;
  session<T>(options: CallOptions | undefined, run: (client: ToolSession, connection?: Connection) => Promise<T>, mode?: { tasks?: boolean }): Promise<T>;
}

export interface HostedLink extends Shared { readonly hosted: true }

export interface EndpointLink extends Shared {
  readonly hosted: false;
  connected<T>(options: CallOptions | undefined, run: (connection: Connection) => Promise<T>, mode?: { tasks?: boolean }): Promise<T>;
  endpoint(): Endpoint;
  connect(binding: Endpoint, options?: ConnectOptions): Connection;
  close(): Promise<void>;
}

export type Link = HostedLink | EndpointLink;

const PRIOR: unique symbol = Symbol("prior");
const peer: PriorDiscovery = { kind: "modern", discover: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } };

type Endpoint = EndpointBinding & { [PRIOR]?: PriorDiscovery; scopeSignal?: AbortSignal };

const clientCapabilities: ClientCapabilities = { elicitation: { form: {}, url: {} } };

export function environment(name: string, identity?: IdentityOverride): Endpoint {
  const prefix = `${name.toUpperCase().replaceAll("-", "_")}_MCP_`;
  const endpoint = process.env[`${prefix}URL`];
  const token = process.env[`${prefix}TOKEN`];
  const scopeSignal = peerScopeSignal(identity);
  if (endpoint) return { endpoint, scoped: true, fetch: peerFetch(identity), [PRIOR]: peer, ...(scopeSignal && { scopeSignal }), ...(token && { authProvider: { token: async () => token } }) };
  throw new Error(`Dependency ${name} is unavailable (${prefix}URL). Provide a binding or set the environment variable.`);
}

type Sent = Parameters<StreamableHTTPClientTransport["send"]>;
const STREAMING_METHODS = new Set(["events/stream", "subscriptions/listen"]);

class Transport extends StreamableHTTPClientTransport {
  readonly #pending = new Set<string | number>();

  constructor(url: URL, options?: ConstructorParameters<typeof StreamableHTTPClientTransport>[1]) {
    super(url, options);
    type Receive = StreamableHTTPClientTransport["onmessage"];
    let handler: Receive;
    Object.defineProperty(this, "onmessage", {
      configurable: true,
      get: () => handler,
      set: (value: Receive) => {
        handler = value && (message => {
          if (!("method" in message) && message.id !== undefined) this.#pending.delete(message.id);
          value(message);
        });
      },
    });
  }

  override send(...[message, options]: Sent): Promise<void> {
    if (!("id" in message) || !("method" in message) || STREAMING_METHODS.has(message.method)) return super.send(message, options);
    const { id } = message;
    this.#pending.add(id);
    const onAbort = () => { this.#pending.delete(id); };
    const settle = () => {
      options?.requestSignal?.removeEventListener("abort", onAbort);
      return this.#pending.delete(id);
    };
    options?.requestSignal?.addEventListener("abort", onAbort, { once: true });
    return super.send(message, {
      ...options,
      onRequestStreamEnd: () => {
        options?.onRequestStreamEnd?.();
        if (settle()) {
          this.onmessage?.({
            jsonrpc: "2.0",
            id,
            error: { code: -32000, message: "Response stream ended before a result was received; the outcome is unknown" },
          });
        }
      },
    }).catch(error => {
      settle();
      throw error;
    });
  }

  override close(): Promise<void> {
    this.#pending.clear();
    return super.close();
  }
}

export const schemas: jsonSchemaValidator = new CfWorkerJsonSchemaValidator();

function connect(identity: Identity, resolved: Endpoint, onclose?: (connection: Connection) => void, options?: ConnectOptions): Connection {
  const tasks = new TasksClientExtension();
  const extensions: ClientExtension[] = [...(options?.tasks ? [filesExtension(), tasks] : [filesExtension(tasks)]), ...(options?.extensions ?? [])];
  const client = new Client(
    { name: identity.name, version: identity.version },
    { capabilities: clientCapabilities, extensions, versionNegotiation: { mode: "auto" }, jsonSchemaValidator: schemas, openTelemetry: true },
  );
  const endpoint = new URL(resolved.endpoint);
  const transport = new Transport(endpoint, {
    authProvider: resolved.authProvider,
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      if (String(input) === endpoint.href) connection.authorization = headers.get("authorization") ?? undefined;
      propagation.inject(context.active(), headers, { set: (carrier, key, value) => carrier.set(key, value) });
      return (resolved.fetch ?? fetch)(input, { ...init, headers });
    },
    requestInit: { credentials: "include", redirect: "error", headers: resolved.installationUID ? { "X-Holon-Installation-UID": resolved.installationUID } : {} },
  });
  transport.onclose = () => onclose?.(connection);
  const prior = options?.discover ? undefined : resolved[PRIOR];
  const ready = client.connect(transport, prior ? { prior } : undefined).catch(async (error: unknown) => {
    await transport.close();
    throw error;
  });
  const capabilities = prior ? async (options?: CallOptions) => (await client.discover(options)).capabilities : async () => client.getServerCapabilities();
  const connection: Connection = {
    client,
    resolved,
    ready,
    capabilities,
    tasks,
    close: async () => {
      await transport.terminateSession().catch(() => {});
      await transport.close();
      await ready.catch(() => {});
    },
  };
  return connection;
}

export function hostedLink(name: string, session: ToolSession): HostedLink {
  return { name, hosted: true, session: async (options, run) => { options?.signal?.throwIfAborted(); return run(session); } };
}

export function endpointLink(identity: Identity, name: string, endpoint: () => Endpoint): EndpointLink {
  const kept: Partial<Record<"default" | "tasks", Connection>> = {};
  const connected = async <T>(options: CallOptions | undefined, run: (connection: Connection) => Promise<T>, mode?: { tasks?: boolean }): Promise<T> => {
    options?.signal?.throwIfAborted();
    const resolved = endpoint();
    const scoped = resolved.scoped === true;
    const slot = mode?.tasks ? "tasks" : "default";
    const active = scoped
      ? connect(identity, resolved, undefined, mode)
      : (kept[slot] ??= connect(identity, resolved, closed => { if (kept[slot] === closed) delete kept[slot]; }, mode));
    try {
      await untilAborted(active.ready, options?.signal);
      return await run(active);
    } finally {
      if (scoped) await active.close();
    }
  };
  return {
    name,
    hosted: false,
    session: (options, run, mode) => connected(options, connection => run(connection.client, connection), mode),
    connected,
    endpoint,
    connect: (resolved, options) => connect(identity, resolved, undefined, options),
    close: async () => { await Promise.all(Object.values(kept).map(connection => connection?.close())); },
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

export type Expect = (schema: object | undefined, label: string) => (value: unknown) => void;

export const unchecked = <T>(): StandardSchemaV1<unknown, T> => ({ "~standard": { version: 1, vendor: "holon-sh", validate: value => ({ value: (value ?? {}) as T }) } });
