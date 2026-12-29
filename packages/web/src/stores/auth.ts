import { defineStore } from "pinia";
import { computed, ref, watch } from "vue";
import { forgetKeptNews, holderOf } from "@/companion/keptNews";
import { gatewayRestBaseUrl, useGatewayStore } from "@/stores/gateway";
import { useNotificationStore } from "@/stores/notifications";

export type AuthRole = "operator" | "viewer" | "admin";

export interface CurrentUser {
  username: string;
  role: AuthRole;
  displayName?: string;
}

/**
 * Auth store — owns the currently-signed-in user, role-derived flags, and
 * the sign-out flow.  Components branch on `isOperator` / `isViewer`
 * instead of duplicating role logic.  The current user is fetched lazily
 * via `refreshCurrentUser()` whenever the gateway connection flips to
 * connected (App.vue triggers this on mount + watch).
 */
export const useAuthStore = defineStore("auth", () => {
  const gateway = useGatewayStore();
  const currentUser = ref<CurrentUser | null>(null);
  const refreshing = ref(false);

  const isAuthenticated = computed(() => currentUser.value !== null);
  // Role gates mirror the gateway's rank hierarchy (admin 90 > operator 50 >
  // viewer 10, gateway/auth.ts): "operator" here means operator-or-higher, so
  // an admin session (e.g. the bootstrap token) never has FEWER UI rights than
  // an operator. Exact-matching "operator" would disable operator-only controls
  // for admins — that's how the bootstrap session got locked out of Users.
  const isOperator = computed(() => currentUser.value?.role === "operator" || currentUser.value?.role === "admin");
  const isViewer = computed(() => currentUser.value?.role === "viewer");

  function apiBase(): string {
    return gatewayRestBaseUrl(gateway.wsUrl);
  }

  async function refreshCurrentUser(): Promise<void> {
    if (!gateway.token) {
      currentUser.value = null;
      return;
    }
    refreshing.value = true;
    try {
      const res = await fetch(`${apiBase()}/api/auth/me`, {
        headers: { Authorization: `Bearer ${gateway.token}` },
      });
      if (!res.ok) {
        currentUser.value = null;
        return;
      }
      currentUser.value = await res.json() as CurrentUser;
    } catch {
      currentUser.value = null;
    } finally {
      refreshing.value = false;
    }
  }

  // Whoever signs in next, here or in another tab, does not get what was told to the one before; somebody whose sign-in
  // had only run out finds it as it was.
  let holder = holderOf(gateway.token);
  watch(() => gateway.token, (token) => {
    if (!token) return;
    const next = holderOf(token);
    // Before the first of them, what stands there is the page's own: that there is a new version, for example.
    if (holder && next !== holder) useNotificationStore().clear();
    holder = next;
  });

  function signOut(): void {
    gateway.disconnect();
    gateway.token = "";
    currentUser.value = null;
    // What stands in the corner was for them, a message of theirs that did not go out included.
    useNotificationStore().clear();
    forgetKeptNews();
    try { localStorage.removeItem("gc_token"); } catch { /* non-fatal */ }
  }

  return {
    currentUser,
    refreshing,
    isAuthenticated,
    isOperator,
    isViewer,
    refreshCurrentUser,
    signOut,
  };
});
