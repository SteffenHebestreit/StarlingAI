/**
 * What the pages of the desktop app tell each other about notices. Its window shows the same ones as the figure
 * on the desktop (useCompanion.ts), and only the page that showed one knows whether somebody has had it before
 * them. Taken for granted by the other, a notice was told twice, or by neither.
 */
import { onScopeDispose, shallowRef, watch } from "vue";
import { desktopBridge } from "../desktop/bridge";
import { useNotificationStore, type BrowserNotificationItem } from "../stores/notifications";
import { NOBODY_THERE_MS } from "./companionModel";

const CHANNEL = "sai_told";
/** A glance takes this long. */
const NOTICED_MS = 2_000;
/** What the store calls the notice of a question that waits (stores/gateway.ts promptNotice). */
export const PROMPT = "prompt:";

/** The questions that wait in the conversation a page holds. */
export const questionsOf = ({ waitsForMe, sessionUserInputs }: { waitsForMe: readonly string[]; sessionUserInputs: ReadonlyArray<{ inputId: string }> }): string[] =>
  [...waitsForMe, ...sessionUserInputs.map(({ inputId }) => inputId)];

/** The same on both pages: a notice of the gateway, or a question. What a page tells of itself is only its own. */
export const matterOf = ({ id, createdAt, source }: Pick<BrowserNotificationItem, "id" | "createdAt" | "source">): string | undefined =>
  (source === "server" ? `${id} ${createdAt}` : id.startsWith(PROMPT) ? id : undefined);

/** The browsers that need a hand, while the dock has them on this page (components/OperatorRequestsDock.vue). */
export const needAHand = shallowRef<readonly string[]>([]);

/**
 * The toasts of the dashboard. What is on the page already is no toast as well. That of an approval lay on its card, on a small
 * screen on the very words that are to be judged; that of a browser that needs a hand on the buttons of the live browser.
 */
export const toastsBeside = (items: readonly BrowserNotificationItem[], { chatOnScreen, pendingApprovals }: { chatOnScreen: boolean; pendingApprovals: ReadonlyArray<{ approvalId: string }> }, needHands: readonly string[]): BrowserNotificationItem[] =>
  items.filter(({ id }) => !(chatOnScreen && pendingApprovals.some(({ approvalId }) => id === PROMPT + approvalId)) && !needHands.some((session) => id === `browser-assist:${session}`));

/** As many toasts as are not below the edge of a small screen. */
const TOASTS_IN_VIEW = 5;
/** What stands on a page of the dashboard (App.vue): its toasts, what is no toast there, and the cards of the chat while that is on the screen. A bare page has none of it. */
export const onDashboard = (items: readonly BrowserNotificationItem[], toasts: readonly BrowserNotificationItem[], gateway: { chatOnScreen: boolean } & Parameters<typeof questionsOf>[0], bare: boolean): Array<string | undefined> =>
  (bare ? [] : [...items.filter((item) => toasts.indexOf(item) < TOASTS_IN_VIEW).map(matterOf), ...(gateway.chatOnScreen ? questionsOf(gateway).map((id) => PROMPT + id) : [])]);

export interface Told {
  matter: string;
  /** Somebody took it down: it is done with on both. */
  done: boolean;
}

/** Joins this page to the other one, for as long as the scope it is called in. */
export function joinTold(listener: (told: Told) => void): (told: Told) => void {
  const channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = ({ data }: MessageEvent<Told>) => listener(data);
  onScopeDispose(() => channel.close());
  return (told) => channel.postMessage(told);
}

/** What stands on a page, and since when somebody could have it before them. */
export class Noticed {
  readonly #standing = new Map<string, { from: number; until: number; told: boolean }>();
  #usedAt = -Infinity;

  /** These stand there now. */
  show(matters: readonly string[], now: number): void {
    for (const [matter, item] of this.#standing) if (!matters.includes(matter)) item.until = Math.min(item.until, now);
    for (const matter of matters) if (this.#standing.get(matter)?.until !== Infinity) this.#standing.set(matter, { from: now, until: Infinity, told: false });
  }

  /** Somebody uses the page: what has stood there meanwhile they have seen, unless they were away. Gives what is known only now. */
  used(now: number): string[] {
    const wasAway = now - this.#usedAt > NOBODY_THERE_MS;
    this.#usedAt = now;
    const seen: string[] = [];
    for (const [matter, item] of this.#standing) {
      if (wasAway) item.from = now;
      if (!item.told && Math.min(item.until, now) - item.from >= NOTICED_MS) {
        item.told = true;
        seen.push(matter);
      }
      if (item.until <= now) this.#standing.delete(matter);
    }
    return seen;
  }

  /** They look at something else. */
  left(): void {
    this.#usedAt = -Infinity;
  }
}

const USED = ["pointermove", "pointerdown", "wheel", "keydown"] as const;

/**
 * For the page in the app's window: tells the figure what somebody has had before them here. `standing` are the
 * matters on show. In a browser there is no figure, and `takeDown` only takes the notice down.
 */
export function useToldHere(standing: () => ReadonlyArray<string | undefined>): { takeDown(item: BrowserNotificationItem): void } {
  const notifications = useNotificationStore();
  const bridge = desktopBridge();
  if (!bridge || bridge.companion) return { takeDown: ({ id }) => { notifications.dismiss(id); } };

  const tell = joinTold(({ matter, done }) => {
    if (done) for (const item of notifications.items.filter((one) => matterOf(one) === matter)) notifications.dismiss(item.id);
  });
  const noticed = new Noticed();
  watch(standing, (matters) => noticed.show(matters.filter((matter) => matter !== undefined), Date.now()), { immediate: true });
  const used = (): void => { if (document.hasFocus()) for (const matter of noticed.used(Date.now())) tell({ matter, done: false }); };
  const left = (): void => noticed.left();
  for (const kind of USED) window.addEventListener(kind, used, { capture: true, passive: true });
  window.addEventListener("blur", left);
  onScopeDispose(() => {
    for (const kind of USED) window.removeEventListener(kind, used, { capture: true });
    window.removeEventListener("blur", left);
  });
  return {
    takeDown(item) {
      notifications.dismiss(item.id);
      const matter = matterOf(item);
      if (matter) tell({ matter, done: true });
    },
  };
}
