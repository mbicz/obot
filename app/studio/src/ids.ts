/**
 * `crypto.randomUUID` and `crypto.subtle` exist only in a secure context. The
 * LAN demo is plain HTTP (`http://192.168.x.x:5174`), where both are undefined.
 * `getRandomValues` is part of `Crypto` and works there, so ids and the REST
 * fallback keep working off localhost.
 */
export function randomId(prefix: string, bytes = 16): string {
  const buffer = new Uint8Array(bytes);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(buffer);
  else for (let index = 0; index < bytes; index++) buffer[index] = Math.floor(Math.random() * 256);
  return `${prefix}_${[...buffer].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export function hasSubtleCrypto(): boolean {
  return Boolean(globalThis.crypto?.subtle);
}
