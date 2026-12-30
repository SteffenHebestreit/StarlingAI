import { expect, it, vi } from "vitest";
import { createSSRApp, effectScope, nextTick, reactive, ref, ssrContextKey } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";

/** The address of the stage, with a real router. What is on the stage (stage/useStage.ts) is invented here. */
const world = vi.hoisted(() => ({ gateway: { currentSessionId: null as string | null }, goOnWith: undefined as string | undefined }));
vi.mock("@/stage/useStage", () => ({ useStage: ({ goOnWith }: { goOnWith?: string }) => { world.goOnWith = goOnWith; return { gateway: world.gateway, scene: ref({ standing: [] }) }; } }));
vi.mock("@/stores/auth", () => ({ useAuthStore: () => ({}) }));
vi.mock("@/composables/useEscapeToClose", () => ({ useEscapeToClose: () => {} }));
// What draws, or shows a computer's screen, needs a browser as soon as it is loaded.
vi.mock("@/components/AvatarCanvas.vue", () => ({ default: {} }));
vi.mock("@/components/OrbCanvas.vue", () => ({ default: {} }));
vi.mock("@/components/OperatorRequestsDock.vue", () => ({ default: {} }));
vi.mock("@/stage/ScreenCard.vue", () => ({ default: {} }));
const Stage = (await import("./Stage.vue")).default as unknown as { setup: (props: object, context: { expose: () => void }) => unknown };

it("names a conversation in its address only until the page is in it: loaded anew, it goes on with the one it was in", async () => {
  // Opened by the app, or gone to from a page of the dashboard that was in this conversation already.
  for (const before of ["own", "wanted", null]) {
    world.gateway = reactive({ currentSessionId: before });
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/stage", component: {} }] });
    await router.push("/stage?session=wanted&more=1");
    const page = effectScope();
    createSSRApp({}).use(router).provide(ssrContextKey, {}).runWithContext(() => page.run(() => Stage.setup({}, { expose: () => {} })));
    expect(world.goOnWith).toBe("wanted");
    const settle = async () => { await nextTick(); await new Promise((done) => { setTimeout(done, 0); }); };
    await settle();
    expect(router.currentRoute.value.fullPath, `in ${before} until then`).toBe(before === "wanted" ? "/stage?more=1" : "/stage?session=wanted&more=1");
    world.gateway.currentSessionId = "wanted";
    await settle();
    expect(router.currentRoute.value.fullPath).toBe("/stage?more=1");
    page.stop();
  }
});
