/** IP addresses in the spellings they come in: what an address reaches, however it is written. */

/** The eight 16-bit groups of an IPv6 address (a trailing dotted IPv4 counts as two), or null. */
function ipv6Hextets(address: string): number[] | null {
  if (!address.includes(":")) return null;
  let text = address;
  const tail: number[] = [];
  const dotted = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (dotted) {
    const octets = dotted.slice(2, 6).map(Number);
    if (octets.some((octet) => octet > 255)) return null;
    tail.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
    text = dotted[1]!.endsWith("::") ? dotted[1]! : dotted[1]!.slice(0, -1);
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const groups = (part: string) => (part === "" ? [] : part.split(":").map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : Number.NaN)));
  const head = groups(halves[0]!);
  const rest = halves.length === 2 ? groups(halves[1]!) : [];
  if ([...head, ...rest].some((group) => Number.isNaN(group))) return null;
  const known = head.length + rest.length + tail.length;
  if (halves.length === 1) return known === 8 ? [...head, ...tail] : null;
  return known <= 7 ? [...head, ...new Array<number>(8 - known).fill(0), ...rest, ...tail] : null;
}

/**
 * The IPv4 address an IPv6 address carries, dotted, or null: IPv4-mapped ::ffff:a.b.c.d (also
 * written ::ffff:xxxx:xxxx), IPv4-translated ::ffff:0:a.b.c.d, the deprecated IPv4-compatible
 * ::a.b.c.d and the NAT64 well-known prefix 64:ff9b::/96. A connection to any of these reaches
 * the IPv4 address.
 */
export function embeddedIPv4(address: string): string | null {
  const g = ipv6Hextets(address);
  if (!g) return null;
  const zeroTo = (end: number) => g.slice(0, end).every((group) => group === 0);
  const mapped = zeroTo(5) && g[5] === 0xffff;
  const translated = zeroTo(4) && g[4] === 0xffff && g[5] === 0;
  const compatible = zeroTo(6);
  const nat64 = g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((group) => group === 0);
  if (!mapped && !translated && !compatible && !nat64) return null;
  return `${g[6]! >> 8}.${g[6]! & 0xff}.${g[7]! >> 8}.${g[7]! & 0xff}`;
}

/**
 * An address in the one spelling two of them can be compared in. An IPv6 address that carries an IPv4
 * one is that one, and every loopback or unspecified address is this machine itself.
 */
export function comparableAddress(address: string): string {
  const plain = address.toLowerCase().replace(/%.*$/, "");
  const carried = plain.includes(":") ? embeddedIPv4(plain) : plain;
  if (carried && !/^0\.0\.0\.[01]$/.test(carried)) return carried.startsWith("127.") ? "loopback" : carried;
  // ::1 and :: read as 0.0.0.1 and 0.0.0.0.
  if (carried) return "loopback";
  return ipv6Hextets(plain)?.map((group) => group.toString(16)).join(":") ?? plain;
}
