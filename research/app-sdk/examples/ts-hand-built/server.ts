import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { addFunctions, read } from "holon-sh/app";
import { z } from "zod";

/** Greet someone by name. */
const greet = read(({ name }: { /** Who to greet. */ name: string }): { result: string } => ({ result: `Hello, ${name}!` }));
/** Says whether anything is open, or nothing when unknown. */
const status = (): string | undefined => undefined;


export default createMcpHandler(() => {
  const server = new McpServer({ name: "com.example/orders", version: "0.1.0", description: "The orders app" });
  addFunctions(import.meta, server, { greet, status });
  server.registerTool("raw", { description: "A tool written with the MCP SDK.", inputSchema: z.strictObject({ id: z.string().describe("An id.") }) }, ({ id }) => ({ content: [{ type: "text", text: id }] }));
  return server;
});
