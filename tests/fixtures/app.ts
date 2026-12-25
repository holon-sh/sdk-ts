import { setTimeout as sleep } from "node:timers/promises";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { z } from "zod";

const events = new EventsExtension();
events.registerEvent("ticked", { emitOnly: true, inputSchema: z.object({}), payloadSchema: z.object({}) });

export default createMcpHandler(() => {
  const server = new McpServer({ name: "app", version: "1.0.0" }, { extensions: [events] });
  // A call that is in flight when its server is told to stop.
  server.registerTool("stop", { inputSchema: z.object({}) }, async () => {
    process.kill(process.pid, "SIGTERM");
    await sleep(100);
    return { content: [{ type: "text", text: "stopped" }] };
  });
  return server;
});

export const frontend = new URL("./web/", import.meta.url);

// Work that would keep the process alive after its server closes.
setInterval(() => {}, 1000);
