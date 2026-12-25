import type { File } from "./files.js";

export const EXTENSION = "io.modelcontextprotocol/files";

export interface FileInput { id: string; name?: string; mimeType: string; size: number; digest?: { algorithm: "sha-256"; value: string }; data?: string }
export interface FileRules { accept?: string[]; maxSize: number }

export function baseName(name: unknown): string | undefined {
  const base = typeof name === "string" ? name.split(/[/\\]/).pop() : "";
  return base && base !== "." && base !== ".." ? base : undefined;
}

export const fileOf = (file: Pick<FileInput, "name" | "mimeType" | "size">, stream: File["stream"]): File => {
  const name = baseName(file.name);
  return { ...(name !== undefined && { name }), type: file.mimeType, size: file.size, stream };
};
