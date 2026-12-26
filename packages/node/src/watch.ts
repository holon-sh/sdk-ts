import { isPassing, retryDelay, scoped, sleep, throwIfScopeEnded, type Connection, type Endpoint, type EndpointLink } from "./link.js";

// A notice can get lost, for example when a deploy runs two of the app's processes for a while.
const LONGEST_MS = 60_000;
const UNSET = Symbol();

const canonical = (value: unknown): string | undefined => JSON.stringify(value, (_key, item: unknown) =>
  typeof item === "object" && item !== null && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, (item as Record<string, unknown>)[key]]))
    : item);

/** Watches what changes when one server gives notice of `uri`. All who watch at the same endpoint share one stream of notices, because a browser opens few connections to one origin. In an app each watch has its own endpoint, which carries the caller it acts for. */
export function watching(link: EndpointLink, uri: string): <T>(read: (options: { signal?: AbortSignal }) => Promise<T>, options?: { signal?: AbortSignal }) => AsyncGenerator<T> {
  const listening = new WeakMap<object, { readonly watchers: Set<() => void>; readonly end: () => void }>();

  const listen = (resolved: Endpoint) => {
    const watchers = new Set<() => void>();
    const ended = new AbortController();
    const tell = () => { for (const wake of watchers) wake(); };
    void (async () => {
      for (let failures = 0; !ended.signal.aborted; await sleep(retryDelay(failures), ended.signal)) {
        const began = Date.now();
        let connection: Connection | undefined;
        try {
          connection = await link.open(resolved, ended.signal);
          connection.client.setNotificationHandler("notifications/resources/updated", ({ params }) => { if (params.uri === uri) tell(); });
          const { honoredFilter, closed } = await connection.client.listen({ resourceSubscriptions: [uri] }, { signal: ended.signal });
          if (honoredFilter.resourceSubscriptions?.includes(uri)) {
            // What changed before this stream was open told nobody.
            tell();
            await closed;
          }
        } catch {
          // The reads go on without notices, and they say what is wrong.
        } finally {
          await connection?.close().catch(() => {});
        }
        failures = Date.now() - began > LONGEST_MS ? 0 : failures + 1;
      }
    })();
    return { watchers, end: () => ended.abort() };
  };

  return async function* <T>(read: (options: { signal?: AbortSignal }) => Promise<T>, { signal }: { signal?: AbortSignal } = {}): AsyncGenerator<T> {
    const { resolved, stopSignal } = scoped(link, signal);
    if (stopSignal?.aborted) return;
    let notice = new AbortController();
    const wake = () => notice.abort();
    stopSignal?.addEventListener("abort", wake, { once: true });
    let notices = listening.get(resolved);
    if (!notices) listening.set(resolved, notices = listen(resolved));
    notices.watchers.add(wake);
    try {
      let last: string | undefined | typeof UNSET = UNSET;
      for (let failures = 0; ; stopSignal?.throwIfAborted()) {
        notice = new AbortController();
        const answer = await read({ signal: stopSignal }).then(value => [value] as const, (error: unknown) => {
          if (!isPassing(error)) throw error;
        });
        if (answer) {
          failures = 0;
          const now = canonical(answer[0]);
          if (now !== last) {
            last = now;
            yield answer[0];
          }
        } else {
          failures++;
        }
        await sleep(failures ? retryDelay(failures) : LONGEST_MS, failures ? stopSignal : notice.signal);
      }
    } catch (error) {
      if (signal?.aborted) return;
      throwIfScopeEnded(resolved.scopeSignal, signal);
      throw error;
    } finally {
      stopSignal?.removeEventListener("abort", wake);
      notices.watchers.delete(wake);
      if (!notices.watchers.size) {
        listening.delete(resolved);
        notices.end();
      }
    }
  };
}
