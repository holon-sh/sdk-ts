import type { FileInput } from "./files.shared.js";

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let start = 0; start < bytes.length; start += 0x8000) binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  return btoa(binary);
}

export async function encodeFile(file: Blob): Promise<Pick<FileInput, "digest" | "data">> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  // Browsers leave it out of a page served over plain HTTP from another machine.
  const value = (crypto as Partial<typeof crypto>).subtle
    ? toBase64(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))).replace(/=+$/, "").replaceAll("+", "-").replaceAll("/", "_")
    : undefined;
  return { digest: value ? { algorithm: "sha-256", value } : undefined, data: toBase64(bytes) || undefined };
}

export function checkCall(): void {}

export const peerAccess = (): {} => ({});

export function fetchEndpoint(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  return fetch(input, init);
}
