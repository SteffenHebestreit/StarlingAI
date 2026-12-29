import { describe, expect, it } from "vitest";
import {
  errorText,
  extractInfraFailureSignature,
  liveToolFamily,
  machineNotReached,
  sshNotConnected,
  updateInfraFailureStreak,
  buildInfraFamilyBlockedMessage,
  INFRA_FAILURE_BLOCK_THRESHOLD,
} from "../agent/infra-failure.js";

/**
 * Backend-unreachable breaker (regression: session 8815a45e, 2026-07-02). browser_agent
 * burned ~110s / 7 iterations re-issuing browser_navigate/browser_snapshot against a dead
 * Playwright backend — every call failing with `getaddrinfo ENOTFOUND browser-vnc`. Live-state
 * tools are dedup-exempt by design, so this family-level breaker is the only thing that stops
 * the hammering.
 */
describe("infra-failure breaker", () => {
  it("extracts errno+target signatures from real failure texts (structural, no keywords)", () => {
    expect(extractInfraFailureSignature(
      "### Error Error: getaddrinfo ENOTFOUND browser-vnc Call log: - <ws preparing> retrieving websocket url from http://browser-vnc:9222",
    )).toBe("ENOTFOUND browser-vnc");
    expect(extractInfraFailureSignature(
      "Remote access service request failed (500): connect ECONNREFUSED 192.0.2.10:5900 Troubleshooting: ...",
    )).toBe("ECONNREFUSED 192.0.2.10:5900");
    expect(extractInfraFailureSignature("connect EHOSTUNREACH 192.0.2.10")).toBe("EHOSTUNREACH 192.0.2.10");
  });

  it("does NOT trip on TRANSIENT stream errnos — a live-but-stalled backend must not be permanently blocked", () => {
    // ETIMEDOUT/ECONNRESET/EAI_AGAIN/EPIPE are recoverable: two in a row must NOT terminally
    // short-circuit the family for the whole run (the breaker has no cooldown/probe).
    expect(extractInfraFailureSignature("read ETIMEDOUT")).toBeNull();
    expect(extractInfraFailureSignature("Error: read ECONNRESET browser-vnc")).toBeNull();
    expect(extractInfraFailureSignature("getaddrinfo EAI_AGAIN registry.example")).toBeNull();
    expect(extractInfraFailureSignature("write EPIPE")).toBeNull();
  });

  it("returns null for non-infra failures so ordinary errors never trip the breaker", () => {
    expect(extractInfraFailureSignature("Element ref e12 not found in the current snapshot")).toBeNull();
    expect(extractInfraFailureSignature("RDP adapter requires credentials in 'username:password' format.")).toBeNull();
    expect(extractInfraFailureSignature("No credentials found for 'freelancermap.de'.")).toBeNull();
    expect(extractInfraFailureSignature(undefined)).toBeNull();
    expect(extractInfraFailureSignature("")).toBeNull();
  });

  it("maps only live-state tools to a family", () => {
    expect(liveToolFamily("browser_navigate")).toBe("browser_");
    expect(liveToolFamily("browser_snapshot")).toBe("browser_");
    expect(liveToolFamily("computer_session_start")).toBe("computer_");
    expect(liveToolFamily("web_fetch")).toBeNull();
    expect(liveToolFamily("get_site_credentials")).toBeNull();
  });

  it("same-signature failures accumulate to the threshold; a different signature resets", () => {
    let streak = updateInfraFailureStreak(undefined, "ENOTFOUND browser-vnc");
    expect(streak.count).toBe(1);
    streak = updateInfraFailureStreak(streak, "ENOTFOUND browser-vnc");
    expect(streak.count).toBe(INFRA_FAILURE_BLOCK_THRESHOLD);
    // Probing a DIFFERENT target/protocol restarts the streak (VNC → RDP is legitimate).
    const reset = updateInfraFailureStreak(streak, "ECONNREFUSED 192.0.2.10:3389");
    expect(reset.count).toBe(1);
    expect(reset.signature).toBe("ECONNREFUSED 192.0.2.10:3389");
  });

  it("blocked message names the family, the signature, and forbids retries", () => {
    const msg = buildInfraFamilyBlockedMessage("browser_", "ENOTFOUND browser-vnc");
    expect(msg).toContain("browser_*");
    expect(msg).toContain("ENOTFOUND browser-vnc");
    expect(msg).toContain("Do NOT call");
  });
});

describe("a machine that was never reached", () => {
  const withCode = (message: string, code: string) => Object.assign(new Error(message), { code });

  it.each([
    ["RDP, nothing answers", new Error("RDP host 192.0.2.44:3389 is not reachable (TCP connect timed out after 8s)")],
    ["RDP, the error of several addresses has no text", new Error("RDP host office-pc:3389 is not reachable: ")],
    ["VNC, nothing answers", new Error("VNC connection to 192.0.2.44:5900 timed out after 15000ms")],
    ["VNC, no route", withCode("connect EHOSTUNREACH 192.0.2.44:5900", "EHOSTUNREACH")],
    ["the name is gone with the machine", withCode("getaddrinfo ENOTFOUND office-pc", "ENOTFOUND")],
    ["several addresses, the code alone", withCode("", "ETIMEDOUT")],
    ["fetch keeps the code in its cause", Object.assign(new TypeError("fetch failed"), { cause: withCode("connect timeout", "UND_ERR_CONNECT_TIMEOUT") })],
    ["through the remote access service", new Error("Remote access service request failed (500): connect ECONNREFUSED 192.0.2.44:5900")],
    ["it is said, whatever the text", Object.assign(new Error("No session"), { unreachable: true })],
  ])("%s", (_what, error) => {
    expect(machineNotReached(error)).toBe(true);
  });

  it.each([
    ["it answered and refused the login", new Error("VNC connection refused: Too many security failures")],
    ["no password is set", new Error("RDP adapter requires credentials in 'username:password' format.")],
    ["the node is not configured", new Error("Computer node 'office-pc' not found. Available nodes: desktop")],
    ["the service answered with an error", new Error("Remote node request failed (401): unauthorized")],
    ["it is said, whatever the text", Object.assign(new Error("Waiting for the window timed out"), { unreachable: false })],
    ["the call was given up", new DOMException("This operation was aborted", "AbortError")],
    ["no error at all", undefined],
  ])("not: %s", (_what, error) => {
    expect(machineNotReached(error)).toBe(false);
  });

  it.each([
    ["whatever the system calls the reason", 255, "ssh: connect to host 192.0.2.44 port 22: Keine Route zum Zielrechner", "ssh", true],
    ["a name that is not known", 255, "ssh: Could not resolve hostname office-pc: Name or service not known", "ssh", true],
    ["it went silent while the connection was made", 255, "Connection timed out during banner exchange\nConnection to 192.0.2.44 port 22 timed out", "ssh", true],
    ["scp ends with another code", 1, "ssh: connect to host 192.0.2.44 port 22: Connection refused\nlost connection", "scp", true],
    ["the login is refused", 255, "admin@192.0.2.44: Permission denied (publickey).", "ssh", false],
    ["a command there called ssh itself", 128, "ssh: connect to host git.example port 22: Connection timed out\nfatal: Could not read from remote repository.", "ssh", false],
    ["a command there could not reach another service", 1, "Error: connect ECONNREFUSED 127.0.0.1:5432", "ssh", false],
  ] as const)("ssh: %s", (_what, code, stderr, binary, expected) => {
    expect(sshNotConnected({ code, stderr }, binary)).toBe(expected);
  });

  it("is named with every address that was tried", () => {
    const tried = [new Error("connect ECONNREFUSED ::1:5900"), new Error("connect ECONNREFUSED 127.0.0.1:5900")];
    expect(errorText(Object.assign(new AggregateError(tried), { code: "ECONNREFUSED" }))).toBe("connect ECONNREFUSED ::1:5900; connect ECONNREFUSED 127.0.0.1:5900");
    expect(errorText(withCode("", "ETIMEDOUT"))).toBe("ETIMEDOUT");
    expect(errorText(new Error("as it says"))).toBe("as it says");
  });
});
