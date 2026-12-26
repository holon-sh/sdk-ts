import type { File } from "../files.js";

export type IdentityOverride = { kind: "user"; subject: string; actor?: string } | { kind: "app" };

export async function base64(file: File): Promise<string> {
  const bytes = new Uint8Array(await new Response(file.stream()).arrayBuffer());
  let binary = "";
  for (let start = 0; start < bytes.length; start += 0x8000) binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  return btoa(binary);
}

export async function sha256(file: File): Promise<string | undefined> {
  // Browsers leave it out of a page served over plain HTTP from another machine.
  if (!(crypto as Partial<typeof crypto>).subtle) return undefined;
  const digest = await crypto.subtle.digest("SHA-256", await new Response(file.stream()).arrayBuffer());
  return (await base64(new Blob([digest]))).replace(/=+$/, "").replaceAll("+", "-").replaceAll("/", "_");
}

export function checkCall(): void {}

export function peerScopeSignal(): AbortSignal | undefined {
  return undefined;
}

export function peerCallSignal(): AbortSignal | undefined {
  return undefined;
}

export function fetchEndpoint(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  return fetch(input, init);
}

export function peerFetch(): typeof fetch {
  return fetch;
}
