import { afterEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { checkChannelIngress, countedSendersForTests, resetChannelIngressForTests } from "../channels/base.js";
import { verifyWhatsappSignature } from "../channels/whatsapp.js";
import { ChannelSlackSchema } from "../config/schemas/channels.js";
import { getEffectiveChannelConfig, saveChannelConfig, type StoredChannelConfig } from "../credentials/channels.js";

const stored = vi.hoisted(() => new Map<string, string>());
vi.mock("../credentials/store.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../credentials/store.js")>(),
  getCredential: (key: string) => stored.get(key),
  setCredential: (key: string, value: string) => { stored.set(key, value); },
}));

describe("channel ingress guards", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetChannelIngressForTests();
  });

  it("rate limits senders after the configured budget is exhausted", () => {
    const config = {
      enabled: true,
      dmPolicy: "open" as const,
      allowFrom: [],
      historyLimit: 50,
      perSenderRateLimitCount: 2,
      perSenderRateLimitWindowMs: 60_000,
    };

    expect(checkChannelIngress("slack", "U123", config).allowed).toBe(true);
    expect(checkChannelIngress("slack", "U123", config).allowed).toBe(true);

    const limited = checkChannelIngress("slack", "U123", config);
    expect(limited.allowed).toBe(false);
    expect(limited.retryAfterMs).toBeGreaterThan(0);
  });

  it("tracks sender budgets independently per channel", () => {
    const config = {
      enabled: true,
      dmPolicy: "open" as const,
      allowFrom: [],
      historyLimit: 50,
      perSenderRateLimitCount: 1,
      perSenderRateLimitWindowMs: 60_000,
    };

    expect(checkChannelIngress("slack", "U123", config).allowed).toBe(true);
    expect(checkChannelIngress("discord", "U123", config).allowed).toBe(true);
    expect(checkChannelIngress("slack", "U123", config).allowed).toBe(false);
    expect(checkChannelIngress("discord", "U123", config).allowed).toBe(false);
  });

  it("forgets the senders that have been quiet for the whole window, and no other", () => {
    vi.useFakeTimers({ now: new Date("2027-01-04T09:00:00Z") });
    const config = { enabled: true, dmPolicy: "open" as const, allowFrom: [], historyLimit: 50, perSenderRateLimitCount: 1, perSenderRateLimitWindowMs: 60_000 };
    for (let i = 0; i < 500; i++) checkChannelIngress("email", `somebody-${i}@example.org`, config);
    // Counted for an hour on this channel.
    checkChannelIngress("slack", "U123", { ...config, perSenderRateLimitWindowMs: 3_600_000 });
    expect(countedSendersForTests()).toBe(501);

    vi.advanceTimersByTime(30_000);
    checkChannelIngress("email", "robin@example.org", config);
    vi.advanceTimersByTime(30_000);
    checkChannelIngress("email", "casey@example.org", config);
    expect(countedSendersForTests()).toBe(3);

    expect(checkChannelIngress("email", "robin@example.org", config).allowed).toBe(false);
    expect(checkChannelIngress("slack", "U123", { ...config, perSenderRateLimitWindowMs: 3_600_000 }).allowed).toBe(false);
  });
});

describe("the settings of a channel", () => {
  const file = ChannelSlackSchema.parse({ enabled: true, perSenderRateLimitCount: 5 });

  // The dashboard saves an emptied field as "", and `0 >= ""` holds: such a channel answered nobody.
  it.each(["", 0, null])("are those of the file for a number that was saved as %j", (emptied) => {
    saveChannelConfig("slack", { dmPolicy: "open", historyLimit: emptied, perSenderRateLimitCount: emptied, perSenderRateLimitWindowMs: emptied } as StoredChannelConfig);
    const settings = getEffectiveChannelConfig("slack", file);
    expect(settings).toEqual({ ...file, dmPolicy: "open" });
    expect(checkChannelIngress("slack", "U123", settings).allowed).toBe(true);
  });

  it("are those saved in the dashboard otherwise", () => {
    saveChannelConfig("slack", { enabled: false, perSenderRateLimitCount: 3 });
    expect(getEffectiveChannelConfig("slack", file)).toEqual({ ...file, enabled: false, perSenderRateLimitCount: 3 });
  });
});

describe("whatsapp signature verification", () => {
  it("accepts valid signatures", () => {
    const secret = "test-secret";
    const body = JSON.stringify({ hello: "world" });
    const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

    expect(verifyWhatsappSignature(secret, body, signature)).toBe(true);
  });

  it("rejects invalid signatures", () => {
    expect(verifyWhatsappSignature("test-secret", "{}", "sha256=deadbeef")).toBe(false);
  });
});