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
  if (!key.isWellFormed()) throw new Error("object key contains a lone UTF-16 surrogate, which is not JSON");
  if (typeof member === "string" && !member.isWellFormed()) throw new Error(`${key} contains a lone UTF-16 surrogate, which is not JSON`);
  if (typeof member === "number" && !Number.isFinite(member)) throw new Error(`${key} is ${member}, which is not JSON`);
  if (member === null && this[key] instanceof Date) throw new Error(`${key} is an invalid Date, which is not JSON`);
  if (typeof member === "function" || typeof member === "symbol") throw new Error(`${key} is a ${typeof member}, which is not JSON`);
  if (member === undefined && Array.isArray(this)) throw new Error(`${key} is undefined, which is not JSON`);
  if (isRecord(member)) {
    const proto: unknown = Object.getPrototypeOf(member);
    if (proto !== Object.prototype && proto !== null) throw new TypeError(`${key} is not a plain JSON object`);
  }
  return member;
}));

export const failure = (message: string, data?: Record<string, unknown>): ToolErrorResult =>
  ({ isError: true, content: [{ type: "text", text: message }], ...(data !== undefined && { structuredContent: data }) });

export const fnErrorData = (data?: Record<string, unknown>): Record<string, unknown> =>
  ({ type: FN_ERROR_PROBLEM, ...(data !== undefined && { structuredContent: data }) });

export const problemError = (outcome: Outcome): ProtocolError =>
  outcome.kind === "refusal" ? new ProtocolError(ProtocolErrorCode.InvalidParams, outcome.message, fnErrorData(outcome.data)) : outcome.error;

const indented = (text: string): string =>
  text.slice(0, 4096).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`).replaceAll("\n", "\n  ");

function activeTraceId(): string | undefined {
  const spanContext = trace.getActiveSpan()?.spanContext();
  return spanContext && isSpanContextValid(spanContext) ? spanContext.traceId : undefined;
}

function wireObject(value: unknown, label: string): Record<string, unknown> {
  const wired = isRecord(value) ? wire(value) : undefined;
  if (!isRecord(wired)) throw new TypeError(`${label} must be a JSON object`);
  return wired;
}

function optionalWireObject(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  try {
    const wired = wire(value);
    return isRecord(wired) ? wired : undefined;
  } catch {
    return undefined;
  }
}

export function safeInspect(value: unknown): string {
  try {
    return indented(inspect(value));
  } catch {
    return "<unprintable>";
  }
}

function errorSummary(value: unknown): string {
  try {
    if (value instanceof Error) {
      const name = typeof value.name === "string" && value.name ? value.name : "Error";
      const message = typeof value.message === "string" ? value.message : "";
      return indented(message ? `${name}: ${message}` : name);
    }
  } catch {}
  return safeInspect(value);
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string") throw new TypeError(`${label} must be a string`);
  return value;
}

function crashed(name: string, error: unknown, detail?: string): ProtocolError {
  const reference = activeTraceId() ?? crypto.randomUUID();
  console.error(`${name} failed (${reference})\n  ${detail !== undefined ? `${detail}\n  cause: ${safeInspect(error)}` : safeInspect(error)}`);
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

  try {
    if (error instanceof FnError) {
      const rawData = error.data;
      const data = rawData !== undefined ? wireObject(rawData, `${name}'s FnError data`) : undefined;
      return refuse(requireString(error.message, `${name}'s FnError message`), data, { cause: error.cause });
    }
    if (error instanceof CallError) {
      const message = requireString(error.message, `${name}'s CallError message`);
      const peer = `${requireString(error.app, `${name}'s CallError app`)}.${requireString(error.tool, `${name}'s CallError tool`)}`;
      return refuse(message, optionalWireObject(error.data), { peer });
    }
    if (ProtocolError.isInstance(error)) {
      const problem = readHolonProblem(error.data);
      if (problem) return refuse(requireString(error.message, `${name}'s ProtocolError message`), optionalWireObject(problem.data), { cause: error });
    }
    if (signal?.aborted && (error === signal.reason || (error instanceof Error && error.name === "AbortError"))) {
      return { kind: "aborted", error: new ProtocolError(ProtocolErrorCode.InternalError, `${name} was cancelled.`) };
    }
  } catch (broken) {
    return { kind: "crash", error: crashed(name, error, broken === error ? undefined : errorSummary(broken)) };
  }
  return { kind: "crash", error: crashed(name, error) };
}
