import { beforeEach, expect, it, vi } from "vitest";
import { createSSRApp, effectScope, reactive, ssrContextKey, type Ref } from "vue";
import { renderToString } from "vue/server-renderer";
import type { PendingApproval, PendingLongRunning } from "@/stores/operatorRequests";
import OperatorRequestsDock from "./OperatorRequestsDock.vue";

/** What the dock shows when it comes onto a page. The two stores behind it are invented. */
const world = vi.hoisted(() => ({ approvals: [] as unknown[], longRunning: [] as unknown[], sessions: [] as Array<{ id: string; state: string }> }));
vi.mock("../stores/operatorRequests", () => ({ useOperatorRequestsStore: () => ({ approvals: world.approvals, longRunning: world.longRunning, respondError: () => undefined, isResponding: () => false }) }));
vi.mock("../stores/browser", () => ({ useBrowserStore: () => ({ enabled: true, activeSessions: world.sessions, awaitingAssist: world.sessions.filter(({ state }) => state === "assist_requested") }) }));
vi.mock("./BrowserSessionPanel.vue", () => ({ default: { render: () => "the live screen" } }));
beforeEach(() => { Object.assign(world, { approvals: [], longRunning: [], sessions: [] }); });

async function draw() {
  const context: { teleports?: Record<string, string> } = {};
  const dock = await renderToString(createSSRApp(OperatorRequestsDock), context);
  return { dock, over: context.teleports?.["body"] ?? "", asks: /^<div class="([^"]*)"( data-asks)?/.exec(dock)?.slice(1).map((part) => part ?? "") };
}
const browser = (state: string) => ({ id: "b1", agentName: "browser_agent", state, page: "https://example.org", assistReason: "Solve the captcha" });
const approval = { id: "a1", toolName: "mail_send", createdAt: "2027-01-15T08:00:00.000Z", args: { to: "mira@example.org", text: "Hallo\nMira" } } satisfies PendingApproval;
const run = { id: "r1", agentName: "researcher", runSessionId: "s", reason: "long", state: "pending", elapsedMs: 1, completionTokens: 1, iterations: 1, createdAt: 1, updatedAt: 1 } satisfies PendingLongRunning;

it("opens the live browser by itself when it comes onto a page that was opened because one needs a hand", async () => {
  world.sessions = [browser("assist_requested")];
  const { dock, over } = await draw();
  expect(over).toContain("the live screen");
  expect(dock).toContain("Needs you: Solve the captcha");
  // One that only runs can be watched. It opens nothing by itself.
  world.sessions = [browser("active")];
  const watched = await draw();
  expect(watched.over).not.toContain("the live screen");
  expect(watched.dock).toContain("1 live browser");
});

it("says that something in it asks, which brings it over an open preview, and that a browser which only runs does not", async () => {
  for (const [what, asks] of [[{ approvals: [approval] }, true], [{ longRunning: [run] }, true], [{ sessions: [browser("assist_requested")] }, true], [{ sessions: [browser("active")] }, false]] as const) {
    Object.assign(world, { approvals: [], longRunning: [], sessions: [] }, what);
    expect((await draw()).asks, JSON.stringify(what)).toEqual(asks ? ["operator-dock operator-dock--asked", " data-asks"] : ["operator-dock", ""]);
  }
});

it("shows what a scene's or somebody else's call would be given, whole, before it offers the yes", async () => {
  for (const kind of ["channel", "routed"] as const) {
    world.approvals = [{ ...approval, kind, requester: "patty" }];
    // Open, as it is once somebody has clicked on the pill, or something has come while the page was there.
    world.sessions = [browser("assist_requested")];
    const { dock } = await draw();
    expect([...dock.matchAll(/<dt[^>]*>([^<]*)<\/dt><dd[^>]*>([^<]*)<\/dd>/g)].map(([, name, value]) => [name, value])).toEqual([["to", "mira@example.org"], ["text", "Hallo\nMira"]]);
    expect(dock.indexOf("mira@example.org")).toBeLessThan(dock.indexOf("Approve</button>"));
  }
  world.approvals = [{ ...approval, args: undefined }];
  expect((await draw()).dock).toContain("No arguments");
});

it("takes no answer for what has only just come under the hand: the next one once one is answered, and the lowest one when the pill opens", async () => {
  Object.assign(world, { approvals: [approval], longRunning: [run], sessions: [browser("assist_requested")] });
  expect((await draw()).dock.match(/<button[^>]* dock-btn[^>]* disabled[ >]/g), "all of them when it is drawn").toHaveLength(5);

  vi.useFakeTimers();
  const approvals = reactive([approval, { ...approval, id: "a2" }]);
  const longRunning = reactive([run, { ...run, id: "r2" }]);
  Object.assign(world, { approvals, longRunning, sessions: [] });
  const page = effectScope();
  const { setup } = OperatorRequestsDock as unknown as { setup: (props: object, context: { expose: () => void }) => unknown };
  const { open, ready } = createSSRApp({}).provide(ssrContextKey, {}).runWithContext(() => page.run(() => setup({}, { expose: () => {} }))) as { open: Ref<boolean>; ready: Ref<boolean> };
  /** Whether it takes an answer at once, for the second click of a double click, and once somebody can have read it. */
  const takes = async (): Promise<boolean[]> => { const taken = [ready.value]; for (const ms of [300, 400]) { await vi.advanceTimersByTimeAsync(ms); taken.push(ready.value); } return taken; };
  open.value = false;
  expect(await takes()).toEqual([false, false, false]);
  for (const [what, change] of [["the pill", () => { open.value = true; }], ["answered", () => { approvals.shift(); }], ["another one", () => { approvals.push({ ...approval, id: "a3" }); }], ["a run", () => { longRunning.shift(); }]] as const) {
    change();
    expect(await takes(), what).toEqual([false, false, true]);
  }
  // Asked for again every two seconds, the same ones are the same.
  approvals.splice(0, 2, ...approvals.map((one) => ({ ...one })));
  expect(await takes()).toEqual([true, true, true]);
  page.stop();
  vi.useRealTimers();
});
