import { beforeEach, expect, it, vi } from "vitest";
import { createSSRApp, effectScope, nextTick, reactive, ssrContextKey, type Ref } from "vue";
import { renderToString } from "vue/server-renderer";
import { needAHand } from "@/companion/told";
import type { PendingApproval, PendingLongRunning } from "@/stores/operatorRequests";
import OperatorRequestsDock from "./OperatorRequestsDock.vue";

/** What the dock shows when it comes onto a page. The two stores behind it are invented. */
const world = vi.hoisted(() => ({ approvals: [] as unknown[], longRunning: [] as unknown[], sessions: [] as Array<{ id: string; state: string }>, cameUp: [] as string[], live: { shown: false } }));
vi.mock("../stores/operatorRequests", () => ({ useOperatorRequestsStore: () => ({ approvals: world.approvals, longRunning: world.longRunning, respondError: () => undefined, isResponding: () => false }) }));
vi.mock("../stores/browser", async () => {
  const live = (await import("vue")).reactive(world.live);
  const waiting = () => world.sessions.filter(({ state }) => state === "assist_requested");
  const newRequest = () => { const fresh = waiting().filter(({ id }) => !world.cameUp.includes(id)); world.cameUp.push(...fresh.map(({ id }) => id)); return fresh.length > 0; };
  return { useBrowserStore: () => ({ enabled: true, activeSessions: world.sessions, awaitingAssist: waiting(), get shown() { return live.shown; }, set shown(shown) { live.shown = shown; }, newRequest }) };
});
vi.mock("./BrowserSessionPanel.vue", () => ({ default: { render: () => "the live screen" } }));
/** What has the focus. Nothing else of a page is here. */
class HTMLElement { isConnected = true; focus = (): void => { page.activeElement = this; }; }
const page: { activeElement: HTMLElement | null } = { activeElement: null };
vi.stubGlobal("HTMLElement", HTMLElement); vi.stubGlobal("document", page);
beforeEach(() => { Object.assign(world, { approvals: [], longRunning: [], sessions: [], cameUp: [] }); reactive(world.live).shown = false; page.activeElement = null; });

async function draw(props: { inPlace?: boolean } = {}) {
  const context: { teleports?: Record<string, string> } = {};
  const dock = await renderToString(createSSRApp(OperatorRequestsDock, props), context);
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
  reactive(world.live).shown = false;
  const watched = await draw();
  expect(watched.over).not.toContain("the live screen");
  expect(watched.dock).toContain("1 live browser");
});

it("comes with a new connection as it was left: what was put away stays away, and what was open is open", async () => {
  world.sessions = [browser("assist_requested")];
  expect((await draw()).over).toContain("the live screen");
  expect((await draw()).over, "open").toContain("the live screen");
  reactive(world.live).shown = false;
  const left = await draw();
  expect(left.over, "put away").not.toContain("the live screen");
  expect(left.dock).toContain("1 request");
  world.sessions = [browser("assist_requested"), { ...browser("assist_requested"), id: "b2" }];
  expect((await draw()).over, "another one").toContain("the live screen");
});

it("shows the live browser in the page itself where the page's own cards are to lie over it", async () => {
  world.sessions = [browser("assist_requested")];
  const { dock, over } = await draw({ inPlace: true });
  expect(dock).toContain("the live screen");
  expect(over).not.toContain("the live screen");
});

it("hands the focus to the live browser, and back to what had it before anything moved for it", async () => {
  const { setup } = OperatorRequestsDock as unknown as { setup: (props: object, context: { expose: () => void }) => { showBrowser: Ref<boolean>; browserDialog: Ref<HTMLElement | null> } };
  const scope = effectScope();
  const { showBrowser, browserDialog } = createSSRApp({}).provide(ssrContextKey, {}).runWithContext(() => scope.run(() => setup({}, { expose: () => {} }))!);
  const [field, dialog] = [new HTMLElement(), new HTMLElement()];
  for (const gone of [false, true]) {
    page.activeElement = field;
    showBrowser.value = true;
    // The card with the field moves over the live browser before anything else is told of it.
    page.activeElement = null;
    browserDialog.value = dialog; await nextTick();
    expect(page.activeElement).toBe(dialog);
    field.isConnected = !gone;
    showBrowser.value = false; browserDialog.value = null; await nextTick();
    expect(page.activeElement).toBe(gone ? dialog : field);
  }
  scope.stop();
});

it("tells the page which browsers it shows because they need a hand, for as long as it is there", async () => {
  world.sessions = [browser("active"), { ...browser("assist_requested"), id: "b2" }];
  const page = effectScope();
  const { setup } = OperatorRequestsDock as unknown as { setup: (props: object, context: { expose: () => void }) => unknown };
  createSSRApp({}).provide(ssrContextKey, {}).runWithContext(() => page.run(() => setup({}, { expose: () => {} })));
  expect(needAHand.value).toEqual(["b2"]);
  page.stop();
  expect(needAHand.value).toEqual([]);
});

it("says that something in it asks, which brings it over an open preview, and that a browser which only runs does not", async () => {
  for (const [what, asks] of [[{ approvals: [approval] }, true], [{ longRunning: [run] }, true], [{ sessions: [browser("assist_requested")] }, true], [{ sessions: [browser("active")] }, false]] as const) {
    Object.assign(world, { approvals: [], longRunning: [], sessions: [], cameUp: [] }, what);
    expect((await draw()).asks, JSON.stringify(what)).toEqual(asks ? ["operator-dock operator-dock--asked", " data-asks"] : ["operator-dock", ""]);
  }
});

it("shows what a scene's or somebody else's call would be given, whole, before it offers the yes", async () => {
  for (const kind of ["channel", "routed"] as const) {
    world.approvals = [{ ...approval, kind, requester: "patty" }];
    // Open, as it is once somebody has clicked on the pill, or something has come while the page was there.
    Object.assign(world, { sessions: [browser("assist_requested")], cameUp: [] });
    const { dock } = await draw();
    expect([...dock.matchAll(/<dt[^>]*>([^<]*)<\/dt><dd[^>]*>([^<]*)<\/dd>/g)].map(([, name, value]) => [name, value])).toEqual([["to", "mira@example.org"], ["text", "Hallo\nMira"]]);
    expect(dock.indexOf("mira@example.org")).toBeLessThan(dock.indexOf("Approve</button>"));
  }
  Object.assign(world, { approvals: [{ ...approval, args: undefined }], cameUp: [] });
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
