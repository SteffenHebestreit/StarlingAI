import { afterEach, describe, expect, it, vi } from "vitest";
import { desEncryptBlock } from "../agent/computer-adapters/des.js";
import { RemoteBridgeComputerAdapter, createRemoteBridgeTarget } from "../agent/computer-adapters/remote-bridge.js";
import { RemoteNodeComputerAdapter } from "../agent/computer-adapters/remote-node.js";

/**
 * Computer use on the bundled VNC desktop failed at three places in a row, each enough on its
 * own: the gateway sent the remote-access token as the text "$SAI_COMPUTER_REMOTE_TOKEN" (401),
 * Node's OpenSSL 3 refused DES for the VNC password answer, and the desktop wrote a password
 * file nobody's password matched (fixed in docker/computer-desktop, checked by logging in).
 */
describe("DES for the VNC password answer", () => {
  it("encrypts like the standard and like OpenSSL's des-ecb", () => {
    const hex = (key: string, block: string): string => desEncryptBlock(Buffer.from(key, "hex"), Buffer.from(block, "hex")).toString("hex");
    // The worked example of the standard.
    expect(hex("133457799bbcdff1", "0123456789abcdef")).toBe("85e813540f0ab405");
    // Computed with OpenSSL's legacy provider.
    expect(hex("0123456789abcdef", "4e6f772069732074")).toBe("3fa40e8a984d4815");
    expect(hex("fedcba9876543210", "0000000000000000")).toBe("a68cdca90c9021f9");
    // VNC's fixed key over the desktop's default password: the passwd file the desktop must write.
    expect(hex("e84ad660c4721ae0", Buffer.from("starling").toString("hex"))).toBe("eb802f33952da827");
  });

  it("takes only an 8-byte key and block", () => {
    expect(() => desEncryptBlock(Buffer.alloc(7), Buffer.alloc(8))).toThrow("8-byte");
  });
});

describe("the remote-access bridge's token", () => {
  const seen: Array<string | null> = [];
  const health = (token: string | undefined) => {
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get("authorization"));
      return new Response(JSON.stringify({ ok: true, healthy: true }), { status: 200 });
    }));
    const adapter = new RemoteBridgeComputerAdapter(
      { baseUrl: "http://computer-remote:8890", authToken: token, timeoutMs: 1000, label: "test" } as never,
      createRemoteBridgeTarget("remote_vnc", { host: "computer-desktop", port: 5901 } as never),
    );
    return adapter.isHealthy();
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env["SAI_TEST_REMOTE_TOKEN"];
    seen.length = 0;
  });

  it("sends the value of a $VAR reference, not its name", async () => {
    process.env["SAI_TEST_REMOTE_TOKEN"] = "tok-from-env";
    await health("$SAI_TEST_REMOTE_TOKEN");
    expect(seen).toEqual(["Bearer tok-from-env"]);
  });

  it("sends no token when the variable is unset, and a plain token as written", async () => {
    await health("$SAI_TEST_REMOTE_TOKEN");
    await health("plain-token");
    expect(seen).toEqual([null, "Bearer plain-token"]);
  });
});

describe("a computer that does not answer", () => {
  const session = { id: "session-silent" } as never;

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("is named with the time limit it let pass, not as an aborted operation", async () => {
    vi.stubGlobal("fetch", vi.fn((_url: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")));
    })));
    const bridge = new RemoteBridgeComputerAdapter(
      { baseUrl: "http://computer-remote:8890", timeoutMs: 20, label: "Remote access" } as never,
      createRemoteBridgeTarget("remote_rdp", { host: "192.0.2.44", port: 3389 } as never),
    );
    const node = new RemoteNodeComputerAdapter({ baseUrl: "http://192.0.2.45:8877", timeoutMs: 20, label: "Lab workstation" } as never);
    // The service says itself, and sooner, that it could not reach the computer.
    await expect(bridge.initialize(session)).rejects.toMatchObject({ unreachable: false, message: expect.stringContaining("Remote access timed out: no answer for 192.0.2.44 within 0.02 seconds") });
    await expect(node.initialize(session)).rejects.toMatchObject({ code: "ETIMEDOUT", message: "Lab workstation timed out: no answer within 0.02 seconds" });
  });

  it("keeps the error of a call that failed before the time limit", async () => {
    const failure = new TypeError("fetch failed");
    vi.stubGlobal("fetch", vi.fn(async () => { throw failure; }));
    const node = new RemoteNodeComputerAdapter({ baseUrl: "http://192.0.2.45:8877", timeoutMs: 1000, label: "Lab workstation" } as never);
    await expect(node.initialize(session)).rejects.toBe(failure);
  });

});
