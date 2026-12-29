import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useAuthStore } from "./auth";
import { useGatewayStore } from "./gateway";
import { useNotificationStore } from "./notifications";

beforeEach(() => { setActivePinia(createPinia()); });
afterEach(() => { vi.unstubAllGlobals(); });

it("signing out leaves nothing of theirs in the corner for whoever signs in next", () => {
  const notifications = useNotificationStore();
  useGatewayStore().token = "t0k";
  // A message of theirs that did not go out, and that nothing else takes down.
  notifications.pushLocalNotification({ title: "Not sent", message: "Lade den Chor in den Saal ein.", level: "error", sticky: true });
  // And what the figure on the desktop has kept for them.
  const forgotten: string[] = [];
  vi.stubGlobal("localStorage", { removeItem: (key: string) => { forgotten.push(key); } });
  useAuthStore().signOut();
  expect(notifications.items).toEqual([]);
  expect(forgotten).toContain("sai_companion");
  expect(useGatewayStore().token).toBe("");
});
