import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { untilAborted, type EndpointLink, type Expect } from "../link.js";
import type { CallOptions, EventOccurrence, EventType, SubscribeOptions, Subscription } from "../protocol.js";
import type { Contract, RuntimeClient } from "../runtime.js";

const DEDUPE_WINDOW = 1000;

function listSignal(options?: CallOptions): AbortSignal | undefined {
  const timeout = options?.timeout !== undefined ? AbortSignal.timeout(Math.max(0, options.timeout)) : undefined;
  if (options?.signal && timeout) return AbortSignal.any([options.signal, timeout]);
  return options?.signal ?? timeout;
}

export function events(link: EndpointLink, contract: Contract | null, expect: Expect): RuntimeClient["ext"]["events"] {
  const { name } = link;

  const list = async (options?: CallOptions): Promise<EventType[]> => {
    options?.signal?.throwIfAborted();
    const signal = listSignal(options);
    const ext = new EventsClientExtension();
    const connection = link.connect(link.endpoint(), { extensions: [ext], discover: true });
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
    const resolved = link.endpoint();
    const { scopeSignal } = resolved;
    if (scopeSignal?.aborted) {
      throw new Error("Cannot call an environment-bound dependency after its request has ended without actAs(...) or asApp().");
    }
    const stopSignal = signal && scopeSignal ? AbortSignal.any([signal, scopeSignal]) : signal ?? scopeSignal;
    const ext = new EventsClientExtension();
    const connection = link.connect(resolved, { extensions: [ext], discover: true });
    const pollBatches: Array<{ remaining: number; cursor: string | null }> = [];
    const pollSeen = new Set<string>();
    const rawRequest = connection.client.request.bind(connection.client);
    connection.client.request = (async (request, schema, options) => {
      const result = await rawRequest(request, schema, options);
      if (request.method === "events/poll" && result && typeof result === "object") {
        const polled = result as { events?: Array<{ eventId: string }>; cursor?: string | null };
        let added = 0;
        for (const item of polled.events ?? []) {
          if (!pollSeen.has(item.eventId)) {
            pollSeen.add(item.eventId);
            if (pollSeen.size > DEDUPE_WINDOW) pollSeen.delete(pollSeen.values().next().value!);
            added++;
          }
        }
        const batchCursor = polled.cursor ?? null;
        if (added > 0) {
          pollBatches.push({ remaining: added, cursor: batchCursor });
        } else {
          const tail = pollBatches[pollBatches.length - 1];
          if (tail) tail.cursor = batchCursor;
        }
      }
      return result;
    }) as typeof connection.client.request;

    let sub: Awaited<ReturnType<EventsClientExtension["subscribe"]>>;
    try {
      await untilAborted(connection.ready, stopSignal);
      sub = await untilAborted(
        ext.subscribe({
          name: event,
          arguments: args,
          ...(delivery !== undefined && { delivery }),
          ...(cursor !== undefined && { cursor }),
          ...(maxAgeMs !== undefined && { maxAgeMs }),
          ...(onGap && { onGap: () => onGap() }),
        }),
        stopSignal,
      );
    } catch (error) {
      await connection.close();
      if (scopeSignal?.aborted && !signal?.aborted) {
        throw new Error("Cannot call an environment-bound dependency after its request has ended without actAs(...) or asApp().");
      }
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
    let hasPendingCursor = false;
    let pendingCursor: string | null = null;

    return {
      delivery: sub.deliveryMode as "push" | "poll",
      get cursor() { return hasPendingCursor ? pendingCursor : sub.cursor; },
      cancel: () => { void stop(); },
      async *[Symbol.asyncIterator](): AsyncIterator<EventOccurrence> {
        const iter = sub[Symbol.asyncIterator]();
        try {
          while (true) {
            const next = iter.next();
            hasPendingCursor = false;
            const step = await next;
            if (step.done) break;
            const occurrence = step.value;
            check(occurrence.data);
            const ownCursor = (occurrence as { cursor?: string | null }).cursor;
            if (sub.deliveryMode === "push") {
              pendingCursor = ownCursor ?? null;
              hasPendingCursor = true;
            } else {
              const head = pollBatches[0];
              if (head) {
                head.remaining--;
                if (head.remaining <= 0) {
                  pendingCursor = pollBatches.shift()!.cursor;
                  hasPendingCursor = true;
                } else if (typeof ownCursor === "string") {
                  pendingCursor = ownCursor;
                  hasPendingCursor = true;
                }
              } else if (ownCursor !== undefined) {
                pendingCursor = ownCursor;
                hasPendingCursor = true;
              }
            }
            yield occurrence;
          }
        } finally {
          await stop();
        }
      },
    };
  };

  return Object.freeze({ list, subscribe: subscribe as RuntimeClient["ext"]["events"]["subscribe"] });
}
