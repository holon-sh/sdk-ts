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

export function enterPlatformServe(): () => void {
  globals[SERVING_KEY] = ((globals[SERVING_KEY] as number | undefined) ?? 0) + 1;
  let left = false;
  return () => {
    if (left) return;
    left = true;
    globals[SERVING_KEY] = Math.max(0, ((globals[SERVING_KEY] as number | undefined) ?? 1) - 1);
  };
}

export function isServingOnPlatform(): boolean {
  return ((globals[SERVING_KEY] as number | undefined) ?? 0) > 0;
}
