// The client side of MCP Events, the draft extension of the Triggers & Events Working Group:
// https://github.com/modelcontextprotocol/experimental-ext-triggers-events/blob/main/docs/design-sketch-proposal.md
import { ProtocolError } from "@modelcontextprotocol/client";
import { fieldValue, patient, sleep, unchecked, untilAborted, type EndpointLink, type Expect } from "../link.js";
import type { CallOptions, EventOccurrence, EventType, SubscribeOptions, Subscription } from "../protocol.js";
import type { Contract, RuntimeClient } from "../runtime.js";

// A stream that has said nothing for twice the longest heartbeat interval is dead: https://github.com/modelcontextprotocol/experimental-ext-triggers-events/blob/main/docs/design-sketch-proposal.md#lifecycle
const QUIET = 60_000;
type Sent = EventOccurrence & { cursor?: string | null; _meta?: unknown };
type Listed = { events?: EventType[]; nextCursor?: string };
type Polled = { events?: Sent[]; cursor?: string | null; truncated?: boolean; hasMore?: boolean; nextPollMs?: number };
// A server's refusal ends a subscription: a client error, or an answer that the event type is gone, that access was
// lost, or that the request is no longer valid. Anything else is tried again from the cursor.
const refused = (error: any): boolean => error?.status >= 400 && error.status < 500 || error?.data?.status >= 400 && error.data.status < 500 || [-32602, -32020, -32023, -32024, -32026].includes(error?.code);

// An event type's inputSchema marks with x-mcp-header the subscription arguments its requests carry in
// Mcp-Param-{Name} headers, under the transport's rules for a tool's arguments:
// https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/seps/3415-events-extension.md#custom-headers-from-subscription-arguments
// https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http#custom-headers-from-tool-parameters
type Mark = { path: string[]; header: string };

// A mark that breaks the transport's constraints throws.
function marks(schema: unknown): Mark[] {
  const found: Mark[] = [];
  const headers = new Set<string>();
  // A node has a path while every step to it is a properties key.
  const visit = (node: unknown, path?: string[]): void => {
    if (!node || typeof node !== "object") return;
    const keywords = node as Record<string, unknown>;
    if ("x-mcp-header" in keywords) {
      const header = keywords["x-mcp-header"];
      if (!path?.length) throw new Error("x-mcp-header marks a schema not reached through properties alone");
      if (typeof header !== "string" || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(header)) throw new Error(`the x-mcp-header of ${path.join(".")} is not an HTTP field name`);
      if (!["string", "integer", "boolean"].includes(keywords.type as string)) throw new Error(`${path.join(".")} has an x-mcp-header but is not a string, integer or boolean`);
      if (headers.has(header.toLowerCase())) throw new Error(`x-mcp-header ${header} marks two properties`);
      headers.add(header.toLowerCase());
      found.push({ path, header });
    }
    for (const [keyword, value] of Object.entries(keywords)) {
      if (keyword === "properties" && value && typeof value === "object") for (const [property, schema] of Object.entries(value)) visit(schema, path && [...path, property]);
      else visit(value);
    }
  };
  visit(schema, []);
  return found;
}

// Each marked argument that has a value, encoded as Mcp-Name is.
function mirror(schema: unknown, args: unknown): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const { path, header } of marks(schema)) {
    const value: unknown = path.reduce<any>((object, key) => object?.[key], args);
    if (["string", "number", "boolean"].includes(typeof value)) headers[`Mcp-Param-${header}`] = fieldValue(String(value));
  }
  return headers;
}

export function events(link: EndpointLink, contract: Contract | null, expect: Expect): RuntimeClient["ext"]["events"] {
  const { name } = link;
  // An event type whose marks break the transport's constraints is left out of the list.
  const mirrorable = (type: EventType) => {
    try {
      marks(type.inputSchema);
      return true;
    } catch (error) {
      console.warn(`${name} event ${type.name} is left out: ${(error as Error).message}.`);
      return false;
    }
  };
  const visitPages = (options: CallOptions | undefined, visit: (events: EventType[]) => void) => link.connected(options, async ({ client }) => {
    let cursor: string | undefined;
    do {
      const page = await client.request({ method: "events/list", params: { ...(cursor && { cursor }) } }, unchecked<Listed>(), patient(options));
      visit((page.events ?? []).filter(mirrorable));
      cursor = page.nextCursor;
    } while (cursor);
  });
  const list = async (options?: CallOptions) => {
    const events: EventType[] = [];
    await visitPages(options, page => { events.push(...page); });
    return events;
  };
  const discover = async (event: string, options?: CallOptions) => {
    let first: { type: EventType } | { error: unknown } | undefined;
    await visitPages(options, page => {
      for (const type of page) {
        if (first) break;
        try {
          if (type.name === event) first = { type };
        } catch (error) {
          first = { error };
        }
      }
    });
    if (first && "error" in first) throw first.error;
    return first?.type;
  };
  const subscribe = async (event: string, args: unknown = {}, { signal, onGap, maxAgeMs, ...options }: SubscribeOptions = {}): Promise<Subscription> => {
    const resolved = link.endpoint();
    // The event type is listed for the arguments it marks even when a delivery mode is given, which the server refuses
    // if it does not offer it.
    const listed = await discover(event, signal && { signal });
    const offered = options.delivery ? [options.delivery] : listed?.delivery;
    if (!offered) throw new Error(`${name} has no event ${event}.`);
    const delivery = (["push", "poll"] as const).find(mode => offered.includes(mode));
    // The sketch's NoCompatibleDeliveryMode: none of the modes the server offers is one this client uses.
    if (!delivery) throw Object.assign(new Error(`${name} does not deliver ${event} by poll or push.`), { name: "NoCompatibleDeliveryMode" });
    const cancelled = new AbortController();
    const ended = signal ? AbortSignal.any([signal, cancelled.signal]) : cancelled.signal;
    let cursor = options.cursor ?? null;
    const queue: EventOccurrence[] = [];
    const seen = new Set<string>();
    let wake = () => {};
    let done = false;
    let failure: unknown;
    const reach = (next: string | null | undefined, truncated?: boolean) => {
      cursor = next ?? null;
      if (truncated) onGap?.();
    };
    const check = expect(contract?.events?.find(type => type.name === event)?.outputSchema, `data of ${name} ${event}`);
    const deliver = ({ cursor: _, _meta, ...occurrence }: Sent) => {
      if (seen.has(occurrence.eventId)) return;
      seen.add(occurrence.eventId);
      if (seen.size > 1024) seen.delete(seen.values().next().value!);
      check(occurrence.data);
      queue.push(occurrence);
      wake();
    };
    const request = { name: event, arguments: args, ...(maxAgeMs !== undefined && { maxAgeMs }) };
    // A request refused as a HeaderMismatch is sent once more, with the headers of the event type as listed again.
    let headers = mirror(listed?.inputSchema, args);
    const mirrored = async <T>(send: (headers: Record<string, string>) => Promise<T>): Promise<T> => {
      try {
        return await send(headers);
      } catch (error: any) {
        if (error?.code !== -32020) throw error;
        headers = mirror((await discover(event, { signal: ended }))?.inputSchema, args);
        return send(headers);
      }
    };
    let confirmed = false;
    const established = Promise.withResolvers<void>();
    const confirm = () => { confirmed = true; established.resolve(); };
    const poll = async () => {
      while (!ended.aborted) {
        let wait = 1000;
        try {
          const result = await mirrored(headers => link.connected({ signal: ended }, ({ client }) => client.request({ method: "events/poll", params: { ...request, cursor } }, unchecked<Polled>(), patient({ signal: ended, headers }))));
          try { for (const occurrence of result.events ?? []) deliver(occurrence); } catch (error) { failure = error; return cancelled.abort(); }
          reach(result.cursor, result.truncated);
          confirm();
          // A server that asks for a tight loop is not obeyed.
          wait = result.hasMore ? 0 : Math.max(1000, result.nextPollMs ?? 0);
        } catch (error) {
          if (ended.aborted) return;
          if (!confirmed || refused(error)) throw error;
        }
        await sleep(wait, ended);
      }
    };
    const stream = async () => {
      while (!ended.aborted) {
        let wait = 1000;
        const quiet = new AbortController();
        // Each stream has its own connection, so every event notification on it is this subscription's.
        const connection = link.connect(resolved, message => {
          if (!Array.isArray(message) && "method" in message && message.method === "events/stream") quiet.abort();
        });
        let timer: ReturnType<typeof setTimeout> | undefined;
        const heard = () => {
          clearTimeout(timer);
          timer = setTimeout(() => quiet.abort(), QUIET);
        };
        try {
          await untilAborted(connection.ready, ended);
          const on = <P>(method: string, handle: (params: P) => void) => connection.client.setNotificationHandler(`notifications/events/${method}`, { params: unchecked<P>() }, params => { heard(); handle(params); });
          on<Pick<Polled, "cursor" | "truncated">>("active", ({ cursor: next, truncated }) => { reach(next, truncated); confirm(); });
          on<Sent>("event", occurrence => {
            wait = 0;
            try { deliver(occurrence); } catch (error) { failure = error; return cancelled.abort(); }
            reach(occurrence.cursor);
          });
          on<Pick<Polled, "cursor">>("heartbeat", ({ cursor: next }) => reach(next));
          // The server recovers from an error by itself, and the stream stays open.
          on("error", () => {});
          on<{ error: { code: number; message: string; data?: unknown } }>("terminated", ({ error }) => { failure = new ProtocolError(error.code, error.message, error.data); cancelled.abort(); });
          heard();
          await mirrored(headers => connection.client.request({ method: "events/stream", params: { ...request, cursor } }, unchecked<unknown>(), { signal: AbortSignal.any([ended, quiet.signal]), timeout: 2 ** 31 - 1, headers }));
        } catch (error) {
          if (!ended.aborted && (!confirmed || refused(error))) throw quiet.signal.aborted && !refused(error) ? new Error(`Lost the connection to ${name} for ${event}.`) : error;
        } finally {
          clearTimeout(timer);
          await connection.close();
        }
        await sleep(wait, ended);
      }
    };
    void (delivery === "push" ? stream() : poll())
      .catch(error => { failure ??= error; })
      .finally(() => { done = true; wake(); established.reject(failure ?? ended.reason); });
    await established.promise;
    return {
      delivery,
      get cursor() { return cursor; },
      cancel: () => cancelled.abort(),
      [Symbol.asyncIterator]: () => ({
        next: async (): Promise<IteratorResult<EventOccurrence>> => {
          while (!queue.length && !done) await new Promise<void>(resolve => { wake = resolve; });
          const value = queue.shift();
          if (value) return { value, done: false };
          if (failure) throw failure;
          return { value: undefined, done: true };
        },
        return: async (): Promise<IteratorResult<EventOccurrence>> => { cancelled.abort(); return { value: undefined, done: true }; },
      }),
    };
  };
  return Object.freeze({ list, subscribe: subscribe as RuntimeClient["ext"]["events"]["subscribe"] });
}
