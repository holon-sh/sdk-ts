import type { File } from "./files.js";

export type IdentityOverride = { kind: "user"; subject: string; actor?: string } | { kind: "app" };

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let start = 0; start < bytes.length; start += 0x8000) binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  return btoa(binary);
}

export async function encodeFile(file: File): Promise<{ data?: string; digest?: string }> {
  const buffer = await new Response(file.stream()).arrayBuffer();
  // Browsers leave it out of a page served over plain HTTP from another machine.
  const subtle = (crypto as Partial<typeof crypto>).subtle;
  const digest = subtle ? toBase64(new Uint8Array(await subtle.digest("SHA-256", buffer))).replace(/=+$/, "").replaceAll("+", "-").replaceAll("/", "_") : undefined;
  return {
    ...(digest !== undefined && { digest }),
    ...(buffer.byteLength > 0 && { data: toBase64(new Uint8Array(buffer)) }),
  };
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
