// Server side of the MCP files extension (draft):
// https://github.com/modelcontextprotocol/experimental-ext-file-uploads/blob/main/specification/draft/file-uploads.md
import { createHash } from "node:crypto";
import { CLIENT_CAPABILITIES_META_KEY } from "@modelcontextprotocol/server";
import type { CallToolResult, ClientCapabilities, JsonSchemaType, ListToolsResult, Server, ServerContext, ServerExtension, Tool } from "@modelcontextprotocol/server";
import { baseName, EXTENSION, fileOf, type FileInput, type FileRules } from "./files.shared.js";
import type { File } from "./files.js";

function declares(server: Server, { mcpReq }: ServerContext): boolean {
  const envelope: { [CLIENT_CAPABILITIES_META_KEY]?: ClientCapabilities } | undefined = mcpReq.envelope;
  const settings = ((server.getNegotiatedProtocolVersion() ?? "") < "2026-07-28"
    ? server.getClientCapabilities()
    : envelope?.[CLIENT_CAPABILITIES_META_KEY])?.extensions?.[EXTENSION];
  return typeof settings === "object" && settings !== null && !Array.isArray(settings) && settings.revision == null;
}

type Schema = JsonSchemaType | boolean;
const defName = (ref: unknown) => (typeof ref === "string" && ref.startsWith("#/$defs/") ? ref.slice("#/$defs/".length) : undefined);

function stripFiles(tool: Tool): Tool[] {
  const { $defs = {}, ...root } = tool.inputSchema as JsonSchemaType;
  const alive = new Set<string>();

  function strip(schema: Schema): Schema | undefined {
    if (typeof schema === "boolean") return schema || undefined;
    if ("x-mcp-file" in schema) return undefined;
    const ref = defName(schema.$ref);
    if (ref && Object.hasOwn($defs, ref)) return alive.has(ref) ? schema : undefined;
    if (schema.anyOf) {
      const { anyOf, ...rest } = schema;
      const kept = anyOf.map(strip).filter(branch => branch !== undefined);
      return !kept.length ? undefined : kept.length === 1 && typeof kept[0] === "object" ? { ...rest, ...kept[0] } : { ...rest, anyOf: kept };
    }
    if (schema.allOf) {
      const { allOf, ...rest } = schema;
      const kept = allOf.map(strip).filter(branch => branch !== undefined);
      return kept.length < allOf.length ? undefined : { ...rest, allOf: kept };
    }
    if (typeof schema.items === "object") {
      const { items, ...rest } = schema;
      const kept = strip(items);
      return kept !== undefined ? { ...rest, items: kept } : (schema.minItems ?? 0) > 0 ? undefined : { ...rest, maxItems: 0 };
    }
    if (schema.properties !== undefined || typeof schema.additionalProperties === "object") {
      const extra = typeof schema.additionalProperties === "object" ? strip(schema.additionalProperties) ?? false : schema.additionalProperties;
      const properties: Record<string, Schema> | undefined = schema.properties && {};
      if (properties) for (const [name, prop] of Object.entries(schema.properties!)) {
        const kept = typeof prop === "object" ? strip(prop) : prop;
        if (kept !== undefined) properties[name] = kept;
      }
      if (schema.required?.some(name => (schema.properties && Object.hasOwn(schema.properties, name) ? !Object.hasOwn(properties!, name) : extra === false))) return undefined;
      return { ...schema, ...(properties && { properties }), ...(extra !== undefined && { additionalProperties: extra }) };
    }
    return schema;
  }

  while (Object.entries($defs).filter(([name, def]) => !alive.has(name) && strip(def) !== undefined && alive.add(name)).length) {}
  const defs: Record<string, Schema> = Object.create(null);
  for (const name of alive) defs[name] = strip($defs[name]!)!;
  const initial = strip(root);
  if (typeof initial !== "object") return [];
  let stripped: JsonSchemaType = initial;
  for (let name: string | undefined, target: Schema | undefined; (name = defName(stripped.$ref)) && typeof (target = defs[name]) === "object";) {
    const { $ref: _, ...rest } = stripped;
    stripped = { ...rest, ...target };
  }
  const used: Record<string, Schema> = {};
  const collect = (node: unknown): void => {
    if (typeof node !== "object" || node === null) return;
    const name = Array.isArray(node) ? undefined : defName((node as JsonSchemaType).$ref);
    if (name && defs[name] !== undefined && !Object.hasOwn(used, name)) collect(used[name] = defs[name]);
    for (const value of Object.values(node)) collect(value);
  };
  collect(stripped);
  return [{ ...tool, inputSchema: { type: "object", ...stripped, ...(Object.keys(used).length && { $defs: used }) } as Tool["inputSchema"] }];
}

export const filesExtension = (taking: ReadonlyMap<string, number>): ServerExtension => ({
  id: EXTENSION,
  setup(ctx) {
    ctx.capability({ maxInlineBytes: Math.max(...taking.values()) });
    ctx.use("tools/list", async (request, raw, next) => {
      const listed = await next(request, raw) as ListToolsResult;
      return declares(ctx.mcp.server, raw) ? listed : { ...listed, tools: listed.tools.flatMap(tool => taking.has(tool.name) ? stripFiles(tool) : tool) };
    });
  },
});

const mediaType = (value: string) => value.split(";")[0]!.trim().toLowerCase();

function accepts(accept: string[], { name = "", mimeType }: FileInput): boolean {
  const type = mediaType(mimeType);
  return accept.some(rule => {
    if (rule.startsWith(".")) return name.toLowerCase().endsWith(rule.toLowerCase());
    const expected = mediaType(rule);
    return expected.endsWith("/*") ? type.startsWith(expected.slice(0, -1)) : type === expected;
  });
}

export function refusal(files: [FileInput, FileRules][]): string | undefined {
  const ids = new Set<string>();
  for (const [file, { accept, maxSize }] of files) {
    const { id, name = id, mimeType, size, digest, data } = file;
    const label = JSON.stringify(name);
    if (ids.has(id)) return `two files have the id ${JSON.stringify(id)}`;
    ids.add(id);
    if (size > maxSize) return `${label} is ${size} bytes, over the limit of ${maxSize}`;
    if (accept && !accepts(accept, file)) return `${label} is ${mimeType}, not ${accept.join(" or ")}`;
    if (data === undefined && size > 0) return `${label} came without its data, and files are taken only inline`;
    const bytes = Buffer.from(data ?? "", "base64");
    if (bytes.toString("base64") !== (data ?? "")) return `the data of ${label} is not base64`;
    if (bytes.length !== size) return `the data of ${label} is ${bytes.length} bytes, not ${size}`;
    if (digest && digest.algorithm !== "sha-256") return `the digest of ${label} uses ${JSON.stringify(digest.algorithm)}, not "sha-256"`;
    if (digest && createHash("sha256").update(bytes).digest("base64url") !== digest.value) return `the digest of ${label} does not match its data`;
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
  const label = baseName(file.name) ?? "file";
  const mimeType = file.type || "application/octet-stream";
  return { content: [
    { type: "text", text: `${label} (${mimeType}, ${size} bytes)` },
    { type: "resource", resource: { uri: `file:///${encodeURIComponent(label)}`, mimeType, blob: bytes.toString("base64") } },
  ] };
}
