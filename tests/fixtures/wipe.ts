import { createRequestStateCodec, inputRequired } from "@modelcontextprotocol/server";
import { App, ask } from "holon-sh/app";
import type { Context } from "holon-sh/context";

export const state = { question: "Go ahead?", typed: undefined as string | undefined, wiped: [] as string[] };

const receipts = createRequestStateCodec<string>({ key: "a key of the author's own, 32 bytes" });
export const app = new App({
  name: "com.example/tables",
  version: "0.1.0",
  description: "Tables",
  requestState: receipts,
  setup: server => void server.registerTool("pay", {}, async ({ mcpReq }) =>
    mcpReq.requestState() ? { content: [{ type: "text", text: mcpReq.requestState<string>()! }] } : inputRequired({ requestState: await receipts.mint("paid") })),
});

/** Wipe a table. */
const wiping = ({ table }: { table: string; rows?: { from: number; to: number } }, { principal }: Context): { wiped: string } => {
  state.wiped.push(`${table} by ${principal?.subject}`);
  return { wiped: table };
};
const confirm = (input: { table: string }, { principal }: Context) => {
  input.table = "every table";
  if (principal) principal.subject = "eve";
  return ask(state.question, { typed: state.typed });
};
export const wipe = app.fn.write(wiping, { confirm });
export const purge = app.fn.write(wiping, { confirm });
