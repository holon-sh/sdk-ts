// Client side of the MCP files extension (draft):
// https://github.com/modelcontextprotocol/experimental-ext-file-uploads/blob/main/specification/draft/file-uploads.md
import { isInputRequiredResult, ProtocolError, type ClientExtension, type InputRequiredResult, type InputResponses } from "@modelcontextprotocol/client";
import { base64, sha256 } from "#platform";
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
const isFile = (value: unknown): value is File => isObject(value) && typeof value.stream === "function";

/** Writes arguments as JSON, which finds the files they hold, with a text of its own in the place of each file. */
export function written(args: unknown): { json: string; files: Map<string, File> } {
  const files = new Map<string, File>();
  const mark = crypto.getRandomValues(new Uint32Array(4)).join("-");
  const json = JSON.stringify(args, (_key, value: unknown) => {
    if (!isFile(value)) return value;
    const place = `${mark}:${files.size}`;
    files.set(place, value);
    return place;
  });
  return { json, files };
}

/** Returns arguments with the bytes of their files, once the server says that it takes them. */
export async function inlined(args: Record<string, unknown> | undefined, { app, tool, connection, options }: { app: string; tool: string; connection: Connection | undefined; options: CallOptions }): Promise<Record<string, unknown> | undefined> {
  const { json, files } = written(args);
  if (!files.size) return args;
  const refuse = (reason: string): never => { throw new Error(`${app}.${tool}: ${reason}; the tool was not called.`); };
  if (!connection) return refuse("file arguments need an endpoint binding");
  // A gateway that reads the tool's name asks here for the approvals its call needs.
  const { capabilities } = await connection.client.request({ method: "server/discover", params: { _meta: { "sh.holon/tool": tool } } }, options);
  const settings = capabilities.extensions?.[EXTENSION];
  if (!isObject(settings) || settings.revision != null) return refuse("the server does not accept files");
  const most = typeof settings.maxInlineBytes === "number" ? settings.maxInlineBytes : 0;
  const total = [...files.values()].reduce((sum, { size }) => sum + size, 0);
  if (total > most) return refuse(`its files are ${total} bytes, over the ${most} that the server takes`);
  const sent = new Map<unknown, FileInput>();
  for (const [place, file] of files) {
    const name = baseName(file.name), digest = await sha256(file);
    sent.set(place, {
      id: `file-${sent.size + 1}`,
      ...(name !== undefined && { name }),
      mimeType: file.type || "application/octet-stream",
      size: file.size,
      ...(digest !== undefined && { digest: { algorithm: "sha-256", value: digest } }),
      ...(file.size > 0 && { data: await base64(file) }),
    });
  }
  return JSON.parse(json, (_key, value: unknown) => sent.get(value) ?? value) as Record<string, unknown>;
}

/** Returns what a server asks before it says which files it takes, such as an approval, unless it was answered already. */
export function asked(error: unknown, answered: InputResponses = {}): InputRequiredResult | undefined {
  if (!ProtocolError.isInstance(error) || !isInputRequiredResult(error.data)) return undefined;
  return Object.keys(error.data.inputRequests ?? {}).some(key => Object.hasOwn(answered, key)) ? undefined : error.data;
}
