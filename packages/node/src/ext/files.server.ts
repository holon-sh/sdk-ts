// Server side of the MCP files extension (draft):
// https://github.com/modelcontextprotocol/experimental-ext-file-uploads/blob/main/specification/draft/file-uploads.md
import { CLIENT_CAPABILITIES_META_KEY, DEFAULT_MAX_REQUEST_BODY_SIZE } from "@modelcontextprotocol/server";
import type { CallToolResult, ClientCapabilities, ListToolsResult, ServerContext, ServerExtension } from "@modelcontextprotocol/server";
import { ToolError } from "../app.js";
import { EXTENSION, fileOf, type FileInput, type FileRules } from "./files.shared.js";
import type { File } from "./files.js";

const INLINE_BYTES = 2097152;
export const REQUEST_BYTES: number = DEFAULT_MAX_REQUEST_BODY_SIZE + Math.ceil(INLINE_BYTES / 3) * 4;
const RETURNED_BYTES = 524288;

function declares({ mcpReq }: ServerContext): boolean {
  const envelope: { [CLIENT_CAPABILITIES_META_KEY]?: ClientCapabilities } = mcpReq.envelope ?? {};
  const settings = envelope[CLIENT_CAPABILITIES_META_KEY]?.extensions?.[EXTENSION];
  return settings !== undefined && settings.revision == null;
}

export const takesFiles = (schema: unknown): boolean =>
  typeof schema === "object" && schema !== null && ("x-mcp-file" in schema || Object.values(schema).some(takesFiles));

export const filesExtension = (taking: ReadonlySet<string>): ServerExtension => ({
  id: EXTENSION,
  setup(ctx) {
    ctx.capability({ maxInlineBytes: INLINE_BYTES });
    ctx.use("tools/list", async (request, raw, next) => {
      const listed = await next(request, raw) as ListToolsResult;
      return declares(raw) ? listed : { ...listed, tools: listed.tools.filter(({ name }) => !taking.has(name)) };
    });
  },
});

function accepts(accept: string[], { name = "", mimeType }: FileInput): boolean {
  const type = mimeType.split(";")[0]!.trim().toLowerCase();
  return accept.map(rule => rule.toLowerCase()).some(rule =>
    rule.startsWith(".") ? name.toLowerCase().endsWith(rule) : rule.endsWith("/*") ? type.startsWith(rule.slice(0, -1)) : type === rule);
}

export function refusal(files: [FileInput, FileRules][]): string | undefined {
  const ids = new Set<string>();
  let inline = 0;
  for (const [file, { accept, maxSize = Infinity }] of files) {
    const { id, name = id, mimeType, size, data } = file;
    const label = JSON.stringify(name);
    if (ids.has(id)) return `two files have the id ${JSON.stringify(id)}`;
    ids.add(id);
    if (size > maxSize) return `${label} is ${size} bytes, over the limit of ${maxSize}`;
    if (accept && !accepts(accept, file)) return `${label} is ${mimeType}, not ${accept.join(" or ")}`;
    if (data === undefined && size > 0) return `${label} came without its data, and files are taken only inline, up to ${INLINE_BYTES} bytes in total`;
    const bytes = Buffer.from(data ?? "", "base64");
    if (bytes.toString("base64") !== (data ?? "")) return `the data of ${label} is not base64`;
    if (bytes.length !== size) return `the data of ${label} is ${bytes.length} bytes, not ${size}`;
    inline += size;
  }
  return inline > INLINE_BYTES ? `the files are ${inline} bytes in total, over the limit of ${INLINE_BYTES}` : undefined;
}

export const unread = (file: FileInput): File => fileOf(file, () => {
  throw new Error("confirm cannot read a file; it has only its name, type and size");
});

export const received = (file: FileInput): File => fileOf(file, () => new Blob([Buffer.from(file.data ?? "", "base64")]).stream());

export async function embedded(name: string, file: File): Promise<CallToolResult> {
  const { size } = file;
  if (size > RETURNED_BYTES) throw new ToolError(`${name} ran, but the file it returned is ${size} bytes, over the limit of ${RETURNED_BYTES}.`);
  const bytes = Buffer.from(await new Response(file.stream()).arrayBuffer());
  if (bytes.length !== size) throw new Error(`the file holds ${bytes.length} bytes, not its size of ${size}`);
  const label = file.name || "file";
  const mimeType = file.type || "application/octet-stream";
  return { content: [
    { type: "text", text: `${label} (${mimeType}, ${size} bytes)` },
    { type: "resource", resource: { uri: `file:///${encodeURIComponent(label)}`, mimeType, blob: bytes.toString("base64") } },
  ] };
}
