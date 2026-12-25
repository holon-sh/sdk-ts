import type { File, MaxSize } from "holon-sh/ext/files";
import { press } from "./press.ts";

/** Scan a page. */
export const scan = press.fn.write((input: { page: File & MaxSize<1> }): void => {});
