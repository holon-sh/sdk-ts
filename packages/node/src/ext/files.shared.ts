import type { File } from "../files.js";

export const EXTENSION = "io.modelcontextprotocol/files";

export interface FileInput { id: string; name?: string; mimeType: string; size: number; digest?: { algorithm: "sha-256"; value: string }; data?: string }
export interface FileRules { accept?: string[]; maxSize: number }

/** A file's name without its folders and Windows drives, so that it is safe to save under. */
export const baseName = (name = ""): string | undefined => name.replace(/^(.*[/\\])?([A-Za-z]:)*(\.\.?$)?/su, "") || undefined;

export const fileOf = ({ name: given, mimeType, size }: Pick<FileInput, "name" | "mimeType" | "size">, stream: File["stream"]): File => {
  const name = baseName(given);
  return { ...(name !== undefined && { name }), type: mimeType, size, stream };
};
