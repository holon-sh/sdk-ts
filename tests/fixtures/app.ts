import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { z } from "zod";

const events = new EventsExtension();
events.registerEvent("ticked", { emitOnly: true, inputSchema: z.object({}), payloadSchema: z.object({}) });

export default createMcpHandler(() => new McpServer({ name: "app", version: "1.0.0" }, { extensions: [events] }));

export const frontend = new URL("./web/", import.meta.url);

// Work that would keep the process alive after its server closes, and a rejection that would end it before.
setInterval(() => {}, 1000);
void Promise.reject(new Error("nobody awaits this"));
