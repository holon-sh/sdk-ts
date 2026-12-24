import { readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

/** App metadata read from `server.json` when omitted from `new App(...)`. */
export interface ServerDefaults {
  name?: string;
  version?: string;
  description?: string;
  title?: string;
  websiteUrl?: string;
}

const SERVER_FIELDS = ["name", "version", "description", "title", "websiteUrl"] as const;

export function extractServerDefaults(parsed: unknown): ServerDefaults | undefined {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const data = parsed as Record<string, unknown>;
  const defaults: ServerDefaults = {};
  for (const key of SERVER_FIELDS) {
    if (Object.hasOwn(data, key) && typeof data[key] === "string") defaults[key] = data[key];
  }
  return defaults;
}

export function readServerDefaults(file: string | undefined): ServerDefaults | undefined {
  if (!file || !isAbsolute(file)) return undefined;
  const dir = dirname(file);
  const candidates = [join(dir, "server.json"), ...(basename(dir) === "src" ? [join(dirname(dir), "server.json")] : [])];
  for (const candidate of candidates) {
    let raw: string;
    try {
      raw = readFileSync(candidate, "utf8");
    } catch {
      continue;
    }
    const defaults = extractServerDefaults(JSON.parse(raw));
    if (!defaults) throw new TypeError(`${candidate} must contain a JSON object`);
    return defaults;
  }
  return undefined;
}
