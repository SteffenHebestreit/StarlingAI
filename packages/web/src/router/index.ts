import { createRouter, createWebHistory } from "vue-router";
import { extensionRoutes } from "@/extensions/registry";

declare module "vue-router" {
  interface RouteMeta {
    /**
     * How the app shell frames the page. Absent: the dashboard shell (header, navigation, toasts,
     * command palette, ...). "bare": the page alone, over the whole viewport — see
     * layout/routeLayout.ts and src/extensions/README.md.
     */
    layout?: "bare";
  }
}

const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: "/", component: () => import("@/pages/Chat.vue") },
    { path: "/audit", component: () => import("@/pages/AuditLog.vue") },
    { path: "/jobs", component: () => import("@/pages/Jobs.vue") },
    { path: "/sessions", component: () => import("@/pages/Sessions.vue") },
    { path: "/agents", component: () => import("@/pages/Settings.vue") },
    { path: "/settings", component: () => import("@/pages/Settings.vue") },
    { path: "/swarm", component: () => import("@/pages/SwarmDashboard.vue") },
    { path: "/missions", component: () => import("@/pages/Missions.vue") },
    { path: "/memory", component: () => import("@/pages/MemoryInspector.vue") },
    { path: "/skills", component: () => import("@/pages/Skills.vue") },
    { path: "/documents", component: () => import("@/pages/Documents.vue") },
    { path: "/knowledge", component: () => import("@/pages/KnowledgeBases.vue") },
    { path: "/catalog", component: () => import("@/pages/Agents.vue") },
    { path: "/federation", component: () => import("@/pages/Federation.vue") },
    { path: "/users", component: () => import("@/pages/Users.vue") },
    { path: "/plugins", component: () => import("@/pages/Plugins.vue") },
    { path: "/mcp", component: () => import("@/pages/McpServers.vue") },
    { path: "/a2a", component: () => import("@/pages/A2APeers.vue") },
    { path: "/computers", component: () => import("@/pages/Computers.vue") },
    { path: "/cost", component: () => import("@/pages/Cost.vue") },
    { path: "/models", component: () => import("@/pages/Models.vue") },
    // An interface that is no chat, for trying it out: one caption and a stage beside it (src/stage/).
    { path: "/stage", component: () => import("@/pages/Stage.vue"), meta: { layout: "bare" } },
    // The same conversation as a figure that stands freely on the desktop, in the desktop app (src/companion/).
    { path: "/companion", component: () => import("@/pages/Companion.vue"), meta: { layout: "bare" } },
    { path: "/definitions", redirect: "/agents" },
    { path: "/config-assistant", redirect: "/agents" },
    // Fork-owned web extensions (src/extensions/<name>/) contribute routes
    // here — after every core route, ahead of the catch-all.
    ...extensionRoutes(),
    { path: "/:pathMatch(.*)*", redirect: "/" },
  ],
});

export default router;
