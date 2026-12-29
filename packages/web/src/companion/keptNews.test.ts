import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BrowserNotificationItem } from "../stores/notifications";
import { accountOf, forgetKeptNews, keepNews, keptNews } from "./keptNews";

const stored = new Map<string, string>();
const storage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value); }, removeItem: (key: string) => { stored.delete(key); } };
beforeEach(() => { stored.clear(); vi.stubGlobal("localStorage", storage); });
afterEach(() => { vi.unstubAllGlobals(); });

const token = (claims: unknown): string => `e30.${btoa(JSON.stringify(claims)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}.c2ln`;
const notice = (id: string, more: Partial<BrowserNotificationItem> = {}): BrowserNotificationItem => ({ id, title: id, message: "fertig", level: "info", createdAt: "2027-01-15T08:00:00.000Z", source: "server", ...more });

it("reads whose sign-in it is, and nothing from what is none", () => {
  for (const sub of ["mira", "a", "ab", "a???>>>"]) expect(accountOf(token({ sub }))).toBe(sub);
  for (const none of ["", "key", "a.b", "a.%%%.c", token({}), token({ sub: "" }), token({ sub: 7 }), token(null)]) expect(accountOf(none), none).toBeUndefined();
});

it("keeps the notices of the gateway for one account, and of the page's own none", () => {
  keepNews("mira", { since: "2027-01-15T08:00:00.000Z", news: [notice("Bericht", { targetPath: "/jobs", sticky: true }), notice("prompt:a1", { source: "local" }), notice("Entwurf", { action: { label: "Nochmal", run: () => {} } })] });
  const { since, news } = keptNews("mira");
  expect(since).toBe("2027-01-15T08:00:00.000Z");
  expect(news).toEqual([
    { id: "Bericht", title: "Bericht", message: "fertig", level: "info", createdAt: "2027-01-15T08:00:00.000Z", targetPath: "/jobs", sticky: true },
    { id: "Entwurf", title: "Entwurf", message: "fertig", level: "info", createdAt: "2027-01-15T08:00:00.000Z" },
  ]);
  expect(keptNews("jonas")).toEqual({ news: [] });
  keepNews("jonas", { since: undefined, news: [] });
  expect([keptNews("jonas"), keptNews("mira")]).toEqual([{ news: [] }, { news: [] }]);
});

it("is gone when it is to be forgotten", () => {
  keepNews("mira", { since: undefined, news: [notice("Bericht")] });
  forgetKeptNews();
  expect([keptNews("mira"), stored.size]).toEqual([{ news: [] }, 0]);
});

it("does without what it cannot read, and without a place to keep it", () => {
  for (const spoiled of ["", "{", "null", "[]", '{"of":"mira","news":"x","since":5}']) {
    stored.set("sai_companion", spoiled);
    expect(keptNews("mira"), spoiled).toEqual({ news: [] });
  }
  const refuse = () => { throw new Error("denied"); };
  vi.stubGlobal("localStorage", { getItem: refuse, setItem: refuse, removeItem: refuse });
  keepNews("mira", { since: undefined, news: [notice("Bericht")] });
  forgetKeptNews();
  expect(keptNews("mira")).toEqual({ news: [] });
});
