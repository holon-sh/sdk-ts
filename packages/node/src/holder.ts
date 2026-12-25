import { AsyncLocalStorage } from "node:async_hooks";

export interface Answering {
  token: string;
  authenticated: boolean;
  ended: boolean;
  expiresAt?: number;
  signal?: AbortSignal;
}

const SERVING_KEY = Symbol.for("holon.servingOnPlatform");
const globals = globalThis as unknown as Record<symbol, unknown>;

const shared = <T>(name: string) => (globals[Symbol.for(name)] ??= new AsyncLocalStorage()) as AsyncLocalStorage<T>;

export const holder: AsyncLocalStorage<Answering> = shared("holon.request");

export const EFFECTS = ["read", "write", "destructive"] as const;
export type Effect = (typeof EFFECTS)[number];

interface Running {
  name: string;
  effect: Effect;
  ended: boolean;
  within?: Running;
}

const running: AsyncLocalStorage<Running> = shared("holon.running");

const live = (call: Running | undefined): Running | undefined => (call?.ended ? live(call.within) : call);

export const refusal = (caller: Pick<Running, "name" | "effect">, called: string, effect: Effect): string | undefined =>
  EFFECTS.indexOf(effect) > EFFECTS.indexOf(caller.effect)
    ? `${caller.name} is declared ${caller.effect === "read" ? "read" : "destructive: false"} and called ${called}, which ${effect === "write" ? "is not read-only" : "may be destructive"}`
    : undefined;

export function refuse(why: string): never {
  console.error(why);
  throw new Error(why);
}

export function checkCall(called: string, effect: Effect): void {
  const caller = live(running.getStore());
  const why = caller && refusal(caller, called, effect);
  if (why) refuse(why);
}

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  (typeof value === "object" || typeof value === "function") && value !== null && typeof (value as PromiseLike<unknown>).then === "function";

function wrapThenable<T extends PromiseLike<unknown>>(target: T, call: Running, end: () => void): T {
  const settle = () => running.run(call, () => Promise.resolve(target).finally(end));
  const descriptor = Object.getOwnPropertyDescriptor(target, "then");
  if (descriptor && !descriptor.configurable && !descriptor.writable) return settle() as unknown as T;
  let settled: Promise<unknown> | undefined;
  const proxy: T = new Proxy(target, {
    get(current, prop, receiver) {
      if (prop === "then") {
        return (onfulfilled?: ((value: unknown) => unknown) | null, onrejected?: ((reason: unknown) => unknown) | null) =>
          (settled ??= settle()).then(onfulfilled, onrejected);
      }
      const value = Reflect.get(current, prop, current);
      if (typeof value !== "function") return value;
      return function (this: unknown, ...args: unknown[]) {
        const result = Reflect.apply(value, this === receiver ? current : this, args);
        return result === current ? proxy : result;
      };
    },
  });
  return proxy;
}

export function runAs<T>(name: string, effect: Effect, run: () => T | PromiseLike<T>): T | Promise<T> {
  const call: Running = { name, effect, ended: false, within: live(running.getStore()) };
  const end = (): void => {
    call.ended = true;
    call.within = live(call.within);
  };
  let pending = false;
  try {
    return running.run(call, () => {
      const returned = run();
      if (returned instanceof Promise) {
        pending = true;
        return returned.finally(end);
      }
      if (isThenable(returned)) {
        const wrapped = wrapThenable(returned, call, end) as T;
        pending = true;
        return wrapped;
      }
      return returned as T;
    });
  } finally {
    if (!pending) end();
  }
}

const serving = () => (globals[SERVING_KEY] as number | undefined) ?? 0;

export function enterPlatformServe(): () => void {
  globals[SERVING_KEY] = serving() + 1;
  return () => { globals[SERVING_KEY] = serving() - 1; };
}

export const isServingOnPlatform = (): boolean => serving() > 0;
