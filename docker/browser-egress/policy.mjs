/**
 * WHERE THE AUTOMATION BROWSER MAY CONNECT.
 *
 * Every request a page in the agent's Chrome makes — the navigation, but also its scripts,
 * images, iframes and form posts — goes through this proxy (docker-compose.yml browser-egress).
 * The gateway's address checks see only where a navigation goes; a page that loads
 * `http://192.168.1.1/admin` in an image tag or posts a form to the model server on the LAN met
 * nothing. Here every connection is checked when it opens: the host is resolved once, refused when
 * any address it resolves to is private, loopback, link-local, shared (CGNAT), unique-local,
 * multicast, reserved or documentation space, and the connection goes to the very address that was
 * checked, so a name cannot answer differently the second time (DNS rebinding).
 *
 * Names the operator lists (BROWSER_EGRESS_ALLOW: the gateway, a test site, an intranet host)
 * pass whatever they resolve to.
 */
import net from "node:net";

/** IPv4 ranges a page must not reach: [first octets as a number, prefix length]. */
const PRIVATE_V4 = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
].map(([base, bits]) => [v4ToNumber(base), bits]);

function v4ToNumber(address) {
  return address.split(".").reduce((value, part) => (value * 256) + Number(part), 0);
}

function privateV4(address) {
  const value = v4ToNumber(address);
  return PRIVATE_V4.some(([base, bits]) => {
    const size = 2 ** (32 - bits);
    return value >= base && value < base + size;
  });
}

/** The 8 groups of an IPv6 address as numbers, or undefined. An embedded IPv4 tail counts as two groups. */
function v6Groups(address) {
  let text = address.toLowerCase().split("%")[0];
  const v4Tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (v4Tail) {
    const value = v4ToNumber(v4Tail[1]);
    text = `${text.slice(0, -v4Tail[1].length)}${(value >>> 16).toString(16)}:${(value & 0xffff).toString(16)}`;
  }
  const [head, tail] = text.split("::");
  const headParts = head ? head.split(":") : [];
  const tailParts = tail !== undefined && tail !== "" ? tail.split(":") : [];
  const missing = 8 - headParts.length - tailParts.length;
  if (text.includes("::") ? missing < 0 : headParts.length !== 8) return undefined;
  const parts = text.includes("::") ? [...headParts, ...Array(missing).fill("0"), ...tailParts] : headParts;
  const groups = parts.map((part) => Number.parseInt(part || "0", 16));
  return groups.some((group) => Number.isNaN(group) || group > 0xffff) ? undefined : groups;
}

function privateV6(address) {
  const g = v6Groups(address);
  if (!g) return true; // unreadable: refused
  const embeddedV4 = () => `${g[6] >>> 8}.${g[6] & 0xff}.${g[7] >>> 8}.${g[7] & 0xff}`;
  if (g.every((group) => group === 0)) return true; // ::
  if (g.slice(0, 7).every((group) => group === 0) && g[7] === 1) return true; // ::1
  if (g.slice(0, 5).every((group) => group === 0) && g[5] === 0xffff) return privateV4(embeddedV4()); // ::ffff:a.b.c.d
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((group) => group === 0)) return privateV4(embeddedV4()); // NAT64
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  if (g[0] === 0x2002) return privateV4(`${g[1] >>> 8}.${g[1] & 0xff}.${g[2] >>> 8}.${g[2] & 0xff}`); // 6to4
  return false;
}

/** Whether a page must not reach `address` (an IPv4 or IPv6 literal). Anything unreadable counts as private. */
export function isPrivateAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return privateV4(address);
  if (family === 6) return privateV6(address);
  return true;
}

/** The operator's list of names that pass whatever they resolve to, lower case. */
export function allowList(value) {
  return new Set(String(value ?? "").split(",").map((name) => name.trim().toLowerCase().replace(/\.$/, "")).filter(Boolean));
}

/**
 * The address to connect to for `host`, or why not. `resolve(host)` gives every address the name
 * resolves to (`[{ address, family }]`). A listed name connects to its first address; any other
 * is refused when ANY of its addresses is private, so a name that also answers with a LAN address
 * cannot be steered there.
 */
export async function pickTarget(host, allowed, resolve) {
  const name = String(host).trim().toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
  if (!name) return { refused: "no host" };
  const literal = net.isIP(name) !== 0;
  const addresses = literal ? [{ address: name, family: net.isIP(name) }] : await resolve(name).catch(() => []);
  if (addresses.length === 0) return { refused: `${name} does not resolve` };
  if (!allowed.has(name) && addresses.some((entry) => isPrivateAddress(entry.address))) {
    return { refused: `${name} is a private or local address` };
  }
  return { address: addresses[0].address, family: addresses[0].family };
}
