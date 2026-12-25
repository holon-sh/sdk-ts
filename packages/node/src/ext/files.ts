import type { Constraint } from "../protocol.js";

/** A file that a function takes or returns, or that a call's result holds. A `Blob` is one. */
export interface File {
  /** Its name. One that a function takes or a result holds has no folder in it. */
  readonly name?: string;
  /** Its media type. */
  readonly type: string;
  /** Size in bytes. */
  readonly size: number;
  /** Its bytes, from the first one at each call. */
  stream(): ReadableStream<Uint8Array>;
}

/** Restricts a `File` a function takes to media types, such as "image/*", or to names that end as given, such as ".heic". */
export type Accept<T extends string> = Constraint<"accept", T>;

/** Restricts a `File` a function takes to at most `N` bytes. No function takes a `File` without it. */
export type MaxSize<N extends number> = Constraint<"maxSize", N>;
