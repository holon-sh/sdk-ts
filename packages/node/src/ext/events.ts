// The server side of MCP Events, as the Triggers & Events Working Group's design sketch defines it:
// https://github.com/modelcontextprotocol/experimental-ext-triggers-events/blob/main/docs/design-sketch-proposal.md
import { ProtocolError, ProtocolErrorCode, SUBSCRIPTION_ID_META_KEY } from "@modelcontextprotocol/server";
import type { JSONRPCErrorResponse, McpServer, Server, ServerCapabilities, ServerContext, StandardSchemaV1, StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { getContext } from "../context.js";
import { holder } from "../holder.js";
import type { EventOccurrence as Occurrence } from "../protocol.js";

/** How a subscription receives its events. */
export type DeliveryModeName = "poll" | "push";
type Cleanup = () => void | Promise<void>;
/** A JSON-RPC error, as a subscription that is terminated or fails is told it. */
export type EventError = JSONRPCErrorResponse["error"];
/** A subscription as it begins: who asked, for what, and by which delivery mode. */
export interface Subscription<A> {
  /**
   * The sketch's subscription_id: names the subscription to `emit` and `terminate`. For a caller with an identity it
   * is the same for the same caller, event type and arguments, so it survives a reconnect and a poll lease that lapses. The caller is the user, the
   * client acting for them, the agent acting for the user and the token's scopes, as Holon admitted them; two streams
   * with the same id both receive what is emitted to it. A caller without a subject has no identity: each of its
   * streams has an id of its own, which ends with the stream, and its polls share one lease per arguments with every
   * such caller, to which nothing is emitted alone.
   */
  readonly subscriptionId: string;
  readonly name: string;
  readonly delivery: DeliveryModeName;
  readonly arguments: A;
  /** The server's context of the request it began in, which it outlives: keep what is read from it, not the context. */
  readonly context: ServerContext;
}
/** An occurrence as subscriptions receive it: the sketch's EventOccurrence. `cursor` is the position after it. */
export type EventOccurrence<D = unknown> = Occurrence<D> & { cursor?: string };
/** An event type: the arguments a subscription gives, and the data each occurrence carries. */
export interface EventDefinition<A, D> {
  description?: string;
  /** The arguments of a subscription. A request whose arguments do not match is refused. */
  inputSchema: StandardSchemaWithJSON<unknown, A>;
  /** The data of each occurrence, as subscriptions receive it. */
  payloadSchema: StandardSchemaWithJSON;
  /** Listed with the event type, as `_meta` is on a tool. */
  _meta?: Record<string, unknown>;
  /**
   * Whether a subscription with these arguments receives an emitted event. Without it, every subscription does. When
   * it or `transform` throws, or `transform` returns what cannot be sent as JSON, that event is skipped for that
   * subscription: its cursor moves past it, a stream is told once with `notifications/events/error`, and the failure
   * is logged.
   */
  match?: (data: D, args: A, context?: ServerContext) => boolean;
  /** The data a subscription with these arguments receives of an emitted event. Without it, the data as emitted. */
  transform?: (data: D, args: A, context: ServerContext) => unknown;
  /** The delivery modes this event type offers: poll and push unless given. */
  delivery?: [DeliveryModeName, ...DeliveryModeName[]];
  /**
   * Whether the caller may subscribe with these arguments. A subscription is refused with Forbidden when it may not,
   * and one already open is ended when it no longer may: each poll asks, and a stream asks at each heartbeat. A
   * refused poll ends its lease at once.
   */
  authorize?: (args: A, context: ServerContext) => boolean | Promise<boolean>;
  /**
   * The sketch's on_subscribe: called when a subscription begins, to set up what its events come from. It may return
   * a cleanup, called when the subscription ends: its last push stream closes, its poll lease lapses because polls
   * stopped, or the app terminates it. A subscription held by two streams at once is set up once. A server that
   * restarts calls it again on the next poll or stream, with the same id. A subscription refused by the limits never
   * reaches it. When the request it runs in ends before it settles, what it returns is cleaned up as it settles, and
   * the next request to wait for the subscription sets it up again.
   */
  onSubscribe?: (subscription: Subscription<A>) => void | Cleanup | Promise<void | Cleanup>;
}
/** Emits occurrences of one event type to the subscriptions they match, and ends its subscriptions. */
export interface Emitter<D, A = unknown> {
  /**
   * `eventId` lets a client drop an occurrence it has seen. Give the source's own id when it has one. With
   * `subscriptionId`, the sketch's targeted emit, the occurrence goes to that subscription alone, whatever its
   * arguments. It is kept until each of the subscription's open streams has sent it, and otherwise like any other, so
   * a subscription that reconnects or polls again from its cursor still has it, or is told of a gap.
   *
   * Emitting is synchronous. Occurrences emitted one after another in the same synchronous run reach each
   * subscription in that order, with no other occurrence of this type between them, whether polled or pushed. So a
   * group of changes that nothing may come between is either emitted in one run or sent as one occurrence holding a
   * list. A subscription skips part of a group only when it is told of a gap: the group outgrew the events kept, or
   * the subscription fell behind them.
   *
   * The data is serialised when it is emitted, so data that cannot be sent as JSON throws here, before anything is
   * kept or sent.
   */
  emit(data: D, options?: { eventId?: string; timestamp?: string; subscriptionId?: string }): void;
  /**
   * The position after the last occurrence emitted. Return it with the state a tool reads, in the same synchronous
   * run, and a client that subscribes from it hears every change after that state and none before.
   */
  cursor(): string;
  /**
   * Terminates one subscription, or all of this type's: a stream is sent what was emitted to it before, then
   * `notifications/events/terminated` with `error`, and closed. The next poll is answered with the error. Forbidden
   * unless given, which ends delivery at once, since access is lost.
   */
  terminate(subscriptionId?: string, error?: EventError): void;
  /**
   * Stops offering this event type: its subscriptions end with NotFound.
   */
  remove(): void;
  /**
   * Keeps a value for each subscriber, such as its status, for as long as it subscribes. A subscriber is named by its
   * subscription's arguments, so give each one its own, such as an id its client makes: subscriptions with the same
   * arguments, such as one client's overlapping streams, are one subscriber. `told` makes the data emitted when a
   * value is set, and, given none, when it leaves.
   */
  presence<V>(told: (args: A, value: V | undefined) => D): Presence<A, V>;
}
/** Each subscriber's value, kept while it subscribes. */
export interface Presence<A, V> {
  /**
   * Sets the value of the subscriber these arguments name, and emits it. It stays while a subscription with these
   * arguments is open, by either delivery mode, and leaves `linger` milliseconds after the last one ends or after it is
   * last set, whichever is later. So a subscriber that reconnects within the linger keeps it, and a caller that cannot
   * subscribe keeps it by setting it again.
   */
  set(args: A, value: V, linger: number): void;
  /** The values a subscription with these arguments is shown: those whose data `match` lets it receive, asked with no context. */
  seen(args: A): V[];
}
/** The event types of a process, served by each MCP server it creates. */
export interface Events {
  /** Declares an event type. Emit its occurrences with the returned emitter. */
  event<A, D>(name: string, definition: EventDefinition<A, D>): Emitter<D, A>;
  /** Serves events/list, events/poll and events/stream on an McpServer or a Server, and declares the extension. */
  serve(server: McpServer | Server): void;
}

/** The identifier a server declares the Events extension under, in capabilities.extensions. */
export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";

/** An emitted event, kept at its sequence for polls and reconnecting streams. */
interface Kept {
  readonly sequence: number;
  readonly at: number;
  readonly target: string | undefined;
  readonly occurrence: EventOccurrence;
  next: Kept | undefined;
}
/** A subscription held by a push stream or a poll lease. */
interface Held {
  readonly id: string;
  readonly arguments: unknown;
  /** Nothing is emitted to it alone: a poll lease shared by callers without an identity. */
  untargetable?: boolean;
  /** A push stream's position: what is emitted to its subscription after this sequence is kept until it is sent. */
  sent?: number;
  /** Called when the app ends the subscription. */
  readonly end: (error: EventError) => void;
  /** Says the hold is over. */
  close(): void;
}
/** Who an emitted event is shaped for. */
type Reader = Pick<Held, "id" | "arguments" | "untargetable">;
/** The subscription a request asks for, checked. */
interface Requested { id: string; lease: string; arguments: unknown; context: ServerContext }
interface Type<A = any, D = any> extends Readonly<EventDefinition<A, D>> {
  readonly name: string;
  readonly order: number;
  readonly delivery: NonNullable<EventDefinition<A, D>["delivery"]>;
  sequence: number;
  dropped: number;
  readonly kept: Map<number, Kept>;
  latest: Kept | undefined;
  /** Woken by each emitted event: one for each push stream. */
  readonly sinks: Set<() => void>;
  /** The subscriptions held by streams and poll leases, by id. */
  readonly subscriptions: Map<string, { held: Set<Held>; ready: Promise<Cleanup | void> }>;
  /** How many streams and poll leases are open, by the subscriber their arguments name. */
  readonly holds: Map<string, number>;
  /** Told when a subscriber's holds change: one for each presence. */
  readonly present: Set<(subscriber: string) => void>;
}
interface Lease { type: Type; opening: Promise<Held>; ended?: EventError; release?: () => void; timer?: ReturnType<typeof setTimeout> }

// The sketch's general-purpose codes, provisional until the specification allocates them.
const NOT_FOUND = -32023;
const FORBIDDEN = -32024;
const RESOURCE_EXHAUSTED = -32025;
const UNSUPPORTED = -32026;
const params: StandardSchemaV1<unknown, Record<string, unknown>> = { "~standard": { version: 1, vendor: "holon-sh", validate: value => ({ value: (value ?? {}) as Record<string, unknown> }) } };

const refusal = ({ code, message, data }: EventError) => new ProtocolError(code, message, data);
const removed: EventError = { code: NOT_FOUND, message: "NotFound", data: { kind: "event" } };
const forbidden: EventError = { code: FORBIDDEN, message: "Forbidden" };
const abandoned = new ProtocolError(ProtocolErrorCode.InternalError, "The request that began the subscription ended before it was set up");
const described = (error: any): EventError => ({
  code: Number.isInteger(error?.code) ? error.code : ProtocolErrorCode.InternalError,
  message: error?.message || "InternalError",
  ...(error?.data !== undefined && { data: error.data }),
});
// Arguments are the same subscription whatever order their keys came in.
const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical((value as Record<string, unknown>)[key])]))
  : value;
const caller = (context: ServerContext): string | null => {
  const { principal } = getContext(context.http);
  return principal && JSON.stringify(canonical([principal.issuer, principal.subject, principal.clientId, principal.actor ?? null, [...principal.scopes].sort()]));
};
const hex = (bytes: Uint8Array) => [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
// A subscription's id is the same for the same caller, event type and arguments, so it survives reconnects and poll
// leases. It is made with the global crypto, which needs no node:crypto at load.
const identify = async (who: string | null, name: string, args: unknown) => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([who, name, canonical(args)])));
  return `sub_${hex(new Uint8Array(digest, 0, 16))}`;
};
const unique = () => `sub_${hex(crypto.getRandomValues(new Uint8Array(16)))}`;
const named = (args: unknown) => JSON.stringify(canonical(args));
const count = (counts: Map<string, number>, key: string, by: number) => {
  const total = (counts.get(key) ?? 0) + by;
  if (total) counts.set(key, total);
  else counts.delete(key);
};
const integer = (value: unknown, minimum: number): value is number | undefined => value === undefined || Number.isInteger(value) && (value as number) >= minimum;

const OFFERED: [DeliveryModeName, ...DeliveryModeName[]] = ["poll", "push"];
// What each type keeps of what it emits, for polls and reconnecting streams: the sketch's emit buffer.
const KEPT_EVENTS = 10_000;
const KEPT_AGE = 10 * 60_000;
// How long a poll is told to wait before the next.
const INTERVAL = 1000;
// How often a stream hears from the server when nothing happens, as the sketch recommends.
const HEARTBEAT = 30_000;
// How long a poll subscription lasts after its last poll: the sketch's poll subscription TTL.
const POLL_SUBSCRIPTION_TTL = 60_000;
const MAX_SUBSCRIPTIONS = 10_000;
const MAX_SUBSCRIPTIONS_PER_CALLER = 1000;
const PAGE_SIZE = 100;
/**
 * What a stream sends before it ends and its client resumes from its cursor. The draft leaves flow control to the
 * transport, but the MCP SDK's HTTP transport queues whatever a stream sends without waiting for its reader:
 * https://github.com/modelcontextprotocol/experimental-ext-triggers-events/blob/main/docs/design-sketch-proposal.md#note-on-flow-control
 */
const STREAM_BUDGET = 2 ** 20;

/**
 * Event types a process emits and the MCP servers it creates serve, in the poll and push delivery modes of MCP Events,
 * the draft extension of the Triggers & Events Working Group. Each type keeps the last ten thousand events it emits,
 * for ten minutes, for polls and for streams that reconnect: those cursors last as long as the process, and after a
 * restart a client is told that events were skipped. A poll is told to come back every second, and a stream hears
 * from the server every thirty seconds.
 */
export function createEvents(): Events {
  // Cursors are positions in this process's memory. One from another process names nothing here. The name is made
  // without node:crypto, which is not there when a server is evaluated for its contract.
  const epoch = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  const types = new Map<string, Type>();
  let declared = 0;
  let subscribed = 0;
  const callers = new Map<string, number>();

  const position = (sequence: number) => `${epoch}.${sequence}`;

  // What a subscription is owed after a cursor, up to `until`: the events for it, in order, where delivery starts,
  // and where it now stands. A null cursor starts where the subscription was opened, and so does one from another
  // process, which says that events were skipped. One past the events still kept starts from the oldest kept, and
  // says so too.
  const since = (type: Type, subscription: Reader, context: ServerContext, cursor: string | null | undefined, { maxAgeMs, maxEvents: limit = Infinity, opened = type.sequence, until = type.sequence }: { maxAgeMs?: number; maxEvents?: number; opened?: number; until?: number } = {}) => {
    const [process, text] = cursor?.split(".") ?? [];
    const resumed = cursor != null && process === epoch && Number.isInteger(Number(text)) && Number(text) <= type.sequence;
    const sequence = resumed ? Number(text) : opened;
    const floor = maxAgeMs === undefined || !resumed ? undefined : Date.now() - maxAgeMs;
    let truncated = cursor != null && !resumed || sequence < type.dropped;
    const events: EventOccurrence[] = [];
    const failures: EventError[] = [];
    let start: number | undefined;
    let reached = until;
    let hasMore = false;
    const first = type.kept.get(Math.max(sequence, type.dropped) + 1);
    // Keep following this range even if match or transform emits and evicts entries from the index.
    for (let kept = first; kept && kept.sequence <= until; kept = kept.next) {
      if (floor !== undefined && kept.at < floor) {
        truncated = true;
        if (hasMore) break;
        continue;
      }
      start ??= kept.sequence - 1;
      if (events.length === limit) {
        hasMore = true;
        // A gap anywhere in the range counts, including after the limit. Wall time can move backwards.
        if (floor === undefined || truncated) break;
        continue;
      }
      reached = kept.sequence;
      const event = shape(type, kept, subscription, context, error => failures.push(error));
      if (event) events.push(event);
    }
    return { events, failures, start: position(start ?? until), cursor: position(hasMore ? reached : until), truncated, hasMore };
  };

  // The occurrence a subscription receives, or nothing when it is not for it. An event emitted to one subscription
  // is for that one alone, and its arguments are not asked.
  // An event that cannot be shaped for a subscription, because `match` or `transform` throws or what `transform`
  // returns cannot be sent as JSON, is skipped for that subscription alone, so its cursor moves past it. It is
  // logged, and `failed` hears of it so a stream can say so once.
  const shape = (type: Type, { sequence, target, occurrence }: Kept, { id, untargetable, arguments: args }: Reader, context: ServerContext, failed: (error: EventError) => void): EventOccurrence | undefined => {
    let data: unknown;
    try {
      if (target !== undefined ? untargetable || target !== id : type.match && !type.match(occurrence.data, args, context)) return undefined;
      data = type.transform ? type.transform(occurrence.data, args, context) : occurrence.data;
      if (type.transform) JSON.stringify(data);
    } catch (error: any) {
      const { eventId } = occurrence;
      console.error(`holon-sh/ext/events: event ${eventId} of ${type.name} was skipped for a subscription:`, error);
      failed({ code: ProtocolErrorCode.InternalError, message: `Event ${eventId} could not be delivered and was skipped`, data: { eventId, reason: String(error?.message ?? error) } });
      return undefined;
    }
    return { ...occurrence, data, cursor: position(sequence) };
  };

  const unsent = (type: Type, { target, sequence }: Kept) => {
    if (target === undefined) return false;
    const holds = type.subscriptions.get(target)?.held;
    if (!holds) return false;
    for (const held of holds) {
      if (held.sent !== undefined && held.sent < sequence) return true;
    }
    return false;
  };

  // The event type and arguments a request names, checked as the sketch's errors require, in its order: the type,
  // the delivery mode, the request's own fields, the arguments, and then whether the caller may subscribe. A caller
  // refused loses what it holds of that subscription at once.
  const subscription = async ({ name, arguments: args = {}, cursor, maxAgeMs, maxEvents }: Record<string, unknown>, context: ServerContext, delivery: DeliveryModeName) => {
    const type = types.get(name as string);
    if (!type) throw refusal(removed);
    if (!type.delivery.includes(delivery)) throw refusal({ code: UNSUPPORTED, message: "Unsupported", data: { feature: "deliveryMode", value: delivery } });
    if (cursor != null && typeof cursor !== "string") throw new ProtocolError(ProtocolErrorCode.InvalidParams, "cursor must be a string or null");
    if (!integer(maxAgeMs, 0)) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "maxAgeMs must be a non-negative integer");
    if (!integer(maxEvents, 1)) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "maxEvents must be a positive integer");
    const checked = await type.inputSchema["~standard"].validate(args);
    if (checked.issues) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Invalid arguments for ${name}: ${checked.issues.map(issue => issue.message).join("; ")}`);
    const who = caller(context);
    const lease = await identify(who, type.name, args);
    if (type.authorize && !(await type.authorize(checked.value, context))) {
      endSubscription(type, lease, forbidden);
      // This refusal is the answer the poll lease would have given, so the next poll begins afresh.
      leases.delete(lease);
      throw refusal(forbidden);
    }
    const subscription: Requested = { id: who === null ? unique() : lease, lease, arguments: checked.value, context };
    return { type, subscription, cursor: cursor ?? null, maxAgeMs, maxEvents };
  };

  const endSubscription = (type: Type, id: string, error: EventError) => {
    for (const held of [...type.subscriptions.get(id)?.held ?? []]) held.end(error);
  };

  const setUp = (type: Type, subscription: Subscription<unknown>) => Promise.resolve().then(() => type.onSubscribe?.(subscription)).then(cleanup => {
    if (!subscription.context.mcpReq.signal.aborted) return cleanup;
    Promise.resolve().then(() => cleanup?.()).catch(() => {});
    throw abandoned;
  });

  // Begins holding a subscription, by a stream or a poll lease: counted against the limits first, so a refused one
  // provisions nothing. The type's onSubscribe is called when the first hold of an id begins, and the cleanup it
  // returns when the last ends, so two streams of one subscription set it up once. `end` is how the holder is told the
  // app terminated it; `close` is how the holder says its hold is over.
  const open = async (type: Type, { id, delivery, arguments: args, context }: { id: string; delivery: DeliveryModeName; arguments: unknown; context: ServerContext }, end: (error: EventError) => void): Promise<Held> => {
    if (types.get(type.name) !== type) throw refusal(removed);
    const who = caller(context);
    if (subscribed >= MAX_SUBSCRIPTIONS) throw refusal({ code: RESOURCE_EXHAUSTED, message: "ResourceExhausted", data: { limit: "subscriptions", max: MAX_SUBSCRIPTIONS } });
    if (who !== null && (callers.get(who) ?? 0) >= MAX_SUBSCRIPTIONS_PER_CALLER) throw refusal({ code: RESOURCE_EXHAUSTED, message: "ResourceExhausted", data: { limit: "subscriptionsPerCaller", max: MAX_SUBSCRIPTIONS_PER_CALLER } });
    subscribed++;
    if (who !== null) count(callers, who, 1);
    const subscriber = named(args);
    const hold = (by: number) => {
      count(type.holds, subscriber, by);
      for (const keep of type.present) keep(subscriber);
    };
    hold(1);
    const subscription = { subscriptionId: id, name: type.name, delivery, arguments: args, context };
    let entry = type.subscriptions.get(id);
    if (!entry) {
      entry = { held: new Set(), ready: setUp(type, subscription) };
      entry.ready.catch(() => {});
      type.subscriptions.set(id, entry);
    }
    const current = entry;
    let closed = false;
    // A stream holds from the start until its first batch is sent: what onSubscribe emits, and what it resumes from.
    const held: Held = { id, arguments: args, end, ...(delivery === "push" && { sent: 0 }), close() {
      if (closed) return;
      closed = true;
      subscribed--;
      if (who !== null) count(callers, who, -1);
      hold(-1);
      current.held.delete(held);
      if (current.held.size) return;
      if (type.subscriptions.get(id) === current) type.subscriptions.delete(id);
      // Only a subscription that was set up is cleaned up. A cleanup that fails has nobody to tell, and must not take
      // the process down.
      current.ready.then(cleanup => cleanup?.()).catch(() => {});
    } };
    current.held.add(held);
    for (;;) {
      const waited = current.ready;
      try {
        await waited;
        break;
      } catch (error) {
        if (error !== abandoned || context.mcpReq.signal.aborted) {
          held.close();
          throw error;
        }
        if (current.ready === waited) current.ready = setUp(type, subscription);
      }
    }
    // The type was removed while the subscription was being set up.
    if (types.get(type.name) !== type) {
      held.close();
      throw refusal(removed);
    }
    return held;
  };

  // Poll subscriptions are leased: the first poll of a subscription begins one, each poll renews it, and it ends
  // when polls stop for a minute, many of the intervals the poll was told to wait.
  const leases = new Map<string, Lease>();
  const lease = async (type: Type, { lease: key, ...subscribed }: Requested): Promise<Held> => {
    // A lease shared by callers without an identity is nobody's in particular, so nothing is emitted to it alone.
    const shared = key !== subscribed.id;
    let lent = leases.get(key);
    if (lent && (lent.ended || lent.type !== type)) {
      leases.delete(key);
      clearTimeout(lent.timer);
      lent.release?.();
      // The poll after one the app ended is answered with why, and the one after it begins afresh.
      if (lent.ended && lent.type === type) throw refusal(lent.ended);
      lent = undefined;
    }
    if (!lent) {
      const fresh: Lease = { type, opening: open(type, { ...subscribed, id: key, delivery: "poll" }, error => {
        fresh.ended = error;
        fresh.release?.();
      }) };
      lent = fresh;
      leases.set(key, fresh);
      fresh.opening.then(held => {
        if (shared) held.untargetable = true;
        fresh.release = () => held.close();
        if (fresh.ended) held.close();
      }, () => { if (leases.get(key) === fresh) leases.delete(key); });
    }
    const current = lent;
    let held: Held;
    try {
      held = await current.opening;
    } catch (error) {
      if (error === abandoned && !subscribed.context.mcpReq.signal.aborted) return lease(type, { lease: key, ...subscribed });
      throw error;
    }
    // Ended while it was being set up.
    if (current.ended) {
      leases.delete(key);
      throw refusal(current.ended);
    }
    clearTimeout(current.timer);
    current.timer = setTimeout(() => {
      if (leases.get(key) === current) leases.delete(key);
      held.close();
    }, POLL_SUBSCRIPTION_TTL);
    current.timer.unref?.();
    return held;
  };

  return {
    /**
     * Declares an event type and returns the function that emits it. `match` decides which subscriptions receive an
     * event from their arguments, and `transform` shapes its data for each.
     */
    event<A, D>(name: string, definition: EventDefinition<A, D>): Emitter<D, A> {
      if (types.has(name)) throw new Error(`Event ${name} is already declared.`);
      const type: Type<A, D> = {
        ...definition, name, order: ++declared, delivery: definition.delivery ?? OFFERED,
        sequence: 0, dropped: 0, kept: new Map(), latest: undefined, sinks: new Set(), subscriptions: new Map(), holds: new Map(), present: new Set(),
      };
      types.set(name, type);
      const emitter: Emitter<D, A> = {
        emit(data, { eventId = crypto.randomUUID(), timestamp = new Date().toISOString(), subscriptionId: target } = {}) {
          const occurrence = { eventId, name, timestamp, data };
          // Data that cannot be sent as JSON is refused here, before anything is kept or sent.
          JSON.stringify(occurrence);
          const kept: Kept = { sequence: ++type.sequence, at: Date.now(), target, occurrence, next: undefined };
          if (type.latest) type.latest.next = kept;
          type.latest = kept;
          type.kept.set(kept.sequence, kept);
          let oldest = type.kept.get(type.dropped + 1);
          while (oldest && (type.kept.size > KEPT_EVENTS || oldest.at < kept.at - KEPT_AGE) && !unsent(type, oldest)) {
            type.kept.delete(oldest.sequence);
            type.dropped = oldest.sequence;
            oldest = oldest.next;
          }
          for (const sink of type.sinks) sink();
        },
        cursor() {
          return position(type.sequence);
        },
        terminate(id, error = forbidden) {
          if (id !== undefined) return endSubscription(type, id, error);
          for (const each of [...type.subscriptions.keys()]) endSubscription(type, each, error);
        },
        remove() {
          if (types.get(name) !== type) return;
          types.delete(name);
          for (const each of [...type.subscriptions.keys()]) endSubscription(type, each, removed);
        },
        presence<V>(told: (args: A, value: V | undefined) => D): Presence<A, V> {
          const values = new Map<string, { args: A; value: V; linger: number; leaving?: ReturnType<typeof setTimeout> }>();
          // A value has no timer while its subscriber holds a subscription, and leaves its linger after it stops.
          const keep = (subscriber: string) => {
            const shown = values.get(subscriber);
            if (!shown) return;
            clearTimeout(shown.leaving);
            if (type.holds.has(subscriber)) return;
            shown.leaving = setTimeout(() => {
              values.delete(subscriber);
              emitter.emit(told(shown.args, undefined));
            }, shown.linger);
            shown.leaving.unref?.();
          };
          type.present.add(keep);
          return {
            set(args, value, linger) {
              const subscriber = named(args);
              values.set(subscriber, { args, value, linger, leaving: values.get(subscriber)?.leaving });
              keep(subscriber);
              emitter.emit(told(args, value));
            },
            seen(args) {
              return [...values.values()]
                .filter(shown => !type.match || type.match(told(shown.args, shown.value), args, undefined))
                .map(({ value }) => value);
            },
          };
        },
      };
      return emitter;
    },

    /** Serves the declared event types on an MCP server: events/list, events/poll and events/stream. */
    serve(mcp) {
      const server = "server" in mcp ? mcp.server : mcp;
      // The sketch declares capabilities.events. The MCP SDK's client drops top-level capabilities it does not know,
      // so the extension is declared under capabilities.extensions too, where SDK clients read it.
      // Clients are never told the event types changed: over Holon's stateless HTTP, the notification reaches none.
      server.registerCapabilities({ events: { listChanged: false }, extensions: { [EVENTS_EXTENSION]: { listChanged: false } } } as ServerCapabilities);
      const json = (schema: StandardSchemaWithJSON) => schema["~standard"].jsonSchema.input({ target: "draft-2020-12" });
      server.setRequestHandler("events/list", { params }, request => {
        const all = [...types.values()];
        let start = 0;
        if (request.cursor != null) {
          const after = Number(request.cursor);
          if (typeof request.cursor !== "string" || !Number.isInteger(after)) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid cursor for events/list");
          start = all.findIndex(type => type.order > after);
          if (start < 0) start = all.length;
        }
        const page = all.slice(start, start + PAGE_SIZE);
        return {
          events: page.map(type => ({
            name: type.name,
            ...(type.description && { description: type.description }),
            delivery: type.delivery,
            inputSchema: json(type.inputSchema),
            payloadSchema: json(type.payloadSchema),
            ...(type._meta && { _meta: type._meta }),
          })),
          ...(start + PAGE_SIZE < all.length && { nextCursor: String(page.at(-1)!.order) }),
        };
      });

      server.setRequestHandler("events/poll", { params }, async (request, ctx) => {
        const { type, subscription: subscribed, cursor, maxAgeMs, maxEvents } = await subscription(request, ctx, "poll");
        // Taken before the lease, which waits for onSubscribe. The sketch's poll from null returns no events and a
        // fresh cursor: this one is where the subscription opened, so the next poll has what onSubscribe emitted.
        const opened = type.sequence;
        const held = await lease(type, subscribed);
        // Each poll is answered for its own caller, with the lease's id.
        const { events, start, failures, ...rest } = since(type, { ...subscribed, id: held.id, untargetable: held.untargetable }, ctx, cursor, { maxAgeMs, maxEvents, opened, ...(cursor === null && { until: opened }) });
        // A poll carries its cursor once, for the whole response.
        return { events: events.map(({ cursor, ...event }) => event), ...rest, nextPollMs: INTERVAL };
      });

      server.setRequestHandler("events/stream", { params }, async (request, ctx) => {
        let done = false;
        let wake = () => {};
        const finish = () => {
          done = true;
          wake();
        };
        const serving = holder.getStore();
        if (serving) serving.end = finish;
        const { type, subscription: subscribed, cursor: from, maxAgeMs } = await subscription(request, ctx, "push");
        const { signal } = ctx.mcpReq;
        const meta = { [SUBSCRIPTION_ID_META_KEY]: ctx.mcpReq.id };
        let ending: EventError | undefined;
        // Set when the app terminates the stream: the last event emitted before, which the stream still sends.
        let until: number | undefined;
        // What is emitted from here on is the stream's, so it has what onSubscribe emits to it.
        const opened = type.sequence;
        const held = await open(type, { ...subscribed, delivery: "push" }, error => {
          // Lost access ends delivery at once, even while what came before is still being sent. Otherwise only the
          // first end counts, and the stream first sends what was emitted before it.
          const lost = error.code === FORBIDDEN;
          if (ending && !lost) return;
          ending = error;
          if (lost) return finish();
          until = type.sequence;
          wake();
        });
        // A client that left while the subscription was being set up is not waited for.
        if (signal.aborted) {
          held.close();
          return { _meta: {} };
        }
        // Ended while it was being set up: no stream is opened, and the request is refused.
        if (ending) {
          held.close();
          throw refusal(ending);
        }
        signal.addEventListener("abort", finish, { once: true });
        // A stream that cannot be written to is over.
        let sent = 0;
        const notify = async (method: string, body: object) => {
          if (signal.aborted) return;
          const params = { ...body, _meta: meta };
          try {
            await ctx.mcpReq.notify({ method: `notifications/events/${method}`, params });
          } catch {
            finish();
          }
          if ((sent += JSON.stringify(params).length) > STREAM_BUDGET) finish();
        };
        // The stream follows its cursor, and emitted events wake it. What it is owed waits in the buffer, not here, so
        // a slow client is not owed more memory than one batch; when what it is owed is no longer kept, it is told of
        // the gap.
        let cursor = from;
        // Nothing emitted after the app terminated the stream is for it.
        const behind = () => held.sent! < (until ?? type.sequence);
        const sink = () => wake();
        type.sinks.add(sink);
        let beat: ReturnType<typeof setInterval> | undefined;
        let beating = false;
        const heartbeats = () => setInterval(async () => {
          if (beating) return;
          beating = true;
          try {
            // Access is checked again while the subscription lasts, and one that is lost ends it.
            if (type.authorize && !(await type.authorize(subscribed.arguments, ctx))) return endSubscription(type, held.id, forbidden);
            await notify("heartbeat", { cursor });
          } catch (error) {
            await notify("error", { error: described(error) });
          } finally {
            beating = false;
          }
        }, HEARTBEAT);
        let first = true;
        try {
          do {
            if (first || behind()) {
              const reading = until ?? type.sequence;
              const result = since(type, held, ctx, cursor, { ...(first && { maxAgeMs }), opened, until: reading });
              // The stream is confirmed before anything else is said on it.
              if (first || result.truncated) await notify("active", { cursor: result.start, truncated: result.truncated });
              if (first) beat = heartbeats();
              first = false;
              for (const error of result.failures) await notify("error", { error });
              for (const event of result.events) {
                if (done) break;
                await notify("event", event);
                cursor = event.cursor ?? null;
              }
              if (done) break;
              cursor = result.cursor;
              held.sent = reading;
            }
            // Terminated by the app, the stream ends once it has sent what was emitted before.
            if (done || until !== undefined && !behind()) break;
            if (!behind()) await new Promise<void>(resolve => wake = resolve);
          } while (!done);
          if (ending) {
            if (first) throw refusal(ending);
            await notify("terminated", { error: ending });
          }
        } finally {
          clearInterval(beat);
          type.sinks.delete(sink);
          held.close();
        }
        // The final frame, sent when the server ends the stream; when the client did, nobody is listening.
        return { _meta: {} };
      });
    },
  };
}
