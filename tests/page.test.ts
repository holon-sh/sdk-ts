import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/server";
import { createPage } from "holon-sh/page";
import { connectClient, serve, temporary } from "./helpers.ts";

test("a page is the view a tool names: one HTML file of MCP Apps' type, found in its build's directory", async t => {
  const dist = temporary(t);
  mkdirSync(join(dist, "mcp"));
  writeFileSync(join(dist, "mcp", "index.html"), "<p>page</p>");
  const page = createPage(pathToFileURL(dist));
  const { endpoint } = await serve(t, () => {
    const server = new McpServer({ name: "app", version: "1.0.0" }, { extensions: [page] });
    server.registerTool("open", { description: "Opens the page", _meta: page.meta }, () => ({ content: [] }));
    return server;
  });
  // An MCP Apps host is an MCP client.
  const host = await connectClient(t, endpoint, { name: "host" });

  assert.deepEqual(host.getServerCapabilities()?.extensions, { "io.modelcontextprotocol/ui": {} });
  const { tools: [open] } = await host.listTools();
  const uri = (open!._meta as { ui: { resourceUri: string } }).ui.resourceUri;
  const [{ mimeType, text }] = (await host.readResource({ uri })).contents as Array<{ mimeType: string; text: string }>;
  assert.deepEqual([mimeType, text], ["text/html;profile=mcp-app", "<p>page</p>"]);
});
