import type { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { inlined } from "./files.client.js";
import { expect, isPassing, patient, retryDelay, scoped, scopedSignal, sleep, throwIfScopeEnded, untilAborted, type Connection, type EndpointLink } from "../link.js";
import { ToolError, type CallOptions, type Event, type EventSource, type EventSubscribeOptions } from "../protocol.js";

export function eventSource(link: EndpointLink, event: string, outputSchema?: object): EventSource<Record<string, unknown>, unknown> {
  const check = expect(outputSchema, `data of ${link.name} ${event}`);

  async function open(args: Record<string, unknown>, options: Partial<EventSubscribeOptions>, failures = 1) {
    const { signal, headers, since: cursor, delivery, onGap } = options;
    signal?.throwIfAborted();
    const expired = new AbortController();
    const { resolved, stopSignal } = scoped(link, signal, true, expired.signal);
    let ext: EventsClientExtension, connection: Connection;
    try {
      const { EventsClientExtension } = await untilAborted(import("@modelcontextprotocol/client/ext/events"), stopSignal);
      ext = new EventsClientExtension();
      connection = await link.open(headers ? { ...resolved, headers } : resolved, stopSignal, ext);
    } catch (error) {
      throwIfScopeEnded(resolved.scopeSignal, signal);
      throw error;
    }

    const cursors = new Map<string, string>();
    const send = connection.client.request.bind(connection.client);
    connection.client.request = (async (req: Parameters<typeof send>[0], schema: Parameters<typeof send>[1], opts?: Parameters<typeof send>[2]) => {
      const result = await send(req, schema, opts);
      if (req.method === "events/poll") {
        const { events = [], cursor } = result as { events?: { eventId: string; cursor?: string | null }[]; cursor?: string | null };
        if (cursor && events.at(-1)?.eventId === cursor) {
          for (const item of events) cursors.set(item.eventId, item.cursor ?? item.eventId);
        }
      }
      return result;
    }) as typeof send;

    let encoded = args;
    let sub: Awaited<ReturnType<EventsClientExtension["subscribe"]>>;
    try {
      let failed: unknown;
      connection.client.onerror = error => {
        if (error.message.includes("is retried")) failed = error.cause;
        if (error instanceof ToolError) expired.abort(error);
      };
      const files = await inlined(args, { label: `${link.name}.${event}`, connection, options: patient({ signal: stopSignal, ...(headers && { headers }) }), allowDefer: false });
      encoded = files.args ?? args;
      sub = await untilAborted(ext.subscribe({ name: event, arguments: encoded, delivery, cursor, onGap: () => onGap?.() }), stopSignal);
      if (failed && sub.cursor === null) throw failed;
    } catch (error) {
      await connection.close();
      throwIfScopeEnded(resolved.scopeSignal, signal);
      if (stopSignal?.aborted || !isPassing(error)) throw error;
      await sleep(retryDelay(failures), stopSignal);
      return open(encoded, options, failures + 1);
    }

    let closed: Promise<void> | undefined;
    const stop = () => (closed ??= (async () => {
      stopSignal?.removeEventListener("abort", stop);
      await sub.cancel().catch(() => {});
      await connection.close().catch(() => {});
    })());
    if (stopSignal?.aborted) void stop();
    else stopSignal?.addEventListener("abort", stop, { once: true });

    return { sub, cursors, stop, expired, resolved, isClosed: () => closed !== undefined };
  }

  const now = async (input: Record<string, unknown> = {}, options?: CallOptions): Promise<string> => {
    const signal = scopedSignal(options?.signal, options?.timeout === undefined ? undefined : AbortSignal.timeout(Math.max(0, options.timeout)));
    const opened = await open(input, { signal, headers: options?.headers });
    try {
      if (opened.sub.cursor === null) throw new Error(`${link.name}.${event} has no cursor.`);
      return opened.sub.cursor;
    } finally {
      await opened.stop();
    }
  };

  function subscribe(first: Record<string, unknown> | EventSubscribeOptions, second?: EventSubscribeOptions): AsyncIterable<Event<unknown>> {
    const [args, options] = second === undefined ? [{}, first as EventSubscribeOptions] : [first as Record<string, unknown>, second];
    if (!options?.since) throw new TypeError(`${link.name}.${event}.subscribe requires a non-empty since cursor.`);
    const { since, signal, headers, delivery, onGap } = options;
    return (async function* (): AsyncGenerator<Event<unknown>> {
      if (signal?.aborted) return;
      let opened: Awaited<ReturnType<typeof open>> | undefined;
      let lastCursor = since;
      try {
        opened = await open(args, { since, signal, headers, delivery, onGap });
        const { sub, cursors, isClosed } = opened;
        const iter = sub[Symbol.asyncIterator]();
        for (let next = iter.next(); !isClosed();) {
          const step = await next;
          if (isClosed() || step.done) break;
          await check(step.value.data);
          const before = sub.cursor;
          next = iter.next();
          next.catch(() => {});
          const cursor = step.value.cursor
            ?? (sub.cursor !== before ? sub.cursor : undefined)
            ?? cursors.get(step.value.eventId)
            ?? sub.cursor ?? before ?? lastCursor;
          cursors.delete(step.value.eventId);
          lastCursor = cursor;
          yield { id: step.value.eventId, cursor, data: step.value.data };
        }
      } catch (error) {
        if (signal?.aborted) return;
        throwIfScopeEnded(opened?.resolved.scopeSignal, signal);
        throw error;
      } finally {
        await opened?.stop();
      }
      opened.expired.signal.throwIfAborted();
      throwIfScopeEnded(opened.resolved.scopeSignal, signal);
    })();
  }

  return Object.freeze({ now, subscribe }) as EventSource<Record<string, unknown>, unknown>;
}
