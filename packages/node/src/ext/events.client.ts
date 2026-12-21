import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { untilAborted, type EndpointLink, type Expect } from "../link.js";
import type { CallOptions, EventOccurrence, EventType, SubscribeOptions, Subscription } from "../protocol.js";
import type { Contract, RuntimeClient } from "../runtime.js";

export function events(link: EndpointLink, contract: Contract | null, expect: Expect): RuntimeClient["ext"]["events"] {
  const { name } = link;

  const list = async (options?: CallOptions): Promise<EventType[]> => {
    options?.signal?.throwIfAborted();
    const ext = new EventsClientExtension();
    const connection = link.connect(link.endpoint(), { extensions: [ext], discover: true });
    try {
      await untilAborted(connection.ready, options?.signal);
      const { events } = await untilAborted(ext.list(), options?.signal);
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
    const ext = new EventsClientExtension();
    const connection = link.connect(link.endpoint(), { extensions: [ext], discover: true });
    let sub: Awaited<ReturnType<EventsClientExtension["subscribe"]>>;
    try {
      await untilAborted(connection.ready, signal);
      sub = await untilAborted(
        ext.subscribe({
          name: event,
          arguments: args,
          ...(delivery !== undefined && { delivery }),
          ...(cursor !== undefined && { cursor }),
          ...(maxAgeMs !== undefined && { maxAgeMs }),
          ...(onGap && { onGap: () => onGap() }),
        }),
        signal,
      );
    } catch (error) {
      await connection.close();
      throw error;
    }

    let closed: Promise<void> | undefined;
    const stop = () => (closed ??= (async () => {
      signal?.removeEventListener("abort", onAbort);
      await sub.cancel().catch(() => {});
      await connection.close().catch(() => {});
    })());
    const onAbort = () => { void stop(); };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) void stop();

    const check = expect(contract?.events?.find(type => type.name === event)?.outputSchema, `data of ${name} ${event}`);

    return {
      delivery: sub.deliveryMode as "push" | "poll",
      get cursor() { return sub.cursor; },
      cancel: () => { void stop(); },
      async *[Symbol.asyncIterator](): AsyncIterator<EventOccurrence> {
        try {
          for await (const occurrence of sub) {
            check(occurrence.data);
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
