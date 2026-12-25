import { isPassing, retryDelay, scopedSignal, sleep, throwIfScopeEnded, untilAborted, type EndpointLink } from "./link.js";
import { CHANGES, FAILED, type ToolResult } from "./protocol.js";

// A notice can get lost, for example when a deploy runs two of the app's processes for a while.
const LONGEST_MS = 60_000;

interface Notices {
  readonly watchers: Set<() => void>;
  /** Resolves once the first attempt to listen has worked or failed. */
  readonly tried: Promise<void>;
  readonly end: () => void;
}

/** Watches the reads of one server. All who watch at the same endpoint share one stream of notices, because a browser opens few connections to one origin. In an app each watch has its own endpoint, which carries the caller it acts for. */
export function watching(link: EndpointLink) {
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
        client.setNotificationHandler("notifications/resources/updated", ({ params }) => { if (params.uri === CHANGES) tell(); });
        const { honoredFilter, closed } = await client.listen({ resourceSubscriptions: [CHANGES] }, { signal: ended.signal });
        if (!honoredFilter.resourceSubscriptions?.includes(CHANGES)) return;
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

  return async (ask: (options: { signal?: AbortSignal }) => Promise<ToolResult<unknown>>, finished: (result: ToolResult<unknown>) => unknown, onChange: (value: unknown) => void | Promise<void>, { signal }: { signal?: AbortSignal } = {}): Promise<void> => {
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
      await untilAborted(notices.tried, stopSignal);
      let last: string | undefined;
      for (let failures = 0; ; stopSignal?.throwIfAborted()) {
        notice = new AbortController();
        const answer = await ask({ signal: stopSignal }).catch((error: unknown) => {
          if (last === undefined || !isPassing(error)) throw error;
        });
        const crashed = answer?.resultType === "complete" && answer.isError && answer._meta?.[FAILED] === true;
        if (answer && !(crashed && last !== undefined)) {
          failures = 0;
          const value = finished(answer);
          const now = JSON.stringify([answer.resultType === "complete" && answer.content, answer.structuredContent]);
          if (now !== last) await onChange(value);
          last = now;
        } else failures++;
        await sleep(failures ? retryDelay(failures) : LONGEST_MS, notice.signal);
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
