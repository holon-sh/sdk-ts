import { AsyncLocalStorage } from "node:async_hooks";

export interface Answering {
  token: string;
  authenticated: boolean;
  ended: boolean;
  end?: () => void;
}

const KEY = Symbol.for("holon.request");
const globals = globalThis as unknown as Record<symbol, AsyncLocalStorage<Answering> | undefined>;

export const holder: AsyncLocalStorage<Answering> = (globals[KEY] ??= new AsyncLocalStorage());
