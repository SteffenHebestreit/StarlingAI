import { afterEach, describe, expect, it, vi } from "vitest";

// Who is calling, as runtime/user-scope.ts would tell it, and the credential store in memory.
const { who, store } = vi.hoisted(() => ({
  who: { segment: undefined as string | undefined, multiUser: false },
  store: new Map<string, string>(),
}));

vi.mock("../runtime/user-scope.js", () => ({
  segmentFor: () => who.segment,
  multiUserAuthActive: () => who.multiUser,
}));
vi.mock("../credentials/store.js", () => ({ getCredential: (name: string) => store.get(name) }));
vi.mock("../audit/logger.js", () => ({ logAudit: () => {} }));

const { personalCredentialName, personalMetaFor } = await import("../mcp/personal-meta.js");

const CONFIG = { "starlingai/signing": { credential: "pdf-signing", tools: ["pdf_sign", "pdf_verify_signatures"] } };

/**
 * A signing profile is one person's: a server gets the calling person's own and nobody else's,
 * and with several users a run that is for nobody in particular gets none, not the one-user value.
 */
describe("personal credentials sent to an MCP server", () => {
  afterEach(() => {
    store.clear();
    who.segment = undefined;
    who.multiUser = false;
  });

  it("names the caller's own entry, the one-user entry with one user, and none for nobody among several", () => {
    who.segment = "acct-mira";
    expect(personalCredentialName("pdf-signing")).toBe("pdf-signing:acct-mira");
    who.segment = undefined;
    expect(personalCredentialName("pdf-signing")).toBe("pdf-signing");
    who.multiUser = true;
    expect(personalCredentialName("pdf-signing")).toBeUndefined();
  });

  it("sends the caller's own value, parsed, and never another person's or the one-user value", () => {
    store.set("pdf-signing:acct-mira", JSON.stringify({ p12: "bWlyYQ==", password: "m" }));
    store.set("pdf-signing:acct-jonas", JSON.stringify({ p12: "am9uYXM=", password: "j" }));
    store.set("pdf-signing", JSON.stringify({ p12: "b2xk", password: "o" }));
    who.multiUser = true;

    who.segment = "acct-mira";
    expect(personalMetaFor(CONFIG, "pdf", "pdf_sign")).toEqual({ "starlingai/signing": { p12: "bWlyYQ==", password: "m" } });
    who.segment = "acct-noor";
    expect(personalMetaFor(CONFIG, "pdf", "pdf_sign")).toEqual({});
    who.segment = undefined;
    expect(personalMetaFor(CONFIG, "pdf", "pdf_sign")).toEqual({});
  });

  it("sends it only to the tools listed for it, and a value that is not JSON as it is", () => {
    store.set("pdf-signing", "plain-value");
    expect(personalMetaFor(CONFIG, "pdf", "pdf_verify_signatures")).toEqual({ "starlingai/signing": "plain-value" });
    expect(personalMetaFor(CONFIG, "pdf", "pdf_stamp")).toEqual({});
    expect(personalMetaFor(undefined, "pdf", "pdf_sign")).toEqual({});
  });
});
