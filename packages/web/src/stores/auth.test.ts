import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { nextTick } from "vue";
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

it("whoever signs in first finds what the page itself had to say", async () => {
  const gateway = useGatewayStore();
  gateway.token = "";
  useAuthStore();
  useNotificationStore().pushLocalNotification({ title: "New version available", message: "Reload to use it.", sticky: true });
  gateway.token = "t0k";
  await nextTick();
  expect(useNotificationStore().items).toHaveLength(1);
});

it("what stands in the corner goes when somebody else signs in, and stays for somebody whose sign-in had only run out", async () => {
  const signIn = async (sub: string, turn = 1) => { gateway.token = sub && `head.${btoa(JSON.stringify({ sub, iat: turn }))}.signature`; await nextTick(); };
  const gateway = useGatewayStore();
  const notifications = useNotificationStore();
  await signIn("mira");
  useAuthStore();
  notifications.pushServerNotification({ title: "Job failed", message: "Der Wochenbericht ist nicht fertig geworden.", sticky: true });
  await signIn("mira", 2); await signIn(""); await signIn("mira", 3);
  expect(notifications.items).toHaveLength(1);
  await signIn(""); await signIn("jonas");
  expect(notifications.items).toEqual([]);
  // Switched from one to the other, without a sign-out between.
  notifications.pushServerNotification({ title: "Job failed", message: "Die Liste fehlt.", sticky: true });
  await signIn("mira");
  expect(notifications.items).toEqual([]);
});
