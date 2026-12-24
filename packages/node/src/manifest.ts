import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

const FIELDS = ["name", "version", "description", "title", "websiteUrl"] as const;

/** App metadata read from `server.json` when omitted from `new App(...)`. */
export type ServerDefaults = { [Field in (typeof FIELDS)[number]]?: string };

export function readServerDefaults(file: string): ServerDefaults | undefined {
  if (!isAbsolute(file)) return undefined;
  let directory = dirname(file);
  while (!existsSync(join(directory, "server.json"))) {
    if (dirname(directory) === directory) return undefined;
    directory = dirname(directory);
  }
  const path = join(directory, "server.json");
  const written: Record<string, unknown> = JSON.parse(readFileSync(path, "utf8"));
  if (typeof written !== "object" || written === null || Array.isArray(written)) throw new TypeError(`${path} must contain a JSON object`);
  return Object.fromEntries(FIELDS.filter(field => typeof written[field] === "string").map(field => [field, written[field]]));
}
