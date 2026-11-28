import { defineStore } from "pinia";
import { ref } from "vue";
import { gatewayRestBaseUrl, useGatewayStore } from "./gateway";

export interface SiteSummary {
  hostname: string;
  username: string;
  loginUrl?: string;
  urls?: Record<string, string>;
  notes?: string;
  usernameSelector?: string;
  passwordSelector?: string;
  submitSelector?: string;
  /** Who may use the login; unset = everyone. */
  allowedUsers?: string[];
  /** The login keeps an authenticator key (never shown). */
  hasTotp?: boolean;
  source: "config" | "store";
}

/** A field sent empty clears it; a field left out keeps the stored value. */
export interface SiteInput {
  username: string;
  password?: string;
  loginUrl?: string;
  urls?: Record<string, string>;
  notes?: string;
  usernameSelector?: string;
  passwordSelector?: string;
  submitSelector?: string;
  allowedUsers?: string[];
  /** Write-only: a base32 key or an otpauth:// link; "" removes it; left out keeps it. */
  totpSecret?: string;
}

export const useSitesStore = defineStore("sites", () => {
  const sites = ref<SiteSummary[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);

  function restUrl(path: string): string {
    const gw = useGatewayStore();
    const base = gatewayRestBaseUrl(gw.wsUrl);
    return `${base}${path}`;
  }

  function authHeaders(): Record<string, string> {
    const gw = useGatewayStore();
    return { Authorization: `Bearer ${gw.token}`, "Content-Type": "application/json" };
  }

  async function fetch() {
    loading.value = true;
    error.value = null;
    try {
      const res = await globalThis.fetch(restUrl("/api/sites"), { headers: authHeaders() });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      sites.value = await res.json() as SiteSummary[];
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e);
    } finally {
      loading.value = false;
    }
  }

  async function save(hostname: string, input: SiteInput): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      const res = await globalThis.fetch(restUrl(`/api/sites/${encodeURIComponent(hostname)}`), {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify(input),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await fetch();
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e);
      loading.value = false;
    }
  }

  async function remove(hostname: string): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      const res = await globalThis.fetch(restUrl(`/api/sites/${encodeURIComponent(hostname)}`), {
        method: "DELETE",
        headers: authHeaders(),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await fetch();
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e);
      loading.value = false;
    }
  }

  return { sites, loading, error, fetch, save, remove };
});
