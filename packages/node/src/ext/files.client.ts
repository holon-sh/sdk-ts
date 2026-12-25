// Client side of the MCP files extension (draft):
// https://github.com/modelcontextprotocol/experimental-ext-file-uploads/blob/main/specification/draft/file-uploads.md
import { ProtocolError, type CallToolResult, type ClientExtension } from "@modelcontextprotocol/client";
import { base64, sha256 } from "#platform";
import { EXTENSION, fileOf, type FileInput } from "./files.shared.js";
import type { File } from "./files.js";
import type { Connection } from "../link.js";
import type { CallOptions } from "../protocol.js";

/** Client extension for the MCP files extension: advertises that files are sent and taken inline. */
export const filesExtension: ClientExtension = {
  id: EXTENSION,
  setup: ctx => ctx.capability({}),
};

type Json = Record<string, unknown>;

type Settings = Json | "deferred";

const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isPlain = (value: unknown): value is Json => isObject(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const present = (value: unknown): Json | undefined => isObject(value) ? Object.fromEntries(Object.entries(value).filter(([, member]) => member !== null)) : undefined;
const isFile = (value: unknown): value is File => isObject(value) && typeof value.stream === "function";
const quoted = (name: string | undefined) => name === undefined ? "a file" : JSON.stringify(name);

function refuse(reason: string): never {
  throw new Error(reason);
}

async function discoverSettings(connection: Connection, options?: CallOptions): Promise<Settings | undefined> {
  options?.signal?.throwIfAborted();
  try {
    const advertised = (await connection.capabilities(options))?.extensions?.[EXTENSION];
    return isObject(advertised) && advertised.revision == null ? advertised : undefined;
  } catch (error) {
    if (ProtocolError.isInstance(error) && (error.code === 1001 || error.code === 1002)) return "deferred";
    throw error;
  }
}

function contains(value: unknown): boolean {
  if (isFile(value)) return true;
  if (Array.isArray(value)) return value.some(contains);
  return isPlain(value) && Object.values(value).some(contains);
}

const resolve = (root: unknown, ref: string) => ref.slice(1).split("/").slice(1)
  .reduce<unknown>((node, token) => node === null || typeof node !== "object" ? undefined : (node as Json)[decodeURIComponent(token).replaceAll("~1", "/").replaceAll("~0", "~")], root);

function expand(schemas: unknown[], root: unknown): Json[] {
  const seen = new Set<Json>();
  // A stack of its own, because a long chain of references would overflow the call stack.
  const pending = schemas.toReversed();
  while (pending.length) {
    const schema = pending.pop();
    if (!isObject(schema) || seen.has(schema)) continue;
    seen.add(schema);
    const target = typeof schema.$ref === "string" && schema.$ref.startsWith("#") ? resolve(root, schema.$ref) : undefined;
    // Pushed in reverse, so the reference and then the alternatives are visited in their order.
    for (const child of [target, ...list(schema.anyOf), ...list(schema.oneOf), ...list(schema.allOf)].reverse()) pending.push(child);
  }
  return [...seen];
}

interface Found { file: File; schema: Json; input: FileInput }

function replace(value: unknown, schemas: unknown[], root: unknown, path: string, found: Found[], label: string): unknown {
  if (isFile(value)) {
    const schema = expand(schemas, root).find(schema => "x-mcp-file" in schema);
    if (!schema) throw new Error(`${label}: the file at ${path || "/"} is not a file argument of the tool; the tool was not called.`);
    const name = baseName(value.name);
    const input: FileInput = { id: crypto.randomUUID(), ...(name !== undefined && { name }), mimeType: value.type || "application/octet-stream", size: value.size };
    found.push({ file: value, schema, input });
    return input;
  }
  if (Array.isArray(value)) {
    const all = expand(schemas, root);
    return value.map((item, index) => replace(item, all.map(schema => index < list(schema.prefixItems).length ? list(schema.prefixItems)[index] : schema.items), root, `${path}/${index}`, found, label));
  }
  if (!isPlain(value)) return value;
  const all = expand(schemas, root);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    const children: unknown[] = [];
    for (const schema of all) {
      let matched = false;
      if (isObject(schema.properties) && Object.hasOwn(schema.properties, key)) {
        children.push(schema.properties[key]);
        matched = true;
      }
      if (isObject(schema.patternProperties)) {
        for (const [pattern, sub] of Object.entries(schema.patternProperties)) {
          try {
            if (new RegExp(pattern).test(key)) {
              children.push(sub);
              matched = true;
            }
          } catch {}
        }
      }
      if (!matched && isObject(schema.additionalProperties)) {
        children.push(schema.additionalProperties);
      }
    }
    return [key, replace(item, children, root, `${path}/${key}`, found, label)];
  }));
}

function baseName(name: unknown): string | undefined {
  const base = typeof name === "string" ? name.split(/[/\\]/).pop() : "";
  return base && base !== "." && base !== ".." ? base : undefined;
}

type DeferredFiles = () => Promise<DeferredFiles | undefined>;

export async function prepare(args: Json | undefined, { label, connection, schema, options }: { label: string; connection: Connection | undefined; schema: (connection: Connection) => Promise<unknown>; options?: CallOptions }): Promise<{ arguments: Json | undefined; finish?: DeferredFiles }> {
  if (!contains(args)) return { arguments: args };
  if (!connection) throw new Error(`${label}: file arguments need an endpoint binding; the tool was not called.`);
  const discover = async () => await discoverSettings(connection, options) ?? refuse(`${label}: the server does not accept files; the tool was not called.`);
  const server = await discover();
  const root = await schema(connection);
  const found: Found[] = [];
  const replaced = replace(args, [root], root, "", found, label) as Json;
  await Promise.all(found.map(async ({ file, schema, input }) => {
    const descriptor = present(schema["x-mcp-file"]) ?? {};
    if (typeof descriptor.maxSize === "number" && input.size > descriptor.maxSize) throw new Error(`${label}: ${quoted(input.name)} is ${input.size} bytes, over the tool's limit of ${descriptor.maxSize}; the tool was not called.`);
    if (list(schema.required).includes("digest")) input.digest = { algorithm: "sha-256", value: await sha256(file) };
  }));
  const encodeInline = async (advertised: Settings): Promise<DeferredFiles | undefined> => {
    if (advertised === "deferred") return async () => encodeInline(await discover());
    let budget = typeof advertised.maxInlineBytes === "number" && Number.isSafeInteger(advertised.maxInlineBytes) && advertised.maxInlineBytes > 0 ? advertised.maxInlineBytes : 0;
    for (const { file, input } of found.toSorted((a, b) => a.input.size - b.input.size)) {
      if (input.size === 0) continue;
      if (input.size > budget) throw new Error(`${label}: ${quoted(input.name)} is ${input.size} bytes, and the server takes only ${budget} more inline; the tool was not called.`);
      budget -= input.size;
      input.data = await base64(file);
    }
  };
  return { arguments: replaced, finish: await encodeInline(server) };
}

function nameIn(uri: string): string | undefined {
  try { return baseName(decodeURIComponent(new URL(uri).pathname.split("/").pop()!)); } catch { return undefined; }
}

function embedded(part: CallToolResult["content"][number]): File[] {
  if (part.type !== "resource" || !("blob" in part.resource)) return [];
  const { uri, mimeType = "application/octet-stream", blob } = part.resource;
  const bytes = Uint8Array.from(atob(blob), character => character.charCodeAt(0));
  return [fileOf({ name: nameIn(uri), mimeType, size: bytes.length }, () => new Blob([bytes]).stream())];
}

export function downloads<R extends Pick<CallToolResult, "content">>(result: R): R & { downloads?: File[] } {
  const files = result.content?.flatMap(embedded);
  return files?.length ? { ...result, downloads: files } : result;
}
