import { isPassing, retryDelay, scopedSignal, sleep, throwIfScopeEnded, untilAborted, type EndpointLink } from "./link.js";

// A notice can get lost, for example when a deploy runs two of the app's processes for a while.
const LONGEST_MS = 60_000;

interface Notices {
  readonly watchers: Set<() => void>;
  readonly end: () => void;
}

const canonical = (value: unknown): string | undefined => JSON.stringify(value, (_key, item: unknown) =>
  typeof item === "object" && item !== null && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, (item as Record<string, unknown>)[key]]))
    : item);

/** Watches what changes when one server gives notice of `uri`. All who watch at the same endpoint share one stream of notices, because a browser opens few connections to one origin. In an app each watch has its own endpoint, which carries the caller it acts for. */
export function watching(link: EndpointLink, uri: string) {
  const listening = new WeakMap<object, Notices>();

  const listen = (resolved: ReturnType<EndpointLink["endpoint"]>): Notices => {
    const watchers = new Set<() => void>();
    const ended = new AbortController();
    const tell = () => { for (const wake of watchers) wake(); };
    const attempt = async () => {
      let close: (() => Promise<void>) | undefined;
      try {
        const { ready, client, ...connection } = link.connect(resolved);
        close = connection.close;
        await untilAborted(ready, ended.signal);
        client.setNotificationHandler("notifications/resources/updated", ({ params }) => { if (params.uri === uri) tell(); });
        const { honoredFilter, closed } = await client.listen({ resourceSubscriptions: [uri] }, { signal: ended.signal });
        if (!honoredFilter.resourceSubscriptions?.includes(uri)) return;
        // What changed before this stream was open told nobody.
        tell();
        await closed;
      } catch {
        // The reads go on without notices, and they say what is wrong.
      } finally {
        await close?.().catch(() => {});
      }
    };
    void (async () => {
      for (let failures = 0; !ended.signal.aborted; await sleep(retryDelay(failures), ended.signal)) {
        const began = Date.now();
        await attempt();
        failures = Date.now() - began > LONGEST_MS ? 0 : failures + 1;
      }
    })();
    return { watchers, end: () => ended.abort() };
  };

  return async function* <T>(read: (options: { signal?: AbortSignal }) => Promise<T>, { signal }: { signal?: AbortSignal } = {}): AsyncGenerator<T> {
    const resolved = link.endpoint();
    const { scopeSignal, callSignal } = resolved;
    throwIfScopeEnded(scopeSignal, signal);
    const stopSignal = scopedSignal(signal, scopeSignal, callSignal);
    if (stopSignal?.aborted) return;
    let notice = new AbortController();
    const wake = () => notice.abort();
    stopSignal?.addEventListener("abort", wake, { once: true });
    const notices = listening.get(resolved) ?? listen(resolved);
    listening.set(resolved, notices);
    notices.watchers.add(wake);
    try {
      let hasLast = false;
      let last: string | undefined;
      for (let failures = 0; ; stopSignal?.throwIfAborted()) {
        notice = new AbortController();
        const answer = await read({ signal: stopSignal }).then(value => [value] as const, (error: unknown) => {
          if (!isPassing(error)) throw error;
        });
        if (answer) {
          failures = 0;
          const now = canonical(answer[0]);
          if (!hasLast || now !== last) {
            last = now;
            hasLast = true;
            yield answer[0];
          }
        } else failures++;
        if (!stopSignal?.aborted && (failures || !notice.signal.aborted)) {
          await sleep(failures ? retryDelay(failures) : LONGEST_MS, failures ? stopSignal : notice.signal);
        }
      }
    } catch (error) {
      if (signal?.aborted) return;
      throwIfScopeEnded(scopeSignal, signal);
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
