/**
 * `crypto.randomUUID()` exists only in a secure context: HTTPS, or http://localhost / 127.0.0.1.
 * A dashboard served over plain HTTP on a LAN address (http://192.0.2.10:3001, say) has no
 * randomUUID, and the chat throws "crypto.randomUUID is not a function" before a message is sent.
 * `crypto.getRandomValues()` is there in any context, so an RFC 4122 version 4 UUID is built on it.
 *
 * Imported first in main.ts, before any code that makes an id. Under HTTPS it changes nothing.
 */

type CryptoLike = Pick<Crypto, "getRandomValues"> & { randomUUID?: Crypto["randomUUID"] };

/** Give `target` a randomUUID when it has none. True when it was added. */
export function installRandomUuid(target: CryptoLike | undefined): boolean {
  if (!target || typeof target.randomUUID === "function" || typeof target.getRandomValues !== "function") return false;
  target.randomUUID = (() => {
    const bytes = target.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6]! & 0x0f) | 0x40; // version 4
    bytes[8] = (bytes[8]! & 0x3f) | 0x80; // variant 10xx
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }) as Crypto["randomUUID"];
  return true;
}

installRandomUuid(typeof crypto === "undefined" ? undefined : crypto);
