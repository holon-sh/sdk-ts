import { AsyncLocalStorage } from "node:async_hooks";

export interface Answering {
  token: string;
  authenticated: boolean;
  ended: boolean;
  expiresAt?: number;
  signal?: AbortSignal;
}

const KEY = Symbol.for("holon.request");
const SERVING_KEY = Symbol.for("holon.servingOnPlatform");
const globals = globalThis as unknown as Record<symbol, unknown>;

export const holder: AsyncLocalStorage<Answering> = (globals[KEY] ??= new AsyncLocalStorage()) as AsyncLocalStorage<Answering>;

const serving = () => (globals[SERVING_KEY] as number | undefined) ?? 0;

export function enterPlatformServe(): () => void {
  globals[SERVING_KEY] = serving() + 1;
  return () => { globals[SERVING_KEY] = serving() - 1; };
}

export const isServingOnPlatform = (): boolean => serving() > 0;
