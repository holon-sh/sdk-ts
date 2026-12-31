import { inspect } from "node:util";
import { isSpanContextValid, trace } from "@opentelemetry/api";
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { ToolErrorResult } from "@modelcontextprotocol/server";
import { CallError, FN_ERROR_PROBLEM, FnError, isRecord, readHolonProblem } from "./protocol.js";

export type Outcome =
  | { readonly kind: "refusal"; readonly message: string; readonly data?: Record<string, unknown> }
  | { readonly kind: "aborted"; readonly error: ProtocolError }
  | { readonly kind: "crash"; readonly error: ProtocolError };

export const wire = (value: unknown): unknown => JSON.parse(JSON.stringify(value, function (this: Record<string, unknown>, key, member) {
  if (typeof member === "number" && !Number.isFinite(member)) throw new Error(`${key} is ${member}, which is not JSON`);
  if (member === null && this[key] instanceof Date) throw new Error(`${key} is an invalid Date, which is not JSON`);
  if (member === undefined && Array.isArray(this)) throw new Error(`${key} is undefined, which is not JSON`);
  return member;
}));

export const failure = (message: string, data?: Record<string, unknown>): ToolErrorResult =>
  ({ isError: true, content: [{ type: "text", text: message }], ...(data !== undefined && { structuredContent: data }) });

export const fnErrorData = (data?: Record<string, unknown>): Record<string, unknown> =>
  ({ type: FN_ERROR_PROBLEM, ...(data !== undefined && { structuredContent: data }) });

export const problemError = (outcome: Outcome): ProtocolError =>
  outcome.kind === "refusal" ? new ProtocolError(ProtocolErrorCode.InvalidParams, outcome.message, fnErrorData(outcome.data)) : outcome.error;

export const indented = (text: string): string =>
  text.slice(0, 4096).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`).replaceAll("\n", "\n  ");

function activeTraceId(): string | undefined {
  const spanContext = trace.getActiveSpan()?.spanContext();
  return spanContext && isSpanContextValid(spanContext) ? spanContext.traceId : undefined;
}

function wireObject(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError(`${label} must be a JSON object`);
  const wired = wire(value);
  if (!isRecord(wired)) throw new TypeError(`${label} must be a JSON object`);
  return wired;
}

function optionalWireObject(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  try {
    return wireObject(value, "");
  } catch {
    return undefined;
  }
}

function safeInspect(value: unknown): string {
  try {
    return indented(inspect(value));
  } catch {
    return "<unprintable>";
  }
}

function crashed(name: string, error: unknown): ProtocolError {
  const reference = activeTraceId() ?? crypto.randomUUID();
  console.error(`${name} failed (${reference})\n  ${safeInspect(error)}`);
  return new ProtocolError(ProtocolErrorCode.InternalError, `${name} failed. The app's logs have the cause, under ${reference}.`);
}

/** Classifies a thrown error at a server boundary into a refusal, a causal abort, or a logged crash. */
export function classify(name: string, error: unknown, signal?: AbortSignal): Outcome {
  const refuse = (message: string, data: Record<string, unknown> | undefined, { peer, cause }: { peer?: string; cause?: unknown }): Outcome => {
    const traceId = activeTraceId();
    const tags = [peer && `peer=${peer}`, traceId && `trace_id=${traceId}`].filter(Boolean).join(" ");
    const head = `${name} refused${tags ? ` (${tags})` : ""}: ${indented(message)}`;
    console.warn(cause === undefined ? head : `${head}\n  cause: ${safeInspect(cause)}`);
    return { kind: "refusal", message, data };
  };

  if (error instanceof FnError) {
    let data: Record<string, unknown> | undefined;
    if (error.data !== undefined) {
      try {
        data = wireObject(error.data, `${name}'s FnError data`);
      } catch (invalid) {
        return { kind: "crash", error: crashed(name, new Error(invalid instanceof Error ? invalid.message : String(invalid), { cause: error })) };
      }
    }
    return refuse(error.message, data, { cause: error.cause });
  }
  if (error instanceof CallError) {
    return refuse(error.message, optionalWireObject(error.data), { peer: `${error.app}.${error.tool}` });
  }
  const problem = ProtocolError.isInstance(error) ? readHolonProblem(error.data) : undefined;
  if (problem) {
    return refuse((error as ProtocolError).message, optionalWireObject(problem.data), { cause: error });
  }
  if (signal?.aborted && (error === signal.reason || (error instanceof Error && error.name === "AbortError"))) {
    return { kind: "aborted", error: new ProtocolError(ProtocolErrorCode.InternalError, `${name} was cancelled.`) };
  }
  return { kind: "crash", error: crashed(name, error) };
}
