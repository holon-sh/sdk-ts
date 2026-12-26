// Client side of the MCP files extension (draft):
// https://github.com/modelcontextprotocol/experimental-ext-file-uploads/blob/main/specification/draft/file-uploads.md
import { ProtocolError, type ClientExtension } from "@modelcontextprotocol/client";
import { encodeFile } from "#platform";
import { baseName, EXTENSION, type FileInput } from "./files.shared.js";
import type { File } from "./files.js";
import type { Connection } from "../link.js";
import type { CallOptions } from "../protocol.js";

/** Client extension for the MCP files extension: advertises that files are sent and taken inline. */
export const filesExtension: ClientExtension = {
  id: EXTENSION,
  setup: ctx => ctx.capability({}),
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isFile = (value: unknown): value is File =>
  isObject(value) && typeof value.stream === "function" && typeof value.type === "string" && typeof value.size === "number";

/** Writes arguments as JSON, which finds the files they hold, with a text of its own in the place of each file. */
export function written(args: unknown): { json: string; files: Map<string, File> } {
  const files = new Map<string, File>();
  const mark = crypto.getRandomValues(new Uint32Array(4)).join("-");
  const json = JSON.stringify(args, function (this: Record<string, unknown>, key: string, value: unknown) {
    const raw = this[key];
    const file = isFile(raw) ? raw : isFile(value) ? value : undefined;
    if (!file) return value;
    const place = `${mark}:${files.size}`;
    files.set(place, file);
    return place;
  });
  return { json, files };
}

/**
 * Returns arguments with their files, and whether those have their bytes. They go without while Holon's gateway still
 * wants an account connected or an app allowed (codes 1001 and 1002), because it asks the person only in answer to a tool call.
 */
export async function inlined(args: Record<string, unknown> | undefined, { label, connection, options }: { label: string; connection: Connection | undefined; options: CallOptions }): Promise<{ args: Record<string, unknown> | undefined; ready: boolean }> {
  const { json, files } = written(args);
  if (!files.size) return { args, ready: true };
  const refuse = (reason: string): never => { throw new Error(`${label}: ${reason}; the tool was not called.`); };
  if (!connection) return refuse("file arguments need an endpoint binding");
  for (const { size } of files.values()) {
    if (!Number.isSafeInteger(size) || size < 0) return refuse(`a file has an invalid size (${size})`);
  }
  let ready = true;
  try {
    const settings = (await connection.client.discover(options)).capabilities.extensions?.[EXTENSION];
    if (!isObject(settings) || settings.revision != null) return refuse("the server does not accept files");
    const most = typeof settings.maxInlineBytes === "number" ? settings.maxInlineBytes : 0;
    const total = [...files.values()].reduce((sum, { size }) => sum + size, 0);
    if (total > most) return refuse(`its files are ${total} bytes, over the ${most} that the server takes`);
  } catch (error) {
    if (!ProtocolError.isInstance(error) || (error.code !== 1001 && error.code !== 1002)) throw error;
    ready = false;
  }
  const sent = new Map<unknown, FileInput>();
  for (const [place, file] of files) {
    const name = baseName(file.name);
    const { data, digest } = ready ? await encodeFile(file) : {};
    sent.set(place, {
      id: `file-${sent.size + 1}`,
      ...(name !== undefined && { name }),
      mimeType: file.type || "application/octet-stream",
      size: file.size,
      ...(digest !== undefined && { digest: { algorithm: "sha-256", value: digest } }),
      ...(data !== undefined && { data }),
    });
  }
  return { args: JSON.parse(json, (_key, value: unknown) => sent.get(value) ?? value) as Record<string, unknown>, ready };
}
