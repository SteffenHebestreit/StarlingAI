import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * WHO A BOT LETS IN.
 *
 * Under `dmPolicy: "pairing"` a sender sends the code that whoever runs the bot reads in the gateway's
 * log. The bot told the code to every stranger who wrote to it, so the policy kept nobody out. In the log
 * it stood as a mere note, which LOG_LEVEL=warn leaves out: nobody could pair. And the
 * secret Slack or Meta signs its calls with: written into the config by an agent that had read the file,
 * the mark of a cut-out secret stood in its place, and the mark is public.
 */

const logged = vi.hoisted(() => ({ notes: [] as string[], warnings: [] as string[] }));
vi.mock("../logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logger.js")>();
  const keep = (where: string[]) => (...args: unknown[]) => { where.push(args.filter((arg) => typeof arg === "string").join(" ")); };
  return { ...actual, childLogger: () => ({ info: keep(logged.notes), warn: keep(logged.warnings), error: keep(logged.warnings), debug: () => undefined }) };
});
const signing = vi.hoisted(() => ({ slack: "sign-this", whatsapp: "" }));
const policy = vi.hoisted(() => ({ value: "pairing" }));
const paired = vi.hoisted(() => new Set<string>());
vi.mock("../credentials/pairings.js", () => ({
  listPairedSenders: (channel: string) => [...paired].filter((entry) => entry.startsWith(`${channel}:`)).map((entry) => entry.slice(channel.length + 1)),
  pairSender: (channel: string, sender: string) => { paired.add(`${channel}:${sender}`); },
}));
vi.mock("../credentials/channels.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../credentials/channels.js")>(),
  getEffectiveChannelConfig: () => ({
    enabled: true, dmPolicy: policy.value, allowFrom: [], historyLimit: 50, perSenderRateLimitCount: 50, perSenderRateLimitWindowMs: 60_000,
    signingSecret: signing.slack, botToken: "xoxb-invented", accessToken: "invented", phoneNumberId: "4711",
    appSecret: signing.whatsapp, verifyToken: signing.whatsapp,
  }),
}));

const { handleSlackEvent, startSlackChannel } = await import("../channels/slack.js");
const { handleWhatsappEvent, handleWhatsappVerify, startWhatsappChannel } = await import("../channels/whatsapp.js");

const app = new Hono().post("/slack", handleSlackEvent).post("/whatsapp", handleWhatsappEvent).get("/whatsapp", handleWhatsappVerify);
const CHANNELS = {
  slack: {
    start: startSlackChannel,
    say: async (text: string) => {
      const body = JSON.stringify({ type: "event_callback", event: { type: "message", user: "U-stranger", channel: "D1", text } });
      const signature = `v0=${createHmac("sha256", "sign-this").update(`v0:1:${body}`).digest("hex")}`;
      await app.request("/slack", { method: "POST", body, headers: { "X-Slack-Request-Timestamp": "1", "X-Slack-Signature": signature } });
    },
  },
  whatsapp: {
    start: startWhatsappChannel,
    say: async (text: string) => {
      const body = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ type: "text", from: "U-stranger", text: { body: text } }] } }] }] });
      await app.request("/whatsapp", { method: "POST", body });
    },
  },
} as const;

let told: string[] = [];
beforeEach(() => {
  told = [];
  logged.notes.length = 0;
  logged.warnings.length = 0;
  policy.value = "pairing";
  paired.clear();
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const { text } = JSON.parse(String(init.body)) as { text: string | { body: string } };
    told.push(typeof text === "string" ? text : text.body);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("the pairing code", () => {
  it.each(Object.entries(CHANNELS))("%s: is in the log as a warning and in no answer, and pairs whoever sends it", async (name, channel) => {
    channel.start();
    const code = /pairing code: ([0-9A-Z]+)/.exec(logged.warnings.join("\n"))?.[1] ?? "";
    expect(code.length).toBeGreaterThanOrEqual(6);

    await channel.say("Hello?");
    await channel.say("/pair 12345678");
    expect(told).toHaveLength(2);
    expect(told[0]).toContain("/pair CODE");
    expect(told.join("\n")).not.toContain(code);
    expect(paired.size).toBe(0);

    await channel.say(`/pair ${code}`);
    expect([...paired]).toEqual([`${name}:U-stranger`]);
  });

  it.each(Object.entries(CHANNELS))("%s: is not in the log while nobody can pair with it", (_name, channel) => {
    policy.value = "allowlist";
    channel.start();
    expect([...logged.notes, ...logged.warnings].filter((line) => /pairing code/i.test(line))).toEqual([]);
  });

  it.each(["discord", "email", "signal", "slack", "telegram", "whatsapp"])("%s: the code goes nowhere but into the log", (name) => {
    const source = readFileSync(new URL(`../channels/${name}.ts`, import.meta.url), "utf8");
    const told = source.split("\n").filter((line) => line.includes("PAIRING_CODE") && !/const PAIRING_CODE =|=== PAIRING_CODE\b|^\s*logPairingCode\(/.test(line));
    expect(told).toEqual([]);
  });
});

describe("the secret a channel's calls are signed with", () => {
  const signed = (secret: string, text: string) => createHmac("sha256", secret).update(text).digest("hex");
  const status = async (path: string, init?: RequestInit) => (await app.request(path, init)).status;

  it.each([
    ["lets in whoever holds it", "shared-made-up-7f3a9c21", { slack: 200, whatsapp: 200, whatsappCheck: 200 }],
    ["lets nobody in while the mark of a cut-out secret stands in its place", "[REDACTED:secret]", { slack: 401, whatsapp: 401, whatsappCheck: 403 }],
  ])("%s", async (_what, secret, expected) => {
    const before = { ...signing };
    Object.assign(signing, { slack: secret, whatsapp: secret });
    try {
      const body = JSON.stringify({ type: "url_verification", challenge: "c", entry: [] });
      expect({
        slack: await status("/slack", { method: "POST", body, headers: { "X-Slack-Request-Timestamp": "1", "X-Slack-Signature": `v0=${signed(secret, `v0:1:${body}`)}` } }),
        whatsapp: await status("/whatsapp", { method: "POST", body, headers: { "X-Hub-Signature-256": `sha256=${signed(secret, body)}` } }),
        whatsappCheck: await status(`/whatsapp?hub.mode=subscribe&hub.challenge=c&hub.verify_token=${encodeURIComponent(secret)}`),
      }).toEqual(expected);
    } finally {
      Object.assign(signing, before);
    }
  });
});
