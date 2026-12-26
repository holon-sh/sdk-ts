// Server side of the MCP files extension (draft):
// https://github.com/modelcontextprotocol/experimental-ext-file-uploads/blob/main/specification/draft/file-uploads.md
import { CLIENT_CAPABILITIES_META_KEY } from "@modelcontextprotocol/server";
import type { CallToolResult, ClientCapabilities, JsonSchemaType, ListToolsResult, ServerContext, ServerExtension, Tool } from "@modelcontextprotocol/server";
import { EXTENSION, fileOf, type FileInput, type FileRules } from "./files.shared.js";
import type { File } from "../files.js";

function declares({ mcpReq }: ServerContext): boolean {
  const envelope: { [CLIENT_CAPABILITIES_META_KEY]?: ClientCapabilities } = mcpReq.envelope ?? {};
  const settings = envelope[CLIENT_CAPABILITIES_META_KEY]?.extensions?.[EXTENSION];
  return settings !== undefined && settings.revision == null;
}

function withoutFiles(tool: Tool): Tool[] {
  const { $defs = {}, ...root } = tool.inputSchema as JsonSchemaType;
  const named = ({ $ref = "" }: JsonSchemaType) => $defs[$ref.slice("#/$defs/".length)] as JsonSchemaType | undefined;

  function takesFile(schema: JsonSchemaType | boolean | undefined, seen = new Set<JsonSchemaType>()): boolean {
    if (typeof schema !== "object" || seen.has(schema)) return false;
    seen.add(schema);
    const { anyOf = [], items, properties = {} } = schema;
    return "x-mcp-file" in schema || [named(schema), ...anyOf, items, ...Object.values(properties)].some(part => takesFile(part, seen));
  }

  const fileless = (schemas: NonNullable<JsonSchemaType["properties"]> = {}) => Object.fromEntries(Object.entries(schemas).filter(([, schema]) => !takesFile(schema)));
  const defs = fileless($defs);
  const shapes = ((root.anyOf ?? [root]) as JsonSchemaType[]).map(shape => named(shape) ?? shape)
    .filter(({ properties, required = [] }) => !required.some(name => takesFile(properties?.[name])))
    .map(shape => ({ ...shape, properties: fileless(shape.properties) }));
  const inputSchema = { ...(root.anyOf ? { ...root, anyOf: shapes } : shapes[0]), ...(Object.keys(defs).length && { $defs: defs }) } as Tool["inputSchema"];
  return shapes.length ? [{ ...tool, inputSchema }] : [];
}

export const filesExtension = (taking: ReadonlyMap<string, number>): ServerExtension => ({
  id: EXTENSION,
  setup(ctx) {
    ctx.capability({ maxInlineBytes: Math.max(...taking.values()) });
    ctx.use("tools/list", async (request, raw, next) => {
      const listed = await next(request, raw) as ListToolsResult;
      return declares(raw) ? listed : { ...listed, tools: listed.tools.flatMap(tool => taking.has(tool.name) ? withoutFiles(tool) : tool) };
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
  for (const [file, { accept, maxSize }] of files) {
    const { id, name = id, mimeType, size, data } = file;
    const label = JSON.stringify(name);
    if (ids.has(id)) return `two files have the id ${JSON.stringify(id)}`;
    ids.add(id);
    if (size > maxSize) return `${label} is ${size} bytes, over the limit of ${maxSize}`;
    if (accept && !accepts(accept, file)) return `${label} is ${mimeType}, not ${accept.join(" or ")}`;
    if (data === undefined && size > 0) return `${label} came without its data, and files are taken only inline`;
    const bytes = Buffer.from(data ?? "", "base64");
    if (bytes.toString("base64") !== (data ?? "")) return `the data of ${label} is not base64`;
    if (bytes.length !== size) return `the data of ${label} is ${bytes.length} bytes, not ${size}`;
  }
}

export const unread = (file: FileInput): File => fileOf(file, () => {
  throw new Error("confirm cannot read a file; it has only its name, type and size");
});

export const received = (file: FileInput): File => fileOf(file, () => new Blob([Buffer.from(file.data ?? "", "base64")]).stream());

export async function embedded(file: File): Promise<CallToolResult> {
  const { size } = file;
  const bytes = Buffer.from(await new Response(file.stream()).arrayBuffer());
  if (bytes.length !== size) throw new Error(`the file holds ${bytes.length} bytes, not its size of ${size}`);
  const label = file.name || "file";
  const mimeType = file.type || "application/octet-stream";
  return { content: [
    { type: "text", text: `${label} (${mimeType}, ${size} bytes)` },
    { type: "resource", resource: { uri: `file:///${encodeURIComponent(label)}`, mimeType, blob: bytes.toString("base64") } },
  ] };
}
