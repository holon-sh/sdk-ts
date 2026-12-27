import { AsyncLocalStorage } from "node:async_hooks";

export interface Answering {
  token: string;
  authenticated: boolean;
  ended: boolean;
  expiresAt?: number;
  /** Local dev forwarded subject when HOLON_PLATFORM !== "1". */
  subject?: string;
  /** Local dev forwarded actor when HOLON_PLATFORM !== "1". */
  actor?: string;
  /** Aborted when the request ends, however it ends. */
  signal?: AbortSignal;
  /** Aborted when the caller hangs up before its answer. */
  abandoned?: AbortSignal;
  /** Aborted when the server starts shutting down (SIGTERM). */
  stopping?: AbortSignal;
}

const SERVING_KEY = Symbol.for("holon.servingOnPlatform");
const globals = globalThis as unknown as Record<symbol, unknown>;
const shared = <T>(name: string): AsyncLocalStorage<T> => (globals[Symbol.for(name)] ??= new AsyncLocalStorage()) as AsyncLocalStorage<T>;

export const holder: AsyncLocalStorage<Answering> = shared("holon.request");
export const EFFECTS = ["read", "write", "destructive"] as const;
export type Effect = (typeof EFFECTS)[number];

interface Running { name: string; effect: Effect; ended: boolean; within?: Running }

const running: AsyncLocalStorage<Running> = shared("holon.running");
const live = (call: Running | undefined): Running | undefined => (call?.ended ? live(call.within) : call);

export const refusal = (caller: Pick<Running, "name" | "effect">, called: string, effect: Effect): string | undefined =>
  EFFECTS.indexOf(effect) > EFFECTS.indexOf(caller.effect)
    ? `${caller.name} is declared ${caller.effect === "read" ? "read" : "destructive: false"} and called ${called}, which ${effect === "write" ? "is not read-only" : "may be destructive"}`
    : undefined;

export function refuse(why: string, Thrown: new (why: string) => Error = Error): never {
  console.error(why);
  throw new Thrown(why);
}

export function checkCall(called: string, effect: Effect): void {
  const caller = live(running.getStore());
  const why = caller && refusal(caller, called, effect);
  if (why) refuse(why);
}

export function after<T>(run: () => T, done: () => void): T {
  let returned: T | undefined;
  try {
    returned = run();
    return (returned instanceof Promise ? returned.finally(done) : returned) as T;
  } finally {
    if (!(returned instanceof Promise)) done();
  }
}

export function runAs<T>(name: string, effect: Effect, run: () => T): T {
  const call: Running = { name, effect, ended: false, within: live(running.getStore()) };
  return after(() => running.run(call, run), () => { call.ended = true; call.within = live(call.within); });
}

const serving = (): number => (globals[SERVING_KEY] as number | undefined) ?? 0;

export function enterPlatformServe(): () => void {
  globals[SERVING_KEY] = serving() + 1;
  return () => { globals[SERVING_KEY] = serving() - 1; };
}

export const isServingOnPlatform = (): boolean => serving() > 0;
export const sharedStorage: <T>(name: string) => AsyncLocalStorage<T> = shared;
