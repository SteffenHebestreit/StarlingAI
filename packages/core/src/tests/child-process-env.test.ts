/**
 * HELPER PROCESSES DO NOT GET THE GATEWAY'S OWN SECRETS.
 *
 * A local MCP server that set one environment variable got the gateway's whole environment, and
 * kubectl and the RDP client always did: the credential store's master key, the session-signing
 * secret, the model providers' keys. An MCP server now gets only what it is given (on top of the
 * SDK's safe defaults); kubectl and the RDP client keep the ordinary environment without the
 * gateway's own variables.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const transports = vi.hoisted(() => ({ stdio: [] as Array<{ command: string; env?: Record<string, string> }> }));

vi.mock("@modelcontextprotocol/sdk/client/stdio.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@modelcontextprotocol/sdk/client/stdio.js")>();
  class RecordingTransport {
    constructor(params: { command: string; env?: Record<string, string> }) {
      transports.stdio.push(params);
    }
    async start(): Promise<void> {
      throw new Error("not started in tests");
    }
    async close(): Promise<void> { /* nothing to close */ }
    async send(): Promise<void> { /* never sends */ }
  }
  return { ...actual, StdioClientTransport: RecordingTransport };
});

const config = vi.hoisted(() => ({ extra: { channels: { telegram: { botToken: "$TELEGRAM_BOT_TOKEN" } } } as Record<string, unknown> }));

vi.mock("../config/loader.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/loader.js")>();
  let merged: Record<string, unknown> | undefined;
  return { ...actual, getConfig: () => (merged ??= { ...actual.getConfig(), ...config.extra }) };
});

const { connectMcpServer } = await import("../mcp/client.js");
const { envWithoutGatewaySecrets } = await import("../guardrails/child-env.js");

const planted = {
  SAI_MASTER_KEY: "master-key-not-for-children",
  SAI_JWT_SECRET: "jwt-signing-secret-not-for-any-child-process",
  OPENAI_API_KEY: "provider-key-not-for-children",
  TELEGRAM_BOT_TOKEN: "config-read-token-not-for-children",
  GITHUB_TOKEN: "forwarded-on-purpose",
  AWS_PROFILE: "reports-readonly",
};

beforeEach(() => {
  transports.stdio.length = 0;
  Object.assign(process.env, planted);
});

afterEach(() => {
  for (const name of Object.keys(planted)) delete process.env[name];
});

describe("a local MCP server's environment", () => {
  it("holds what the server is given and the SDK's defaults, not the gateway's secrets", async () => {
    await expect(connectMcpServer("notes", {
      transport: "stdio",
      command: "notes-mcp",
      env: { NOTES_DIR: "/workspace/notes", GITHUB_TOKEN: "$GITHUB_TOKEN" },
    } as never)).rejects.toThrow();

    const env = transports.stdio[0]?.env ?? {};
    expect(env).toEqual({ NOTES_DIR: "/workspace/notes", GITHUB_TOKEN: "forwarded-on-purpose" });
  });

  it("refuses to start with a named variable the gateway does not have", async () => {
    await expect(connectMcpServer("notes", {
      transport: "stdio",
      command: "notes-mcp",
      env: { NOTES_TOKEN: "$NOTES_TOKEN_NOT_SET" },
    } as never)).rejects.toThrow(/NOTES_TOKEN_NOT_SET.*in its env/);
    expect(transports.stdio).toHaveLength(0);
  });
});

describe("envWithoutGatewaySecrets", () => {
  it("drops the gateway's own variables and keeps the rest, with the extras on top", () => {
    const env = envWithoutGatewaySecrets({ KUBECONFIG: "/workspace/kube/config" });

    expect(env["SAI_MASTER_KEY"]).toBeUndefined();
    expect(env["SAI_JWT_SECRET"]).toBeUndefined();
    expect(env["OPENAI_API_KEY"]).toBeUndefined();
    // Not a known name: dropped because the gateway's config reads it.
    expect(env["TELEGRAM_BOT_TOKEN"]).toBeUndefined();
    expect(env["AWS_PROFILE"]).toBe("reports-readonly");
    expect(env["GITHUB_TOKEN"]).toBe("forwarded-on-purpose");
    expect(env["PATH"]).toBe(process.env["PATH"]);
    expect(env["KUBECONFIG"]).toBe("/workspace/kube/config");
  });
});
