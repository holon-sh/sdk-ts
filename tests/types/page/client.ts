import { bindApps, type ToolSession } from "holon-sh/runtime";

declare const session: ToolSession;
const mail = { tools: [{ name: "search", inputSchema: { type: "object" } }, { name: "sync", inputSchema: { type: "object" } }], tasks: { sync: true }, reads: { search: true } } as const;

const { hosted, remote, bare } = bindApps(
  { name: "page", version: "1" },
  { hosted: mail, remote: mail, bare: null },
  { hosted: { session }, remote: { endpoint: "https://example.com/mcp" }, bare: { endpoint: "https://example.com/mcp" } },
);
await hosted.search({ query: "invoices" });
await remote.search({ query: "invoices" });
await remote.tools.list();
await bare.tools.call({ name: "search", arguments: {} });
hosted.tools.prepare({ name: "search", arguments: { query: "invoices" } });

for await (const found of remote.search.watch({ query: "invoices" }, { signal: AbortSignal.timeout(1000) })) console.log(found);
await (await remote.sync.start({})).result();

// @ts-expect-error
await remote.search.start({ query: "invoices" });
// @ts-expect-error
hosted.search.watch({ query: "invoices" });
// @ts-expect-error
await hosted.sync.start({});
// @ts-expect-error
await hosted.serach({ query: "invoices" });
// @ts-expect-error
await remote.serach({ query: "invoices" });
// @ts-expect-error
await bare.search({ query: "invoices" });
// @ts-expect-error
await hosted.tools.list();
