import type { CallToolResult } from "@modelcontextprotocol/client";
import type { Constraint } from "./protocol.js";
import { fileOf } from "./ext/files.shared.js";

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

function nameIn(uri: string): string | undefined {
  try { return decodeURIComponent(uri.split(/[?#]/)[0]!.split("/").at(-1)!); } catch { return undefined; }
}

/** The files in a tool's result: its embedded resources. */
export function downloads({ content = [] }: Partial<Pick<CallToolResult, "content">>): File[] {
  return content.flatMap(part => {
    if (part.type !== "resource") return [];
    const { resource } = part;
    const [bytes, type] = "text" in resource
      ? [new TextEncoder().encode(resource.text), "text/plain"]
      : [Uint8Array.from(atob(resource.blob), character => character.charCodeAt(0)), "application/octet-stream"];
    return [fileOf({ name: nameIn(resource.uri), mimeType: resource.mimeType || type, size: bytes.length }, () => new Blob([bytes]).stream())];
  });
}
