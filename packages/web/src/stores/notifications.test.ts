import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useNotificationStore } from "./notifications";

beforeEach(() => setActivePinia(createPinia()));

describe("the system's own notices", () => {
  const shown: string[] = [];
  const allow = (permission: NotificationPermission): void => {
    const Notice = class { static readonly permission = permission; onclick = null; constructor(title: string) { shown.push(title); } close() {} };
    vi.stubGlobal("Notification", Notice);
    vi.stubGlobal("window", { Notification: Notice, focus() {} });
  };
  beforeEach(() => { shown.length = 0; vi.stubGlobal("document", { visibilityState: "hidden" }); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("come as the browser allows them at that moment, not as it did when the page was loaded", () => {
    allow("denied");
    const store = useNotificationStore();
    store.pushServerNotification({ title: "eins", message: "fertig" });
    allow("granted");
    store.pushServerNotification({ title: "zwei", message: "fertig" });
    allow("denied");
    store.pushServerNotification({ title: "drei", message: "fertig" });
    expect([shown, store.permission]).toEqual([["zwei"], "denied"]);
    store.clear();
  });
});

describe("notification actions", () => {
  it("keeps a toast's own button with it", () => {
    const store = useNotificationStore();
    const run = vi.fn();
    store.pushLocalNotification({ id: "update", title: "New version", message: "Reload to use it.", sticky: true, action: { label: "Reload", run } });
    expect(store.items[0]?.action?.label).toBe("Reload");
    store.items[0]?.action?.run();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("says whether the one to take down was still up", () => {
    const store = useNotificationStore();
    store.pushLocalNotification({ id: "update", title: "New version", message: "Reload to use it.", sticky: true });
    expect(store.dismiss("update")).toBe(true);
    // Put away by the person meanwhile.
    expect(store.dismiss("update")).toBe(false);
  });

  it("has no button unless one is given, or when it has no label", () => {
    const store = useNotificationStore();
    store.pushLocalNotification({ id: "plain", title: "Saved", message: "Done.", sticky: true });
    store.pushLocalNotification({ id: "blank", title: "Saved", message: "Done.", sticky: true, action: { label: "  ", run: () => {} } });
    expect(store.items.map((item) => item.action)).toEqual([undefined, undefined]);
  });
});
