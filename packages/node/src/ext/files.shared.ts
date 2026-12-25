import type { File } from "./files.js";

export const EXTENSION = "io.modelcontextprotocol/files";

export interface FileInput { id: string; name?: string; mimeType: string; size: number; digest?: { algorithm: "sha-256"; value: string }; data?: string }
export interface FileRules { accept?: string[]; maxSize?: number }

export const fileOf = ({ name, mimeType, size }: Pick<FileInput, "name" | "mimeType" | "size">, stream: File["stream"]): File =>
  ({ ...(name !== undefined && { name }), type: mimeType, size, stream });
