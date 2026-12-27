import type { CallToolResult } from "@modelcontextprotocol/client";

export const EXTENSION = "io.modelcontextprotocol/files";

export interface FileInput { id: string; name?: string; mimeType: string; size: number; digest?: { algorithm: "sha-256"; value: string }; data?: string }
export interface FileRules { accept?: string[]; maxSize: number }

/** A file's name without its folders and Windows drives, so that it is safe to save under. */
export const baseName = (name = ""): string | undefined => name.replace(/^(.*[/\\])?([A-Za-z]:)*(\.\.?$)?/su, "") || undefined;

function nameIn(uri: string): string | undefined {
  try { return decodeURIComponent(uri.split(/[?#]/)[0]!.split("/").at(-1)!); } catch { return undefined; }
}

/** Extracts the first embedded resource from a tool result as a platform `File`. */
export function fileFromResult({ content = [] }: Partial<Pick<CallToolResult, "content">>, label?: string): File | undefined {
  const part = content.find(block => block.type === "resource");
  if (!part) {
    if (label) throw new Error(`Invalid file output from ${label}: missing embedded resource`);
    return undefined;
  }
  const { resource } = part;
  const [bytes, type] = "text" in resource
    ? [new TextEncoder().encode(resource.text), "text/plain"]
    : [Uint8Array.from(atob(resource.blob), character => character.charCodeAt(0)), "application/octet-stream"];
  return new globalThis.File([bytes], baseName(nameIn(resource.uri)) ?? "", { type: resource.mimeType || type });
}
