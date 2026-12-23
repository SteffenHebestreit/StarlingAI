import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The virus scanner ran on signatures of July until December 2026: its only network has no way to the
 * internet, so every download failed, and its healthcheck asks clamd alone, which answers on old
 * signatures too. A second container fetches them now; the scanner, which opens files from strangers,
 * stays without a way out.
 *
 * Fetching was not enough (found in review): clamd takes a file replaced while it starts for the one
 * it has loaded and answered with July's signatures for as long as it was watched, and the image's
 * start script gives up offline once an update has turned main.cvd into main.cld.
 */
const compose = readFileSync(new URL("../../../../docker-compose.yml", import.meta.url), "utf8").replace(/\r\n/g, "\n");

/** A top-level block's entry (a service, a network) without its comments. */
function entry(block: string, name: string): string {
  const lines = compose.split("\n");
  const start = lines.indexOf(`  ${name}:`, lines.indexOf(`${block}:`));
  expect(start, `${block}.${name}`).toBeGreaterThan(0);
  const end = lines.findIndex((line, index) => index > start && /^ {0,2}[\w-]/.test(line));
  return lines.slice(start, end < 0 ? undefined : end).map((line) => line.replace(/\s+#.*$/, "")).filter((line) => line.trim() && !/^\s*#/.test(line)).join("\n");
}
const networksOf = (service: string) => [.../\n {4}networks:\n((?: {6}- .+\n?)+)/.exec(entry("services", service))![1]!.matchAll(/- (\S+)/g)].map((match) => match[1]);
const imageOf = (service: string) => /\n {4}image: (\S+)/.exec(entry("services", service))![1];

describe("ClamAV's signatures", () => {
  it("are fetched by a container that reaches the internet and nothing of the stack", () => {
    expect(networksOf("clamav-update")).toEqual(["starlingai-clamav"]);
    expect(entry("networks", "starlingai-clamav")).not.toContain("internal: true");
    const lines = compose.split("\n");
    const services = lines.slice(lines.indexOf("services:") + 1, lines.indexOf("volumes:"))
      .flatMap((line) => /^ {2}([\w-]+):$/.exec(line)?.[1] ?? []);
    expect(services).toContain("gateway");
    const joined = services.filter((service) => /- starlingai-clamav$/m.test(entry("services", service)));
    expect(joined, "a service beside clamav-update joined its network").toEqual(["clamav-update"]);
    expect(entry("services", "clamav-update")).toContain("CLAMAV_NO_CLAMD=true");
    expect(entry("services", "clamav-update")).not.toContain("CLAMAV_NO_FRESHCLAMD");
  });

  it("reach the scanner through the shared volume, while the scanner stays offline", () => {
    expect(networksOf("clamav")).toEqual(["starlingai-internal"]);
    expect(entry("networks", "starlingai-internal")).toContain("internal: true");
    // Writable for both: clamd's start script sets the owner, the updater writes.
    for (const service of ["clamav", "clamav-update"]) expect(entry("services", service).split("\n")).toContain("      - gc-clamav-data:/var/lib/clamav");
    // One version writes them and reads them.
    expect(imageOf("clamav-update")).toBe(imageOf("clamav"));
  });

  it("are loaded by a scanner that compares what it has with what is there, started without the image's script", () => {
    const scanner = entry("services", "clamav");
    expect(scanner).toMatch(/command:\n {6}- sh\n {6}- -c\n/);
    expect(scanner).toContain("exec clamd --foreground");
    expect(scanner).toContain("echo VERSION | nc");
    expect(scanner).toContain("sigtool --info");
    expect(scanner).toContain('[ "$$loaded" != "$$stored" ]');
    expect(scanner).toContain("echo RELOAD | nc");
    // Compose takes a single $ for a variable of its own.
    expect(scanner.slice(scanner.indexOf("command:"), scanner.indexOf("exec clamd"))).not.toMatch(/(^|[^$])\$(?!\$)/);
  });

  it("show as unhealthy once they are a week old", () => {
    expect(entry("services", "clamav-update")).toMatch(/test: \["CMD-SHELL", "find \/var\/lib\/clamav -name 'daily\.c\?d' -mtime -7 \| grep -q \."\]/);
  });
});
