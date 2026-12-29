// @ts-check
/** The gateway's address as a person types it, and whether what is sent there can be read on the way. */

/**
 * The addresses to try for what was typed, best first: without a scheme https, then http. Only the
 * origin counts, so a copied link to any page of the dashboard does.
 * @param {unknown} typed
 * @returns {string[]} empty when it is no address
 */
export function addressesOf(typed) {
  const text = String(typed ?? "").trim();
  if (!text || /\s/.test(text)) return [];
  const withScheme = /^https?:\/\//i.test(text) ? [text] : /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? [] : [`https://${text}`, `http://${text}`];
  return withScheme.flatMap((candidate) => {
    try {
      const url = new URL(candidate);
      return url.hostname && !url.username && !url.password ? [url.origin] : [];
    } catch {
      return [];
    }
  });
}

/** @param {string} address */
export function isLocal(address) {
  const { hostname } = new URL(address);
  return hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

/**
 * Unencrypted over a network: whoever sits in between reads along, and could send this computer
 * commands in the gateway's name.
 * @param {string} address
 */
export function isOpenOnTheNetwork(address) {
  return new URL(address).protocol === "http:" && !isLocal(address);
}
