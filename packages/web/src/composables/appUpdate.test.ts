import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { effectScope, ref } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import {
  appUpdateNotice,
  appUpdatePending,
  appUpdateStep,
  applyAppUpdate,
  browserUpdateEffects,
  holdAppUpdate,
  holdAppUpdateDuring,
  serviceWorkerHooks,
  trackTyping,
  trackUse,
  watchAppUpdate,
  type AppUpdateNotice,
  type AppUpdatePage,
} from "./appUpdate";

const page = (meta: AppUpdatePage["meta"], hidden = false): AppUpdatePage => ({ used: true, hidden, meta });

/** Let the router run its guards (they chain on promises). */
const settle = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });

describe("appUpdateStep", () => {
  it("offers a reload on a page with the shell that someone is using", () => {
    expect(appUpdateStep(page({}))).toBe("notify");
    expect(appUpdateStep(page(undefined))).toBe("notify");
  });

  it("reloads a tab in the background at once, as before", () => {
    expect(appUpdateStep(page({}, true))).toBe("reload");
  });

  it("leaves a tab in the background as it is while text somebody typed stands in it: the notice waits for them", () => {
    expect(appUpdateStep({ ...page({}, true), typed: true })).toBe("notify");
    expect(appUpdateStep({ ...page({ layout: "bare" }, true), typed: true })).toBe("defer");
  });

  it("neither asks nor reloads on a bare page that someone is using, visible or not", () => {
    expect(appUpdateStep(page({ layout: "bare" }))).toBe("defer");
    expect(appUpdateStep(page({ layout: "bare" }, true))).toBe("defer");
  });

  it("neither asks nor reloads while something would be lost, visible or not", () => {
    expect(appUpdateStep({ ...page({}), held: true })).toBe("defer");
    expect(appUpdateStep({ ...page({}, true), held: true })).toBe("defer");
  });

  it("reads the layout as exact text: anything else keeps the shell's behaviour", () => {
    for (const layout of ["Bare", "full", "", 1, true, null]) {
      expect(appUpdateStep(page({ layout }))).toBe("notify");
    }
  });

  it("reloads while nobody has used the page, bare or not: there is nothing to lose", () => {
    expect(appUpdateStep({ used: false, hidden: false, meta: { layout: "bare" } })).toBe("reload");
    expect(appUpdateStep({ used: false, hidden: false, meta: {} })).toBe("reload");
  });

  it("waits all the same while something would be lost: one can speak to a page without touching it", () => {
    expect(appUpdateStep({ used: false, held: true, hidden: false, meta: {} })).toBe("defer");
    expect(appUpdateStep({ used: false, held: true, hidden: true, meta: { layout: "bare" } })).toBe("defer");
  });
});

describe("trackUse", () => {
  it("notes the first pointer, touch or key press, and nothing else", () => {
    for (const type of ["pointerdown", "touchstart", "keydown"]) {
      const target = new EventTarget();
      const used = trackUse(target);
      target.dispatchEvent(new Event("pointermove"));
      target.dispatchEvent(new Event("scroll"));
      expect(used()).toBe(false);
      target.dispatchEvent(new Event(type));
      expect(used()).toBe(true);
    }
  });

  it("stops listening after the first press", () => {
    const target = new EventTarget();
    const remove = vi.spyOn(target, "removeEventListener");
    trackUse(target);
    target.dispatchEvent(new Event("keydown"));
    expect(remove).toHaveBeenCalledTimes(3);
  });
});

describe("trackTyping", () => {
  /** A field of the page, and its `input` event as it reaches the window. */
  function field(type?: string) {
    const element = { isConnected: true, value: "", ...(type ? { type } : {}) };
    const enter = (target: EventTarget, value: string) => {
      element.value = value;
      const event = new Event("input");
      Object.defineProperty(event, "target", { value: element });
      target.dispatchEvent(event);
    };
    return { element, enter };
  }

  it("knows of text that stands in a field, until it is sent, cleared or gone with its dialog", () => {
    const target = new EventTarget();
    const typed = trackTyping(target);
    expect(typed()).toBe(false);
    const [note, name] = [field("textarea"), field("text")];
    note.enter(target, "Der Saal ist");
    name.enter(target, "Mira");
    expect(typed()).toBe(true);
    note.element.value = "";
    expect(typed()).toBe(true);
    name.element.isConnected = false;
    expect(typed()).toBe(false);
    // Typed into once more.
    note.enter(target, "Der Saal ist frei.");
    expect(typed()).toBe(true);
  });

  it("does not take a switch or a choice for text", () => {
    const target = new EventTarget();
    const typed = trackTyping(target);
    for (const type of ["checkbox", "radio", "range", "color", "file", "select-one"]) field(type).enter(target, "on");
    target.dispatchEvent(new Event("input"));
    expect(typed()).toBe(false);
  });
});

describe("appUpdateNotice", () => {
  it("speaks the browser's language and its button reloads", () => {
    const reload = vi.fn();
    const en = appUpdateNotice("en", reload);
    const de = appUpdateNotice("de", reload);
    expect(en).toMatchObject({ id: "app-update", title: "New version available", action: { label: "Reload" } });
    expect(de).toMatchObject({ id: "app-update", title: "Neue Version verfügbar", action: { label: "Neu laden" } });
    expect(de.message).not.toBe(en.message);
    expect(reload).not.toHaveBeenCalled();
    de.action.run();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("serviceWorkerHooks", () => {
  it("hands the moment the new build has taken over to the page, and lets a waiting build take over", () => {
    const onNewBuild = vi.fn();
    const skipWaiting = vi.fn();
    const hooks = serviceWorkerHooks(onNewBuild, skipWaiting);
    expect(hooks.onNeedReload).toBe(onNewBuild);
    expect(skipWaiting).not.toHaveBeenCalled();
    hooks.onNeedRefresh();
    expect(skipWaiting).toHaveBeenCalledTimes(1);
    expect(onNewBuild).not.toHaveBeenCalled();
  });
});

describe("browserUpdateEffects", () => {
  const toasts = { notify: vi.fn(), dismiss: vi.fn() };

  function fakeWindow() {
    const document = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
    const win = Object.assign(new EventTarget(), { location: { reload: vi.fn(), assign: vi.fn() }, document });
    return { win, document };
  }

  it("reloads, loads and reads the tab's visibility through the window", () => {
    const { win, document } = fakeWindow();
    const effects = browserUpdateEffects(win, toasts);
    effects.reload();
    effects.load("/jobs?x=1");
    expect(win.location.reload).toHaveBeenCalledTimes(1);
    expect(win.location.assign).toHaveBeenCalledWith("/jobs?x=1");
    expect(effects.hidden()).toBe(false);
    document.visibilityState = "hidden";
    expect(effects.hidden()).toBe(true);
  });

  it("notes use of the page from the moment it is made", () => {
    const { win } = fakeWindow();
    const effects = browserUpdateEffects(win, toasts);
    expect(effects.used()).toBe(false);
    win.dispatchEvent(new Event("pointerdown"));
    expect(effects.used()).toBe(true);
    expect(effects.typed()).toBe(false);
    const event = new Event("input");
    Object.defineProperty(event, "target", { value: { isConnected: true, value: "Mira" } });
    win.dispatchEvent(event);
    expect(effects.typed()).toBe(true);
  });

  it("tells when the tab goes to the background, not when it comes back", () => {
    const { win, document } = fakeWindow();
    const listener = vi.fn();
    browserUpdateEffects(win, toasts).onHidden(listener);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(listener).not.toHaveBeenCalled();
    document.visibilityState = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("watchAppUpdate", () => {
  const Page = { render: () => null };

  async function setup(start: string, options: { hidden?: boolean; used?: boolean } = {}) {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/", component: Page },
        { path: "/jobs", component: Page },
        { path: "/kiosk", component: Page, meta: { layout: "bare" } },
        { path: "/kiosk/done", component: Page, meta: { layout: "bare" } },
      ],
    });
    const state = { hidden: options.hidden ?? false, used: options.used ?? true, typed: false };
    const notices: AppUpdateNotice[] = [];
    const hiddenListeners: Array<() => void> = [];
    const effects = {
      reload: vi.fn(),
      load: vi.fn(),
      hidden: () => state.hidden,
      used: () => state.used,
      typed: () => state.typed,
      onHidden: (listener: () => void) => { hiddenListeners.push(listener); },
      notify: (notice: AppUpdateNotice) => { notices.push(notice); },
      dismiss: (id: string) => {
        const up = notices.findIndex((notice) => notice.id === id);
        if (up >= 0) notices.splice(up, 1);
        return up >= 0;
      },
      language: () => "en" as const,
    };
    const onNewBuild = watchAppUpdate(router, effects);
    await router.push(start);
    const goHidden = () => {
      state.hidden = true;
      for (const listener of hiddenListeners) listener();
    };
    return { router, effects, notices, onNewBuild, goHidden, state };
  }

  it("puts a notice with a Reload button on a shell page instead of reloading", async () => {
    const { effects, notices, onNewBuild } = await setup("/jobs");
    onNewBuild();
    expect(effects.reload).not.toHaveBeenCalled();
    expect(notices).toHaveLength(1);
    notices[0]!.action.run();
    expect(effects.reload).toHaveBeenCalledTimes(1);
  });

  it("shows no notice on a bare page and loads the new build with the next page change", async () => {
    const { router, effects, notices, onNewBuild } = await setup("/kiosk");
    onNewBuild();
    expect(notices).toHaveLength(0);
    expect(effects.reload).not.toHaveBeenCalled();
    // A query change within the page keeps it as it is.
    await router.push("/kiosk?step=2");
    expect(effects.load).not.toHaveBeenCalled();
    expect(router.currentRoute.value.fullPath).toBe("/kiosk?step=2");
    // The page moves on: a full load of where it was going, not the old bundle's view of it.
    void router.push("/kiosk/done?visit=1");
    await settle();
    expect(effects.load).toHaveBeenCalledWith("/kiosk/done?visit=1");
    expect(router.currentRoute.value.path).toBe("/kiosk");
  });

  it("loads the new build with the next page change when the notice was left alone, and holds that navigation", async () => {
    const { router, effects, onNewBuild } = await setup("/jobs");
    onNewBuild();
    let settled = false;
    void router.push("/").then(() => { settled = true; });
    await settle();
    expect(effects.load).toHaveBeenCalledWith("/");
    expect(effects.reload).not.toHaveBeenCalled();
    // Not cancelled: a cancelled navigation would settle (with a failure) while the page unloads.
    expect(settled).toBe(false);
    expect(router.currentRoute.value.path).toBe("/jobs");
  });

  it("does not undo a Back while the new build loads: the history stays where the user went", async () => {
    const { router, effects, onNewBuild } = await setup("/jobs");
    await router.push("/");
    onNewBuild();
    router.back();
    await settle();
    expect(effects.load).toHaveBeenCalledWith("/jobs");
    // A cancelled Back is undone with history.go(+1), and in a browser that stops the load.
    expect(router.options.history.location).toBe("/jobs");
  });

  it("navigates as usual while no new build is waiting", async () => {
    const { router, effects } = await setup("/kiosk");
    await router.push("/jobs");
    expect(effects.load).not.toHaveBeenCalled();
    expect(router.currentRoute.value.path).toBe("/jobs");
  });

  it("reloads a background tab at once", async () => {
    const { effects, notices, onNewBuild } = await setup("/jobs", { hidden: true });
    onNewBuild();
    expect(effects.reload).toHaveBeenCalledTimes(1);
    expect(notices).toHaveLength(0);
  });

  it("reloads at once while nobody has used the page, even with a page on screen", async () => {
    for (const start of ["/jobs", "/kiosk"]) {
      const { effects, notices, onNewBuild } = await setup(start, { used: false });
      onNewBuild();
      expect(effects.reload).toHaveBeenCalledTimes(1);
      expect(notices).toHaveLength(0);
    }
  });

  it("reloads a shell tab whose notice is still up once it goes to the background", async () => {
    const { effects, onNewBuild, goHidden } = await setup("/jobs");
    onNewBuild();
    expect(effects.reload).not.toHaveBeenCalled();
    goHidden();
    expect(effects.reload).toHaveBeenCalledTimes(1);
  });

  it("leaves a tab in the background alone while something is typed in it, and reloads it the next time", async () => {
    const { effects, notices, onNewBuild, goHidden, state } = await setup("/jobs");
    state.typed = true;
    onNewBuild();
    goHidden();
    expect(effects.reload).not.toHaveBeenCalled();
    expect(notices).toHaveLength(1);
    state.typed = false;
    goHidden();
    expect(effects.reload).toHaveBeenCalledTimes(1);
  });

  /** A component with work on the page, for as long as `busy` says. */
  function work() {
    const busy = ref(true);
    const component = effectScope();
    component.run(() => { holdAppUpdate(() => busy.value); });
    return { busy, gone: () => { component.stop(); } };
  }

  it("leaves the page alone while a turn runs or a message is half typed, and asks once that is over", async () => {
    const { effects, notices, onNewBuild, goHidden } = await setup("/jobs");
    const [turn, typing] = [work(), work()];
    onNewBuild();
    goHidden();
    expect(notices).toEqual([]);
    expect(appUpdatePending.value).toBe(true);
    turn.busy.value = false;
    await settle();
    expect(effects.reload).not.toHaveBeenCalled();
    // The tab is still in the background: nothing is lost any more, and nobody is looking.
    typing.gone();
    await settle();
    expect(effects.reload).toHaveBeenCalledTimes(1);
  });

  it("waits for what is on its way, also when the page it was sent from is left meanwhile", async () => {
    for (const outcome of ["arrives", "fails"]) {
      const { effects, onNewBuild, goHidden } = await setup("/jobs");
      let settleIt!: () => void;
      const message = new Promise<string>((resolve, reject) => { settleIt = () => (outcome === "fails" ? reject(new Error("offline")) : resolve("sent")); });
      const page = effectScope();
      const sending = page.run(() => holdAppUpdateDuring(message))!;
      page.stop();
      onNewBuild();
      goHidden();
      expect(effects.reload).not.toHaveBeenCalled();
      settleIt();
      if (outcome === "fails") await expect(sending).rejects.toThrow("offline");
      else expect(await sending).toBe("sent");
      await settle();
      expect(effects.reload, outcome).toHaveBeenCalledTimes(1);
    }
  });

  it("takes a notice down when a turn starts, and puts it up again when it has ended", async () => {
    const { effects, notices, onNewBuild } = await setup("/jobs");
    onNewBuild();
    expect(notices).toHaveLength(1);
    const turn = work();
    await settle();
    expect(notices).toEqual([]);
    turn.busy.value = false;
    await settle();
    expect(notices).toHaveLength(1);
    expect(effects.reload).not.toHaveBeenCalled();
    turn.gone();
  });

  it("leaves a notice away that the person has put away, until the next new build", async () => {
    const { effects, notices, onNewBuild, goHidden } = await setup("/jobs");
    onNewBuild();
    notices.length = 0; // its close button
    for (let turns = 0; turns < 2; turns += 1) {
      const turn = work();
      await settle();
      turn.gone();
      await settle();
      expect(notices).toEqual([]);
    }
    onNewBuild();
    expect(notices).toHaveLength(1);
    notices.length = 0;
    // The build still waits: a tab nobody looks at loads it, once the turn in it has ended.
    const turn = work();
    await settle();
    goHidden();
    expect(effects.reload).not.toHaveBeenCalled();
    turn.gone();
    await settle();
    expect(effects.reload).toHaveBeenCalledTimes(1);
  });

  it("changes pages within the app while something would be lost, and loads the new build with the one after that", async () => {
    const { router, effects, onNewBuild } = await setup("/jobs");
    const turn = work();
    onNewBuild();
    await router.push("/");
    expect(router.currentRoute.value.path).toBe("/");
    expect(effects.load).not.toHaveBeenCalled();
    turn.gone();
    await settle();
    void router.push("/jobs");
    await settle();
    expect(effects.load).toHaveBeenCalledWith("/jobs");
  });

  it("says nothing at the end of a turn while no new build is waiting", async () => {
    const { effects, notices } = await setup("/jobs", { hidden: true });
    const turn = work();
    await settle();
    turn.gone();
    await settle();
    expect(notices).toEqual([]);
    expect(effects.reload).not.toHaveBeenCalled();
  });

  it("leaves a bare page, and a tab with nothing waiting, alone when it goes to the background", async () => {
    const bare = await setup("/kiosk");
    bare.onNewBuild();
    bare.goHidden();
    expect(bare.effects.reload).not.toHaveBeenCalled();
    const idle = await setup("/jobs");
    idle.goHidden();
    expect(idle.effects.reload).not.toHaveBeenCalled();
  });

  it("lets a bare page load the waiting build at its own moment", async () => {
    const { effects, onNewBuild } = await setup("/kiosk");
    expect(appUpdatePending.value).toBe(false);
    expect(applyAppUpdate()).toBe(false);
    expect(effects.reload).not.toHaveBeenCalled();
    onNewBuild();
    expect(appUpdatePending.value).toBe(true);
    expect(effects.reload).not.toHaveBeenCalled();
    expect(applyAppUpdate()).toBe(true);
    expect(effects.reload).toHaveBeenCalledTimes(1);
  });
});

describe("the wiring", () => {
  const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

  it("main.ts gives registerSW the hooks, never a blocking dialog", () => {
    const main = source("../main.ts");
    const call = main.slice(main.indexOf("registerSW({"));
    expect(call.slice(0, call.indexOf("});"))).toContain("...serviceWorkerHooks(onNewBuild,");
    expect(main).toMatch(/watchAppUpdate\(router, browserUpdateEffects\(window,/);
    // In the code, that is; the comments tell why there is none.
    const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    for (const text of [main, source("./appUpdate.ts")]) expect(code(text)).not.toMatch(/\bconfirm\s*\(/);
  });

  it("the shell holds an update while a turn runs, and the chat page while something is typed or spoken, and until a message is out", () => {
    expect(source("../App.vue")).toMatch(/holdAppUpdate\(\(\) => gateway\.reloadCosts\);/);
    const chat = source("../pages/Chat.vue");
    const holding = /holdAppUpdate\(\(\) => ([^;]*)\);/.exec(chat)![1]!;
    expect(holding.split(" || ").sort()).toEqual(["answerTyped.value", "composerHasContent.value", "multimodalBusy.value", "voiceBusy.value"]);
    // Every way a message leaves the composer.
    expect(chat).toMatch(/function sendMessage\(\): Promise<boolean> \{\s*return holdAppUpdateDuring\(sendFromComposer\(\)\);/);
    expect(chat.match(/sendFromComposer\(\)/g)).toHaveLength(2);
    expect(chat).toMatch(/\bbusy: voiceBusy,/);
  });

  it("the sign-in holds it while the provider's tab is open, and the settings while something is unsaved", () => {
    // The sign-in's own button puts this tab in the background, and its verifier lives in the dialog alone.
    expect(source("../components/ModelConnectModal.vue")).toMatch(/holdAppUpdate\(\(\) => signInUnderway\.value\);/);
    expect(source("../pages/Settings.vue")).toMatch(/holdAppUpdate\(\(\) => hasUnsaved\.value\);/);
  });

  it("main.ts loads the page anew when a chunk of the old build is gone, a stylesheet as well as a script", () => {
    const main = source("../main.ts");
    const pattern = /return \/(Failed to fetch[^\n]*)\/i\.test\(message\);/.exec(main)![1]!;
    for (const message of [
      "Failed to fetch dynamically imported module: https://invented.invalid/assets/Jobs-1.js",
      "Importing a module script failed.",
      "Unable to preload CSS for /assets/Jobs-1.css",
    ]) expect(message).toMatch(new RegExp(pattern, "i"));
    expect("Cannot read properties of undefined").not.toMatch(new RegExp(pattern, "i"));
  });

  it("App.vue puts a toast's button on screen, and the button dismisses the toast and runs the action", () => {
    const app = source("../App.vue");
    expect(app).toMatch(/v-if="item\.action"[\s\S]{0,300}@click="runNotificationAction\(item\)"[\s\S]{0,80}\{\{ item\.action\.label \}\}/);
    const handler = app.slice(app.indexOf("function runNotificationAction("));
    expect(handler.slice(0, handler.indexOf("\n}"))).toMatch(/takeDown\(item\);\s*item\.action\?\.run\(\);/);
  });

  it("App.vue tells the figure on the desktop what they have had before them on the dashboard, and what they take down there", () => {
    const app = source("../App.vue");
    expect(app).toMatch(/const toasts = computed\(\(\) => toastsBeside\(notifications\.items, gateway, needAHand\.value\)\);\s*const \{ takeDown \} = useToldHere\(\(\) => onDashboard\(notifications\.items, toasts\.value, gateway, bareLayout\.value\)\);/);
    expect(app).toMatch(/v-for="item in toasts"/);
    expect(app).toMatch(/@click="takeDown\(item\)"/);
    // By the hand of the person no other way: the figure would come with it again.
    expect(app).not.toMatch(/notifications\.dismiss\(/);
  });

  it("App.vue leaves a notice up until its chat was opened, and takes down no other one in its place", () => {
    // Unsaved settings ask first, and "stay" keeps the page: what the notice is about still waits, or the store took it down.
    const app = source("../App.vue");
    const opening = app.slice(app.indexOf("async function openConversation("));
    const code = opening.slice(0, opening.indexOf("\n}"));
    expect(code.match(/takeDown/g)).toHaveLength(1);
    expect(code).toMatch(/if \(notifications\.items\.find\(\(\{ id \}\) => id === item\.id\) === item\) takeDown\(item\);/);
    expect(code).toMatch(/const failure = await router\.push\(\{ path: "\/" \}\);\s*(?:\/\/[^\n]*\s*)?if \(!isNavigationFailure\(failure, NavigationFailureType\.aborted\)\) dismiss\(\);/);
    expect(code).toMatch(/\} catch \{\s*dismiss\(\);/);
  });
});
