<template>
  <div class="page-shell computers-page">
    <header class="page-header">
      <div class="page-header__text">
        <h1 class="page-title">Computers</h1>
        <p class="page-subtitle">
          Computers linked with the StarlingAI desktop app. The assistant can see and operate their screen and run
          commands there, for you alone. A computer needs no server and no open port: the app on it connects to here.
        </p>
      </div>
      <div class="page-actions">
        <button type="button" class="btn-ghost px-4 py-2 rounded-xl text-sm" :disabled="loading" @click="refresh">
          {{ loading ? "Refreshing…" : "Refresh" }}
        </button>
      </div>
    </header>

    <div v-if="errorMessage" class="notice notice--error computers-page__notice" role="alert">{{ errorMessage }}</div>
    <div v-else-if="loaded && !enabled" class="notice computers-page__notice">
      Computer use is switched off in this installation. An operator switches it on with <code>computerUse.enabled</code>.
    </div>

    <section class="computers-section" aria-labelledby="computers-yours">
      <h2 id="computers-yours" class="computers-section__title">Linked computers</h2>
      <p v-if="loading && computers.length === 0" class="empty-state">Loading…</p>
      <p v-else-if="loaded && computers.length === 0" class="empty-state">None yet. Link the first one below.</p>
      <ul v-else class="computers-grid">
        <li v-for="computer in computers" :key="computer.id" class="computers-card" :class="`computers-card--${computerState(computer)}`">
          <div class="computers-card__top">
            <h3>{{ computer.name }}</h3>
            <span class="computers-card__state">{{ STATE_NAMES[computerState(computer)] }}</span>
          </div>
          <p class="computers-card__meta">
            {{ systemOf(computer) }}<template v-if="computer.appVersion"> · app {{ computer.appVersion }}</template>
            <template v-if="!computer.online && computer.lastSeenAt">
              · last connected <time :datetime="computer.lastSeenAt">{{ formatDateTime(computer.lastSeenAt) }}</time>
            </template>
            <template v-if="!computer.mine"> · {{ computer.owner ? `belongs to ${computer.owner}` : "belongs to another account" }}</template>
          </p>
          <ul v-if="computer.online" class="computers-card__abilities" aria-label="Allowed on this computer">
            <li v-for="ability in abilitiesOf(computer)" :key="ability.name" :class="{ 'is-off': !ability.on }">
              {{ ability.name }}: {{ ability.on ? "on" : "off" }}
            </li>
          </ul>
          <p v-if="computerState(computer) === 'stopped'" class="computers-card__hint">
            Stop was pressed at this computer. It takes nothing until you allow the assistant again in the app there.
          </p>
          <p v-else-if="computerState(computer) === 'offline'" class="computers-card__hint">
            It is off or asleep, has no network, or the app is closed.
          </p>
          <div class="computers-card__actions">
            <button type="button" class="btn-danger px-3 py-1.5 rounded-lg text-sm" :disabled="busyId === computer.id" @click="remove(computer)">Remove</button>
          </div>
        </li>
      </ul>
    </section>

    <section v-if="loaded && enabled" class="computers-section" aria-labelledby="computers-link">
      <h2 id="computers-link" class="computers-section__title">Link a computer</h2>

      <!-- Inside the app: no code to copy, the app asks whether this is wanted. -->
      <div v-if="here && !here.linked" class="computers-here">
        <p>This page is open in the app on <strong>{{ here.name }}</strong>, which is not linked yet.</p>
        <button type="button" class="btn-grad px-4 py-2 rounded-xl text-sm" :disabled="linking" @click="linkThisComputer">
          {{ linking ? "Linking…" : "Link this computer" }}
        </button>
      </div>
      <div v-else-if="here" class="computers-here">
        <p>This page is open in the app on <strong>{{ here.name }}</strong>, which is linked. What is allowed on it is set in the app.</p>
        <button type="button" class="btn-ghost px-4 py-2 rounded-xl text-sm" @click="desktopBridge()?.openSettings()">Open the app's settings</button>
      </div>

      <ol class="computers-steps">
        <li>
          Install the StarlingAI app on the computer you want to use from here. How to get it is described in
          <code>docs/desktop-app.md</code>.
        </li>
        <li>
          Start it and enter this address: <code>{{ address }}</code>
          <span v-if="addressIsLocal" class="computers-card__hint">
            Another computer cannot reach that one: use the name or IP address of the machine StarlingAI runs on.
          </span>
        </li>
        <li>
          Enter a code there:
          <div v-if="code" class="computers-code">
            <!-- The time beside it changes every second: read out, it would never end. -->
            <strong class="computers-code__value" role="status">{{ code.code }}</strong>
            <span class="computers-card__hint">works once, for another {{ remaining }}</span>
            <button type="button" class="btn-ghost px-3 py-1.5 rounded-lg text-sm" @click="copyCode">Copy</button>
          </div>
          <button v-else type="button" class="btn-grad px-4 py-2 rounded-xl text-sm computers-steps__button" :disabled="linking" @click="showCode">
            {{ linking ? "Getting a code…" : "Show a code" }}
          </button>
          <p v-if="linkError" class="computers-error" role="alert">{{ linkError }}</p>
        </li>
        <li>
          Choose in the app what is allowed: the screen, mouse and keyboard, commands, updates. Only the app changes that.
        </li>
      </ol>
    </section>

    <section class="computers-section" aria-labelledby="computers-rules">
      <h2 id="computers-rules" class="computers-section__title">What you are asked</h2>
      <ul class="computers-rules">
        <li>Before it connects to a screen, you are asked once. That holds until the work there is done.</li>
        <li>Every command is shown to you as a whole and waits for your yes.</li>
        <li>Updates are shown to you as a list and wait for your yes, unless the app there allows them without asking. A restart always asks.</li>
        <li>The stop key of the app ends everything at once, whatever is running here.</li>
      </ul>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import { gatewayRestBaseUrl, useGatewayStore } from "@/stores/gateway";
import { writeClipboard } from "@/composables/clipboard";
import { formatDateTime } from "@/composables/formatDate";
import { confirmAction } from "@/composables/useConfirm";
import { useLoadWhenConnected } from "@/composables/useLoadWhenConnected";
import { useNow } from "@/composables/useNow";
import { useToast, errorText } from "@/composables/useToast";
import { formatCountdown } from "@/composables/userInputs";
import { desktopBridge, type ThisComputer } from "@/desktop/bridge";
import { abilitiesOf, computerState, newlyLinked, STATE_NAMES, systemOf, type LinkedComputerEntry } from "@/desktop/computers";

const gateway = useGatewayStore();
const toast = useToast();
const now = useNow();
const computers = ref<LinkedComputerEntry[]>([]);
const enabled = ref(true);
const loading = ref(false);
// True while the last load succeeded: only then does an empty list mean "none linked".
const loaded = ref(false);
const errorMessage = ref<string | null>(null);
const busyId = ref<string | null>(null);
const here = ref<ThisComputer | null>(null);
const linking = ref(false);
const linkError = ref<string | null>(null);
const code = ref<{ code: string; expiresAt: string; known: Set<string> } | null>(null);

const address = window.location.origin;
const addressIsLocal = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(window.location.hostname);
const remaining = computed(() => formatCountdown(code.value ? Date.parse(code.value.expiresAt) - now.value : 0));

async function api<T>(method: string, path: string): Promise<T> {
  const response = await fetch(`${gatewayRestBaseUrl(gateway.wsUrl)}/api/computers${path}`, {
    method,
    headers: gateway.token ? { Authorization: `Bearer ${gateway.token}` } : {},
  });
  const body = await response.json().catch(() => ({})) as T & { error?: string };
  if (!response.ok) throw new Error(body.error || `The gateway answered ${response.status}`);
  return body;
}

async function load(): Promise<void> {
  const body = await api<{ computers: LinkedComputerEntry[]; enabled: boolean }>("GET", "");
  computers.value = body.computers;
  enabled.value = body.enabled;
  loaded.value = true;
}

async function refresh(): Promise<void> {
  if (!gateway.token) {
    errorMessage.value = "Not signed in to the gateway — sign in, then refresh.";
    return;
  }
  loading.value = true;
  errorMessage.value = null;
  try {
    await load();
  } catch (err) {
    loaded.value = false;
    errorMessage.value = errorText(err);
  } finally {
    loading.value = false;
  }
}

/** A code, remembered with the computers that were there before it. */
async function getCode(): Promise<{ code: string; expiresAt: string; known: Set<string> }> {
  const known = new Set(computers.value.map((computer) => computer.id));
  return { ...await api<{ code: string; expiresAt: string }>("POST", "/codes"), known };
}

async function showCode(): Promise<void> {
  linking.value = true;
  linkError.value = null;
  try {
    code.value = await getCode();
  } catch (err) {
    linkError.value = errorText(err);
  } finally {
    linking.value = false;
  }
}

async function linkThisComputer(): Promise<void> {
  const bridge = desktopBridge();
  if (!bridge) return;
  linking.value = true;
  linkError.value = null;
  code.value = null; // the new one takes its place
  try {
    const outcome = await bridge.link((await getCode()).code);
    if (!outcome.ok) linkError.value = outcome.error ?? "The app did not link this computer.";
    else toast.success("Linked", "Choose in the app what is allowed on this computer.");
    here.value = await bridge.computer();
    await load();
  } catch (err) {
    linkError.value = errorText(err);
  } finally {
    linking.value = false;
  }
}

async function copyCode(): Promise<void> {
  if (!code.value) return;
  try {
    await writeClipboard(code.value.code);
    toast.success("Code copied", "Enter it in the app on the other computer.");
  } catch {
    toast.error("Couldn't copy the code", "Type it in by hand.");
  }
}

async function remove(computer: LinkedComputerEntry): Promise<void> {
  const confirmed = await confirmAction({
    title: `Remove "${computer.name}"?`,
    message: "The assistant can no longer reach it, and what it is doing there ends now. To get it back you link it again with a new code.",
    confirmLabel: "Remove computer",
    danger: true,
  });
  if (!confirmed) return;
  busyId.value = computer.id;
  try {
    await api("DELETE", `/${encodeURIComponent(computer.id)}`);
    toast.success("Computer removed", `"${computer.name}" is no longer linked.`);
    here.value = await desktopBridge()?.computer() ?? null;
  } catch (err) {
    toast.error(`Couldn't remove "${computer.name}"`, errorText(err));
  } finally {
    busyId.value = null;
  }
  await refresh();
}

/** The list is live while the page is open: a computer connects, is used, is stopped there. A failed
 *  look changes nothing on the page; the button says what is wrong. */
async function look(): Promise<void> {
  if (code.value && Date.parse(code.value.expiresAt) <= Date.now()) code.value = null;
  if (document.hidden || !loaded.value || loading.value || !gateway.connected) return;
  try {
    await load();
  } catch {
    return;
  }
  const added = code.value && newlyLinked(code.value.known, computers.value);
  if (!added) return;
  code.value = null;
  toast.success(`"${added.name}" is linked`, "Choose in the app there what is allowed on it.");
}
const timer = window.setInterval(() => { void look(); }, 3_000);
onUnmounted(() => window.clearInterval(timer));
onMounted(async () => { here.value = await desktopBridge()?.computer().catch(() => null) ?? null; });

// Also when the gateway comes up after the page did (opened by URL, or signed in to here).
useLoadWhenConnected(refresh);
</script>

<style scoped>
.computers-page__notice { margin-bottom: 1.25rem; }
.computers-section { border: 1px solid var(--hairline); border-radius: 0.75rem; padding: 1rem 1.25rem; background: var(--surface-2); }
.computers-section + .computers-section { margin-top: 1.25rem; }
.computers-section__title { margin: 0 0 0.75rem; font-size: 1rem; font-weight: 600; color: rgb(243 244 246); }

.computers-grid { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(min(20rem, 100%), 1fr)); gap: 0.75rem; }
.computers-card { display: flex; flex-direction: column; gap: 0.5rem; padding: 0.8rem 0.95rem; border: 1px solid var(--hairline); border-radius: 0.6rem; background: rgb(31 41 55 / 0.45); }
.computers-card--ready { border-color: rgb(34 197 94 / 0.4); }
.computers-card--in-use { border-color: rgb(34 211 238 / 0.55); }
.computers-card--stopped { border-color: rgb(251 191 36 / 0.5); }
.computers-card__top { display: flex; align-items: baseline; justify-content: space-between; gap: 0.75rem; }
.computers-card__top h3 { margin: 0; min-width: 0; overflow-wrap: anywhere; font-size: 1rem; font-weight: 600; color: rgb(243 244 246); }
.computers-card__state { flex: none; font-size: 0.78rem; color: rgb(209 213 219); }
.computers-card__meta, .computers-card__hint { margin: 0; font-size: 0.82rem; line-height: 1.45; color: rgb(156 163 175); }
.computers-card__abilities { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 0.35rem 1rem; font-size: 0.82rem; color: rgb(209 213 219); }
.computers-card__abilities .is-off { color: rgb(156 163 175); }
.computers-card__actions { margin-top: auto; padding-top: 0.25rem; }

.computers-here { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.75rem; margin-bottom: 1rem; font-size: 0.9rem; color: rgb(209 213 219); }
.computers-here p { margin: 0; }
.computers-steps, .computers-rules { margin: 0; padding-left: 1.25rem; display: flex; flex-direction: column; gap: 0.7rem; font-size: 0.9rem; line-height: 1.5; color: rgb(209 213 219); }
.computers-steps { list-style: decimal; }
.computers-rules { list-style: disc; gap: 0.35rem; }
.computers-steps .computers-card__hint { display: block; }
.computers-steps__button { display: block; margin-top: 0.4rem; }
.computers-code { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 1rem; margin-top: 0.4rem; }
.computers-code__value { font-family: ui-monospace, "Cascadia Code", Consolas, monospace; font-size: 1.6rem; letter-spacing: 0.12em; color: rgb(243 244 246); }
.computers-error { margin: 0.4rem 0 0; font-size: 0.85rem; color: rgb(248 113 113); }
</style>
