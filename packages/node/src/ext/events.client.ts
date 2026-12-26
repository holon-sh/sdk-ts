import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { fetchEndpoint } from "#platform";
import { scopedSignal, throwIfScopeEnded, untilAborted, type EndpointLink, type Expect } from "../link.js";
import { ToolError, type CallOptions, type EventOccurrence, type EventType, type Protocol, type SubscribeOptions, type Subscription, type Untyped } from "../protocol.js";
import type { Contract } from "../runtime.js";

export function events(link: EndpointLink, contract: Contract | null, expect: Expect): Protocol<Untyped>["events"] {
  const { name } = link;

  const list = async (options?: CallOptions): Promise<EventType[]> => {
    options?.signal?.throwIfAborted();
    const timeout = options?.timeout !== undefined ? AbortSignal.timeout(Math.max(0, options.timeout)) : undefined;
    const signal = scopedSignal(options?.signal, timeout);
    const ext = new EventsClientExtension();
    const connection = link.connect(link.endpoint(true), { extensions: [ext] });
    try {
      await untilAborted(connection.ready, signal);
      const { events } = await untilAborted(ext.list(), signal);
      return events as EventType[];
    } finally {
      await connection.close();
    }
  };

  const subscribe = async (
    event: string,
    args: Record<string, unknown> = {},
    { signal, onGap, maxAgeMs, cursor, delivery }: SubscribeOptions = {},
  ): Promise<Subscription> => {
    signal?.throwIfAborted();
    const resolved = link.endpoint(true);
    const { scopeSignal, callSignal } = resolved;
    throwIfScopeEnded(scopeSignal, signal);
    // The extension connects again after any error of `fetch`, and a request that this app refuses to send stays refused.
    const refused = new AbortController();
    const fetch: typeof globalThis.fetch = (input, init) => (resolved.fetch ?? fetchEndpoint)(input, init).catch((error: unknown) => {
      if (error instanceof ToolError) refused.abort(error);
      throw error;
    });
    const stopSignal = scopedSignal(signal, scopeSignal, callSignal, refused.signal);
    const ext = new EventsClientExtension();
    const connection = link.connect({ ...resolved, fetch }, { extensions: [ext] });

    let sub: Awaited<ReturnType<EventsClientExtension["subscribe"]>>;
    try {
      await untilAborted(connection.ready, stopSignal);
      sub = await untilAborted(ext.subscribe({ name: event, arguments: args, delivery, cursor, maxAgeMs, onGap: () => onGap?.() }), stopSignal);
    } catch (error) {
      await connection.close();
      throwIfScopeEnded(scopeSignal, signal);
      throw error;
    }

    let closed: Promise<void> | undefined;
    const stop = () => (closed ??= (async () => {
      stopSignal?.removeEventListener("abort", onAbort);
      await sub.cancel().catch(() => {});
      await connection.close().catch(() => {});
    })());
    const onAbort = () => { void stop(); };
    stopSignal?.addEventListener("abort", onAbort, { once: true });
    if (stopSignal?.aborted) void stop();

    const check = expect(contract?.events?.find(type => type.name === event)?.outputSchema, `data of ${name} ${event}`);
    let own: string | undefined;

    return {
      delivery: sub.deliveryMode as "push" | "poll",
      get cursor() { return own ?? sub.cursor; },
      cancel: () => { void stop(); },
      async *[Symbol.asyncIterator](): AsyncIterator<EventOccurrence> {
        const iter = sub[Symbol.asyncIterator]();
        try {
          // An occurrence asked for ahead of time is not handed over once the subscription has ended.
          for (let next = iter.next(); !closed;) {
            const step = await next;
            if (closed || step.done) break;
            check(step.value.data);
            // The SDK's cursor covers an occurrence once the next is asked for, so the next is asked for before this one is
            // handed over. If that fails, the failure waits until the caller asks again.
            const before = sub.cursor;
            next = iter.next();
            next.catch(() => {});
            // Inside a poll's batch the SDK's cursor stays before the batch, and an occurrence's own cursor is nearer.
            own = sub.cursor === before && typeof step.value.cursor === "string" ? step.value.cursor : undefined;
            yield step.value;
            own = undefined;
          }
        } finally {
          await stop();
        }
        refused.signal.throwIfAborted();
      },
    };
  };

  return Object.freeze({ list, subscribe: subscribe as Protocol<Untyped>["events"]["subscribe"] });
}
