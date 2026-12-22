import { context, propagation, type TextMapSetter } from "@opentelemetry/api";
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
  capabilities(): Promise<ServerCapabilities | undefined>;
  close(): Promise<void>;
}

export interface ConnectOptions {
  extensions?: ClientExtension[];
  discover?: boolean;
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

export const clientCapabilities: ClientCapabilities = { elicitation: { form: {}, url: {} } };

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
          if ("id" in message && !("method" in message) && (typeof message.id === "string" || typeof message.id === "number")) {
            this.#pending.delete(message.id);
          }
          value(message);
        });
      },
    });
  }

  override send(...[message, options]: Sent): Promise<void> {
    const req = !Array.isArray(message) && "method" in message && "id" in message
      && (typeof message.id === "string" || typeof message.id === "number")
      && !STREAMING_METHODS.has(message.method)
      ? message
      : undefined;
    if (!req) return super.send(message, options);
    const { id } = req;
    this.#pending.add(id);
    const onAbort = () => { this.#pending.delete(id); };
    options?.requestSignal?.addEventListener("abort", onAbort, { once: true });
    return super.send(message, {
      ...options,
      onRequestStreamEnd: () => {
        options?.requestSignal?.removeEventListener("abort", onAbort);
        options?.onRequestStreamEnd?.();
        if (this.#pending.delete(id)) {
          this.onmessage?.({
            jsonrpc: "2.0",
            id,
            error: { code: -32000, message: "Response stream ended before a result was received; the outcome is unknown" },
          });
        }
      },
    }).catch(error => {
      options?.requestSignal?.removeEventListener("abort", onAbort);
      this.#pending.delete(id);
      throw error;
    });
  }

  override close(): Promise<void> {
    this.#pending.clear();
    return super.close();
  }
}

export const schemas: jsonSchemaValidator = new CfWorkerJsonSchemaValidator();

const headerSetter: TextMapSetter<Headers> = {
  set(carrier, key, value) { carrier.set(key, value); },
};

function connect(identity: Identity, resolved: Endpoint, onclose?: (connection: Connection) => void, options?: ConnectOptions): Connection {
  const extensions: ClientExtension[] = [filesExtension, ...(options?.extensions ?? [])];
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
      propagation.inject(context.active(), headers, headerSetter);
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
  const capabilities = prior ? async () => (await client.discover()).capabilities : async () => client.getServerCapabilities();
  const connection: Connection = {
    client,
    resolved,
    ready,
    capabilities,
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
  let kept: Connection | undefined;
  let keptTasks: Connection | undefined;
  const connected = async <T>(options: CallOptions | undefined, run: (connection: Connection) => Promise<T>, mode?: { tasks?: boolean }): Promise<T> => {
    options?.signal?.throwIfAborted();
    const resolved = endpoint();
    const scoped = resolved.scoped === true;
    const tasks = mode?.tasks === true;
    const connectOpts = tasks ? { extensions: [new TasksClientExtension()] } : undefined;
    let active: Connection;
    if (scoped) {
      active = connect(identity, resolved, undefined, connectOpts);
    } else if (tasks) {
      active = keptTasks ??= connect(identity, resolved, closed => { if (keptTasks === closed) keptTasks = undefined; }, connectOpts);
    } else {
      active = kept ??= connect(identity, resolved, closed => { if (kept === closed) kept = undefined; });
    }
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
    close: async () => {
      await Promise.all([kept?.close(), keptTasks?.close()]);
    },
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
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener("abort", aborted, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
  });
}

export function patient(options?: CacheableRequestOptions): CacheableRequestOptions {
  return options?.timeout === undefined
    ? { ...options, timeout: 2 ** 31 - 1 }
    : { onprogress: () => {}, resetTimeoutOnProgress: true, ...options };
}

export type Expect = (schema: object | undefined, label: string) => (value: unknown) => void;

export const unchecked = <T>(): StandardSchemaV1<unknown, T> => ({ "~standard": { version: 1, vendor: "holon-sh", validate: value => ({ value: (value ?? {}) as T }) } });
