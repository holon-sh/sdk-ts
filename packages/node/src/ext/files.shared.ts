import type { CallToolResult } from "@modelcontextprotocol/client";

export const EXTENSION = "io.modelcontextprotocol/files";
export const NAME_META = "sh.holon/name";

export interface FileInput { id: string; name?: string; mimeType: string; size: number; digest?: { algorithm: "sha-256"; value: string }; data?: string }
export interface FileRules { accept?: string[]; maxSize: number }

/** A file's name without its folders and Windows drives, so that it is safe to save under. */
export const baseName = (name = ""): string | undefined => name.replace(/^(.*[/\\])?([A-Za-z]:)*(\.\.?$)?/su, "") || undefined;

function nameIn(uri: string): string | undefined {
  try { return decodeURIComponent(uri.split(/[?#]/)[0]!.split("/").at(-1)!); } catch { return undefined; }
}

function decodeBase64(data: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(data), character => character.charCodeAt(0));
}

function metaName(meta: Record<string, unknown> | undefined): string | undefined {
  const name = meta?.[NAME_META];
  return typeof name === "string" ? baseName(name) : undefined;
}

/**
 * The files in a tool's result: its embedded resources, images, and audio.
 *
 * @category Files
 */
export function downloads({ content = [] }: Partial<Pick<CallToolResult, "content">>): File[] {
  return content.flatMap(part => {
    if (part.type === "resource") {
      const { resource } = part;
      const [bytes, type] = "text" in resource
        ? [new TextEncoder().encode(resource.text), "text/plain"]
        : [decodeBase64(resource.blob), "application/octet-stream"];
      return [new globalThis.File([bytes], baseName(nameIn(resource.uri)) ?? "", { type: resource.mimeType || type })];
    }
    if (part.type === "image" || part.type === "audio") {
      return [new globalThis.File([decodeBase64(part.data)], metaName(part._meta) ?? "", { type: part.mimeType || "application/octet-stream" })];
    }
    return [];
  });
}
