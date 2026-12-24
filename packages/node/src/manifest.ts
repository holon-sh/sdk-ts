import { readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

const FIELDS = ["name", "version", "description", "title", "websiteUrl"] as const;

/** App metadata read from `server.json` when omitted from `new App(...)`. */
export type ServerDefaults = { [Field in (typeof FIELDS)[number]]?: string };

export function readServerDefaults(file: string): ServerDefaults | undefined {
  if (!isAbsolute(file)) return undefined;
  const dir = dirname(file);
  for (const each of basename(dir) === "src" ? [dir, dirname(dir)] : [dir]) {
    const path = join(each, "server.json");
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    const written: Record<string, unknown> = JSON.parse(text);
    if (typeof written !== "object" || written === null || Array.isArray(written)) throw new TypeError(`${path} must contain a JSON object`);
    return Object.fromEntries(FIELDS.filter(field => typeof written[field] === "string").map(field => [field, written[field]]));
  }
  return undefined;
}
