import { AsyncLocalStorage } from "node:async_hooks";

export interface Answering {
  token: string;
  authenticated: boolean;
  ended: boolean;
  expiresAt?: number;
  /** Aborted when the request ends, however it ends. */
  signal?: AbortSignal;
  /** Aborted when the caller hangs up before its answer, or cancels the task that the request runs. */
  abandoned?: AbortController;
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

export function refuse(why: string, Thrown: new (why: string) => Error = Error): never {
  console.error(why);
  throw new Thrown(why);
}

export function checkCall(called: string, effect: Effect): void {
  const caller = live(running.getStore());
  const why = caller && refusal(caller, called, effect);
  if (why) refuse(why);
}

export function runAs<T>(name: string, effect: Effect, run: () => T | Promise<T>): T | Promise<T> {
  const call: Running = { name, effect, ended: false, within: live(running.getStore()) };
  const end = (): void => {
    call.ended = true;
    call.within = live(call.within);
  };
  let returned: T | Promise<T> | undefined;
  try {
    returned = running.run(call, run);
    return returned instanceof Promise ? returned.finally(end) : returned;
  } finally {
    if (!(returned instanceof Promise)) end();
  }
}

const serving = () => (globals[SERVING_KEY] as number | undefined) ?? 0;

export function enterPlatformServe(): () => void {
  globals[SERVING_KEY] = serving() + 1;
  return () => { globals[SERVING_KEY] = serving() - 1; };
}

export const isServingOnPlatform = (): boolean => serving() > 0;
