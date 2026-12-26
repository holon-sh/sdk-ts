import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { expect, isPassing, retryDelay, scoped, scopedSignal, sleep, throwIfScopeEnded, untilAborted, type Connection, type EndpointLink } from "../link.js";
import { ToolError, type CallOptions, type EventOccurrence, type EventType, type Protocol, type SubscribeOptions, type Subscription, type Untyped } from "../protocol.js";
import type { Contract } from "../runtime.js";

export function events(link: EndpointLink, contract: Contract | null): Protocol<Untyped>["events"] {
  const list = async (options?: CallOptions): Promise<EventType[]> => {
    const timeout = options?.timeout === undefined ? undefined : AbortSignal.timeout(Math.max(0, options.timeout));
    const signal = scopedSignal(options?.signal, timeout);
    const ext = new EventsClientExtension();
    return link.connected(signal && { signal }, async (_, { signal }) => (await untilAborted(ext.list(), signal)).events as EventType[], ext);
  };

  const subscribe = async (event: string, args: Record<string, unknown> = {}, options: SubscribeOptions = {}, failures = 1): Promise<Subscription> => {
    const { signal, onGap, maxAgeMs, cursor, delivery } = options;
    signal?.throwIfAborted();
    const expired = new AbortController();
    const { resolved, stopSignal } = scoped(link, signal, true, expired.signal);
    const ext = new EventsClientExtension();
    let connection: Connection;
    try {
      connection = await link.open(resolved, stopSignal, ext);
    } catch (error) {
      throwIfScopeEnded(resolved.scopeSignal, signal);
      throw error;
    }

    let sub: Awaited<ReturnType<EventsClientExtension["subscribe"]>>;
    try {
      let failed: unknown;
      connection.client.onerror = error => {
        if (error.message.includes("is retried")) failed = error.cause;
        // The extension would connect again for ever once the caller's identity has expired.
        if (error instanceof ToolError) expired.abort(error);
      };
      sub = await untilAborted(ext.subscribe({ name: event, arguments: args, delivery, cursor, maxAgeMs, onGap: () => onGap?.() }), stopSignal);
      // The MCP SDK gives a subscription also when its first request failed. That one has no place to start from yet, and would miss what happens until it does.
      if (failed && sub.cursor === null) throw failed;
    } catch (error) {
      await connection.close();
      throwIfScopeEnded(resolved.scopeSignal, signal);
      if (stopSignal?.aborted || !isPassing(error)) throw error;
      await sleep(retryDelay(failures), stopSignal);
      return subscribe(event, args, options, failures + 1);
    }

    let closed: Promise<void> | undefined;
    const stop = () => (closed ??= (async () => {
      stopSignal?.removeEventListener("abort", stop);
      await sub.cancel().catch(() => {});
      await connection.close().catch(() => {});
    })());
    if (stopSignal?.aborted) void stop();
    else stopSignal?.addEventListener("abort", stop, { once: true });

    const check = expect(contract?.events?.find(type => type.name === event)?.outputSchema, `data of ${link.name} ${event}`);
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
        expired.signal.throwIfAborted();
      },
    };
  };

  return Object.freeze({ list, subscribe: subscribe as Protocol<Untyped>["events"]["subscribe"] });
}
