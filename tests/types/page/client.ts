import type { File } from "holon-sh";
import { bindApps, downloads, type ToolSession } from "holon-sh/runtime";

declare const session: ToolSession;
const mail = {
  tools: [{ name: "search", inputSchema: { type: "object" } }, { name: "sync", inputSchema: { type: "object" } }],
  tasks: { sync: true },
  reads: { search: true },
  events: [{ name: "arrived" }],
} as const;

const { hosted, remote, bare } = bindApps(
  { name: "page", version: "1" },
  { hosted: mail, remote: mail, bare: null },
  { hosted: { session }, remote: { endpoint: "https://example.com/mcp" }, bare: { endpoint: "https://example.com/mcp" } },
);
export const uploaded: File = new globalThis.File(["ok"], "ok.txt");
await hosted.search({ query: "invoices" });
await remote.search({ query: "invoices" });
await remote.tools.list();
const called = await bare.tools.call({ name: "search", arguments: {} });
export const downloaded: File[] = called.resultType === "complete" ? downloads(called) : [];
hosted.tools.prepare({ name: "search", arguments: { query: "invoices" } });

for await (const found of remote.search.watch({ query: "invoices" }, { signal: AbortSignal.timeout(1000) })) console.log(found);
await (await remote.sync.start({})).result();
const since = await remote.arrived.now({});
for await (const event of remote.arrived.subscribe({}, { since })) console.log(event.cursor);

// @ts-expect-error
await remote.search.start({ query: "invoices" });
// @ts-expect-error
hosted.search.watch({ query: "invoices" });
// @ts-expect-error
await hosted.sync.start({});
// @ts-expect-error
await bare.search({ query: "invoices" });
// @ts-expect-error
await hosted.tools.list();
