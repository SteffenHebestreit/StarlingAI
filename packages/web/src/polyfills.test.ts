import { webcrypto } from "node:crypto";
import { describe, expect, it } from "vitest";
import { installRandomUuid } from "./polyfills";

const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("installRandomUuid", () => {
  it("adds a version 4 randomUUID where a non-secure context has none, a new one on every call", () => {
    const insecure: { getRandomValues: Crypto["getRandomValues"]; randomUUID?: Crypto["randomUUID"] } = {
      getRandomValues: (array) => webcrypto.getRandomValues(array as unknown as Uint8Array<ArrayBuffer>) as never,
    };
    expect(installRandomUuid(insecure)).toBe(true);
    const ids = new Set(Array.from({ length: 200 }, () => insecure.randomUUID!()));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(V4);
  });

  it("sets the version and variant bits whatever the random bytes are", () => {
    const allOnes = { getRandomValues: ((array: Uint8Array) => array.fill(0xff)) as unknown as Crypto["getRandomValues"], randomUUID: undefined as Crypto["randomUUID"] | undefined };
    installRandomUuid(allOnes);
    expect(allOnes.randomUUID!()).toBe("ffffffff-ffff-4fff-bfff-ffffffffffff");
  });

  it("leaves a secure context's own randomUUID, and a missing crypto, alone", () => {
    const own = (() => "00000000-0000-4000-8000-000000000000") as Crypto["randomUUID"];
    const secure = { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) as Crypto["getRandomValues"], randomUUID: own };
    expect(installRandomUuid(secure)).toBe(false);
    expect(secure.randomUUID).toBe(own);
    expect(installRandomUuid(undefined)).toBe(false);
  });
});
