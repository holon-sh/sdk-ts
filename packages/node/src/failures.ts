import { inspect } from "node:util";
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { ToolErrorResult } from "@modelcontextprotocol/server";

export const failure = (message: string): ToolErrorResult => ({ isError: true, content: [{ type: "text", text: message }] });

export const indented = (text: string): string =>
  text.slice(0, 4096).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`).replaceAll("\n", "\n  ");

/** Logs an error that a function did not mean, and returns what its caller hears of it. */
export function crashed(name: string, error: unknown): ProtocolError {
  const reference = crypto.randomUUID();
  console.error(`${name} failed (${reference})\n  ${indented(inspect(error))}`);
  return new ProtocolError(ProtocolErrorCode.InternalError, `${name} failed. The app's logs have the cause, under ${reference}.`);
}
