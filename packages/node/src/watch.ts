import { retryDelay, scopedSignal, sleep, throwIfScopeEnded, untilAborted, untilAnswered, type EndpointLink } from "./link.js";

// A notice can get lost, for example when a deploy runs two of the app's processes for a while.
const LONGEST_MS = 60_000;

interface Notices {
  readonly watchers: Set<() => void>;
  /** Resolves once the first attempt to listen has worked or failed. */
  readonly tried: Promise<void>;
  readonly end: () => void;
}

/** Watches what changes when one server gives notice of `uri`. All who watch at the same endpoint share one stream of notices, because a browser opens few connections to one origin. In an app each watch has its own endpoint, which carries the caller it acts for. */
export function watching(link: EndpointLink, uri: string) {
  const listening = new WeakMap<object, Notices>();

  const listen = (resolved: ReturnType<EndpointLink["endpoint"]>): Notices => {
    const watchers = new Set<() => void>();
    const ended = new AbortController();
    const { promise: tried, resolve } = Promise.withResolvers<void>();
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
        resolve();
        await closed;
      } catch {
        // The reads go on without notices, and they say what is wrong.
      } finally {
        resolve();
        await close?.();
      }
    };
    void (async () => {
      for (let failures = 0; !ended.signal.aborted; await sleep(retryDelay(failures), ended.signal)) {
        const began = Date.now();
        await attempt();
        failures = Date.now() - began > LONGEST_MS ? 0 : failures + 1;
      }
    })();
    return { watchers, tried, end: () => ended.abort() };
  };

  /** Each loop over what this returns is a watch of its own, which runs only while the loop does. */
  return <T>(label: string, read: (options: { signal?: AbortSignal }) => Promise<T>, { signal }: { signal?: AbortSignal } = {}): AsyncIterable<T> => ({
    async *[Symbol.asyncIterator]() {
      if (signal?.aborted) return;
      const resolved = link.endpoint();
      const { scopeSignal, callSignal } = resolved;
      throwIfScopeEnded(scopeSignal);
      const stopSignal = scopedSignal(signal, scopeSignal, callSignal);
      let notice = new AbortController();
      const wake = () => notice.abort();
      stopSignal?.addEventListener("abort", wake, { once: true });
      const notices = listening.get(resolved) ?? listen(resolved);
      listening.set(resolved, notices);
      notices.watchers.add(wake);
      const attempt = () => {
        notice = new AbortController();
        return read({ signal: stopSignal });
      };
      try {
        await untilAborted(notices.tried, stopSignal);
        for (let last: string | undefined; ; await sleep(LONGEST_MS, notice.signal)) {
          const answer = await untilAnswered(label, attempt, stopSignal, () => notice.signal);
          stopSignal?.throwIfAborted();
          const now = JSON.stringify([answer]);
          if (now === last) continue;
          last = now;
          yield answer;
        }
      } catch (error) {
        if (signal?.aborted) return;
        throwIfScopeEnded(scopeSignal);
        throw error;
      } finally {
        stopSignal?.removeEventListener("abort", wake);
        notices.watchers.delete(wake);
        if (!notices.watchers.size) {
          listening.delete(resolved);
          notices.end();
        }
      }
    },
  });
}
