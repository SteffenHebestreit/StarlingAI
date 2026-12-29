/**
 * What the figure on the desktop keeps over a reload, a restart of the computer and the end of a sign-in: the notices
 * and the answer nobody has seen, and up to when it knows of the other notices. The gateway tells the rest from there
 * (`notifications.subscribe`).
 */
import type { BrowserNotificationItem, NotificationInput } from "../stores/notifications";

const KEY = "sai_companion";
/** An answer nobody has seen is a notice of its conversation once the page it stood on is gone. */
export const ANSWER = "answer:";

export interface KeptNews {
  /** The time of the gateway up to which every notice has arrived here. */
  since?: string;
  news: NotificationInput[];
}

/** Whose sign-in this is. It only tells whose news are whose: the gateway judges the token itself. */
export function accountOf(token: string): string | undefined {
  try {
    const { sub } = JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as { sub?: unknown };
    return typeof sub === "string" && sub !== "" ? sub : undefined;
  } catch {
    return undefined;
  }
}

/** The one person behind it, or the key itself, which names nobody. */
export const holderOf = (token: string): string => accountOf(token) ?? token;

/** What was kept for this account; nothing of anybody else's. */
export function keptNews(account: string): KeptNews {
  try {
    const { of, since, news } = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<KeptNews & { of: string }>;
    if (of === account) return { ...(typeof since === "string" ? { since } : {}), news: Array.isArray(news) ? news : [] };
  } catch { /* nothing readable is nothing kept */ }
  return { news: [] };
}

export function keepNews(account: string, { since, news }: { since: string | undefined; news: readonly BrowserNotificationItem[] }): void {
  // Of the page's own ones, a button leads to something that is gone with the page.
  const kept = news.filter(({ id, source }) => source === "server" || id.startsWith(ANSWER)).map(({ id, title, message, level, createdAt, category, sessionId, jobId, targetPath, sticky }) => (
    { id, title, message, level, createdAt, category, sessionId, jobId, targetPath, sticky }));
  try { localStorage.setItem(KEY, JSON.stringify({ of: account, since, news: kept })); } catch { /* kept for as long as the page is open, then */ }
}

export function forgetKeptNews(): void {
  try { localStorage.removeItem(KEY); } catch { /* there was nothing to keep it in */ }
}
