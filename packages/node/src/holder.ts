import { AsyncLocalStorage } from "node:async_hooks";

export interface Answering {
  token: string;
  authenticated: boolean;
  ended: boolean;
  expiresAt?: number;
  /** Aborted when the request ends, however it ends. */
  signal?: AbortSignal;
  /** Aborted when the caller hangs up before its answer. */
  abandoned?: AbortSignal;
}

const SERVING_KEY = Symbol.for("holon.servingOnPlatform");
const globals = globalThis as unknown as Record<symbol, unknown>;
export const sharedStorage = <T>(name: string): AsyncLocalStorage<T> => (globals[Symbol.for(name)] ??= new AsyncLocalStorage()) as AsyncLocalStorage<T>;

export const holder: AsyncLocalStorage<Answering> = sharedStorage("holon.request");
export type Effect = "read" | "write" | "destructive";

/** Whether the app answers a read. What it calls tells nobody, or a watch of it would never rest. */
export const reading: AsyncLocalStorage<boolean> = sharedStorage("holon.reading");

export function refuse(why: string, Thrown: new (why: string) => Error = Error): never {
  console.error(why);
  throw new Thrown(why);
}

const serving = (): number => (globals[SERVING_KEY] as number | undefined) ?? 0;

export function enterPlatformServe(): () => void {
  globals[SERVING_KEY] = serving() + 1;
  return () => { globals[SERVING_KEY] = serving() - 1; };
}

export const isServingOnPlatform = (): boolean => serving() > 0;
