import { bindApps, type ToolSession } from "holon-sh/runtime";

declare const session: ToolSession;
const mail = { tools: [{ name: "search", inputSchema: { type: "object" } }] } as const;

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

// @ts-expect-error
await hosted.serach({ query: "invoices" });
// @ts-expect-error
await remote.serach({ query: "invoices" });
// @ts-expect-error
await bare.search({ query: "invoices" });
// @ts-expect-error
await hosted.tools.list();
