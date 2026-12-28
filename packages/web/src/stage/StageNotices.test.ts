import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";
import { createSSRApp } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import { renderToString } from "vue/server-renderer";
import { useGatewayStore } from "@/stores/gateway";
import { useNotificationStore } from "@/stores/notifications";
import StageNotices from "./StageNotices.vue";

const page = { template: "<div />" };
let pinia: ReturnType<typeof createPinia>;
beforeEach(() => { pinia = createPinia(); setActivePinia(pinia); });

async function draw(): Promise<string> {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/", component: page }, { path: "/jobs", component: page }] });
  return renderToString(createSSRApp(StageNotices, { language: "de" }).use(pinia).use(router));
}

describe("what the page tells beside the stage", () => {
  it("is nothing where there is nothing to tell", async () => {
    expect(await draw()).not.toContain("st-notice");
  });

  it("is a notice as text, the latest three, with a way to what it is about", async () => {
    const notices = useNotificationStore();
    for (const at of [1, 2, 3, 4]) notices.pushLocalNotification({ id: `n${at}`, title: `Hinweis ${at}`, message: "<b>zu spät</b>", sticky: true });
    notices.pushLocalNotification({ id: "n4", title: "Freigabe", message: "wartet", sessionId: "other", targetPath: "/", sticky: true });
    const html = await draw();
    expect(html.match(/role="status"/g)).toHaveLength(3);
    expect(html).toContain("&lt;b&gt;zu spät&lt;/b&gt;");
    expect(html).not.toContain("Hinweis 1");
    expect(html.match(/Öffnen/g)).toHaveLength(1);
  });

  it("leads from a job's notice to the jobs, not into the job's own conversation", async () => {
    useNotificationStore().pushLocalNotification({ title: "Auftrag", message: "fertig", sessionId: "job-session", targetPath: "/jobs", sticky: true });
    const html = await draw();
    expect(html).toContain('<a href="/jobs" class="st-link">Öffnen</a>');
    expect(html).not.toMatch(/<button[^>]*>Öffnen/);
  });

  it("offers no way to the conversation that is on the page", async () => {
    const gateway = useGatewayStore();
    gateway.currentSessionId = "here";
    useNotificationStore().pushLocalNotification({ title: "Frage", message: "wartet", sessionId: "here", targetPath: "/", sticky: true });
    expect(await draw()).not.toContain("Öffnen");
  });

  it("does not say a second time what stands on a card of the page, and does say what has no card there", async () => {
    const gateway = useGatewayStore();
    gateway.currentSessionId = "here";
    Object.defineProperty(gateway, "pendingApproval", { value: { approvalId: "a1" } });
    Object.defineProperty(gateway, "pendingInputRequest", { value: { inputId: "q1" } });
    for (const id of ["a1", "q1", "a2"]) {
      useNotificationStore().pushLocalNotification({ id: `prompt:${id}`, title: `Wartet ${id}`, message: "wartet", sessionId: "here", category: "approval", sticky: true });
    }
    const html = await draw();
    expect(html.match(/Wartet a2/g)).toHaveLength(1);
    expect(html).not.toMatch(/Wartet (?:a1|q1)/);
  });

  it("is also that no model answers, or that the account may not", async () => {
    const gateway = useGatewayStore();
    gateway.modelUnreachable = true;
    expect(await draw()).toContain("kein Modell erreichbar");
    gateway.modelUnreachable = false;
    gateway.accessDenied = true;
    expect(await draw()).toContain("keinen Zugang");
  });
});
