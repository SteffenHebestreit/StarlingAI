// @ts-check
/**
 * Where a page in one of the app's windows may lead. The windows have no address bar, so what does not
 * belong to the gateway opens in the browser, which shows where one is.
 */

/** @param {string | undefined} url @returns {string | undefined} undefined for everything but the web */
export function originOf(url) {
  try {
    const { protocol, origin } = new URL(url ?? "");
    return protocol === "http:" || protocol === "https:" ? origin : undefined;
  } catch {
    return undefined;
  }
}

/** An address of the gateway's own pages; its stage for anything else. @param {string} gateway @param {{ session?: string, path?: string }} [where] */
export function pageOf(gateway, { session, path } = {}) {
  const stage = new URL("/stage", gateway);
  if (session) stage.searchParams.set("session", session);
  const wanted = path && URL.canParse(path, gateway) ? new URL(path, gateway) : stage;
  return (wanted.origin === stage.origin ? wanted : stage).href;
}

/** What the system may be asked to open: no file, no program, no other app's own scheme. @param {string} url */
export const opensOutside = (url) => originOf(url) !== undefined || /^mailto:/i.test(url);

/**
 * @param {object} step
 * @param {string} step.from the page that is shown
 * @param {string} step.to
 * @param {string | undefined} step.gateway its origin
 * @param {boolean} step.redirect the server sent it there, no link and no script
 * @param {boolean} step.signsIn the main window: only there may the gateway hand over to a sign-in page
 * @returns {"stay" | "browser" | "no"}
 */
export function navigation({ from, to, gateway, redirect, signsIn }) {
  const target = originOf(to);
  if (target !== undefined && target === gateway) return "stay";
  // The gateway's sign-in redirects to the identity provider, whose pages may lead over several hosts and back.
  if (signsIn && target !== undefined && (redirect || originOf(from) !== gateway)) return "stay";
  return opensOutside(to) ? "browser" : "no";
}

/**
 * What window.open and target="_blank" do: the gateway's own pages, and what a page of it made itself
 * (an empty window it writes into, a file it built), get a window here.
 * @param {string} url @param {string | undefined} gateway
 * @returns {"window" | "browser" | "no"}
 */
export function opening(url, gateway) {
  if (!url || url === "about:blank") return "window";
  if (gateway !== undefined && (originOf(url) === gateway || url.startsWith(`blob:${gateway}/`))) return "window";
  return opensOutside(url) ? "browser" : "no";
}

/**
 * What a page may use without a question of the system's own. Only the gateway's pages, and of camera
 * and microphone only the microphone, which spoken conversation needs.
 * @param {object} asked
 * @param {string} asked.permission as Electron names it
 * @param {string | undefined} asked.origin
 * @param {string | undefined} asked.gateway
 * @param {readonly string[]} [asked.media] "audio", "video", "unknown"
 * @param {boolean} [asked.figureTells] the figure on the desktop tells what is new
 * @param {boolean} [asked.inSight] false: it is the figure's page, and nobody sees the figure
 */
export function permitted({ permission, origin, gateway, media = [], figureTells = false, inSight = true }) {
  if (gateway === undefined || originOf(origin) !== gateway) return false;
  if (permission === "media") return inSight && media.length > 0 && media.every((kind) => kind === "audio");
  return PERMITTED.has(permission) && !(permission === "notifications" && figureTells);
}

const PERMITTED = new Set(["notifications", "clipboard-sanitized-write", "fullscreen", "speaker-selection", "screen-wake-lock"]);
