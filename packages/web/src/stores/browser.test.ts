import { createPinia, setActivePinia } from "pinia";
import { reactive } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useBrowserStore, type BrowserSession } from "./browser";

/** What the gateway answers. */
const world = vi.hoisted(() => ({ gateway: undefined as unknown as { connected: boolean }, enabled: true, sessions: [] as unknown[] }));
vi.mock("./gateway", () => ({ useGatewayStore: () => world.gateway }));
const answer = (path: string): unknown => (path.endsWith("/config") ? { enabled: world.enabled, reachable: true } : world.sessions);

beforeEach(() => {
  vi.useFakeTimers();
  setActivePinia(createPinia());
  Object.assign(world, { enabled: true, sessions: [], gateway: reactive({ connected: true, authorizedFetch: async (path: string) => ({ json: async () => answer(path) }) }) });
});
afterEach(() => { vi.useRealTimers(); });

const session = (id: string, more: Partial<BrowserSession> = {}): BrowserSession => ({ id, agentName: "browser_agent", state: "assist_requested", createdAt: 1, updatedAt: 1, assistRequestedAt: 1, ...more });
/** As long as it takes until the page has asked again. */
const askedAgain = () => vi.advanceTimersByTimeAsync(12_000);

it("comes up once for each request for a hand: put away, it stays away, after the connection was lost as well", async () => {
  const browser = useBrowserStore();
  world.sessions = [session("b1")];
  await askedAgain();
  expect([browser.newRequest(), browser.newRequest()]).toEqual([true, false]);
  world.gateway.connected = false;
  await askedAgain();
  world.gateway.connected = true;
  await askedAgain();
  expect(browser.newRequest()).toBe(false);
  // Another browser, and the same one later on, for something else.
  world.sessions = [session("b1"), session("b2")];
  await askedAgain();
  expect([browser.newRequest(), browser.newRequest()]).toEqual([true, false]);
  world.sessions = [session("b1", { state: "active_resolved" })];
  await askedAgain();
  expect(browser.newRequest()).toBe(false);
  world.sessions = [session("b1", { assistRequestedAt: 2 })];
  await askedAgain();
  expect(browser.newRequest()).toBe(true);
});

it("is over with the last browser, and not because the gateway could not be asked", async () => {
  const browser = useBrowserStore();
  world.sessions = [session("b1", { state: "active" })];
  await askedAgain();
  browser.shown = true;
  world.enabled = false;
  await askedAgain();
  world.enabled = true;
  await askedAgain();
  expect(browser.shown).toBe(true);
  world.sessions = [session("b1", { state: "stopped" })];
  await askedAgain();
  expect(browser.shown).toBe(false);
});
