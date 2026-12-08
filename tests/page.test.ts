import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { createPage } from "holon-sh/page";
import { serve, temporary } from "./helpers.ts";

test("a page is the view a tool names: one HTML file of MCP Apps' type", async t => {
  const file = join(temporary(t), "index.html");
  writeFileSync(file, "<p>page</p>");
  const page = createPage(pathToFileURL(file));
  const { endpoint } = await serve(t, () => {
    const server = new McpServer({ name: "app", version: "1.0.0" }, { extensions: [page] });
    server.registerTool("open", { description: "Opens the page", _meta: page.meta }, () => ({ content: [] }));
    return server;
  });
  // An MCP Apps host is an MCP client.
  const host = new Client({ name: "host", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
  await host.connect(new StreamableHTTPClientTransport(new URL(endpoint)));
  t.after(() => host.close());

  assert.deepEqual(host.getServerCapabilities()?.extensions, { "io.modelcontextprotocol/ui": {} });
  const { tools: [open] } = await host.listTools();
  const uri = (open!._meta as { ui: { resourceUri: string } }).ui.resourceUri;
  const [{ mimeType, text }] = (await host.readResource({ uri })).contents as Array<{ mimeType: string; text: string }>;
  assert.deepEqual([mimeType, text], ["text/html;profile=mcp-app", "<p>page</p>"]);
});
