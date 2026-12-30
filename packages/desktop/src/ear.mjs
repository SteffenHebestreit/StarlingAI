// @ts-check
/**
 * The page that listens for the wake word (ui/ear.js): no window anybody sees, in a session of its own, which
 * has the microphone and nothing else. Its files come from the app itself, the library's among them; there is
 * no way from it to the network.
 */
import { BrowserWindow, protocol, session } from "electron";
import { readFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fileOf, isOfEar, PAGE, SCHEME } from "./ear-files.mjs";

/** @typedef {import("./wakeword.mjs").EarPage} EarPage */

const here = dirname(fileURLToPath(import.meta.url));
/** @type {Readonly<Record<string, string>>} */
const KINDS = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json" };
/** Its own files, and WebAssembly out of them. */
const POLICY = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'";
/** By then it says that it is there. */
const THERE_MS = 20_000;
/** A page that broke down, or never came, is opened anew after this long. */
const AGAIN_MS = 10_000;

/** Before the app is ready: from then on such a page counts as a safe one, and may ask for a microphone. */
export function knowEar() {
  protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
}

/** @param {Request} request */
async function answer({ url }) {
  const file = fileOf(url);
  const content = file && await readFile(file).catch(() => undefined);
  if (!file || !content) return new Response("Not here.", { status: 404 });
  return new Response(new Uint8Array(content), { headers: { "content-type": KINDS[extname(file)] ?? "application/octet-stream", "content-security-policy": POLICY } });
}

/** @implements {EarPage} */
export class Ear {
  /** @type {BrowserWindow | null} */ #window = null;
  /** @type {NodeJS.Timeout | undefined} */ #again;
  /** @type {Electron.Session | undefined} */ #session;

  /** @param {{ onEvent: (event: import("./wakeword.mjs").EarEvent) => void }} parts */
  constructor({ onEvent }) {
    this.onEvent = onEvent;
  }

  /** In memory only: there is nothing to be remembered. */
  #ownSession() {
    const own = session.fromPartition("ear");
    own.protocol.handle(SCHEME, answer);
    own.setPermissionRequestHandler((_contents, permission, reply, details) => {
      const media = "mediaTypes" in details ? details.mediaTypes ?? [] : [];
      reply(permission === "media" && isOfEar(details.requestingUrl) && media.length === 1 && media[0] === "audio");
    });
    own.setPermissionCheckHandler((_contents, permission, origin, { mediaType }) => permission === "media" && isOfEar(origin) && mediaType === "audio");
    return own;
  }

  open() {
    this.close();
    const window = new BrowserWindow({
      show: false, focusable: false, skipTaskbar: true, title: "StarlingAI",
      webPreferences: {
        sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, spellcheck: false, session: this.#session ??= this.#ownSession(), preload: join(here, "preload-ear.cjs"),
        // Nobody sees it, and nobody clicks in it: it listens all the same.
        backgroundThrottling: false, autoplayPolicy: "no-user-gesture-required",
      },
    });
    this.#window = window;
    const { webContents: contents } = window;
    contents.on("will-navigate", (event) => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    /** @param {unknown} why */
    const broken = (why) => {
      if (this.#window !== window) return;
      console.error("The page that listens for the wake word does not work:", why);
      clearTimeout(this.#again);
      this.#again = setTimeout(() => this.open(), AGAIN_MS);
      this.onEvent({ type: "state", state: "failed" });
    };
    contents.ipc.on("ear", (_event, what) => {
      if (what.type === "ready") clearTimeout(this.#again);
      this.onEvent(what);
    });
    contents.on("render-process-gone", (_event, { reason }) => broken(reason));
    // One of its files may be held by another program, a virus scanner for example.
    this.#again = setTimeout(() => broken("it did not start"), THERE_MS);
    window.loadURL(PAGE).catch(broken);
  }

  close() {
    clearTimeout(this.#again);
    const window = this.#window;
    this.#window = null;
    window?.destroy();
  }

  /** @param {import("./wakeword.mjs").Order} order */
  tell(order) {
    this.#window?.webContents.send("ear", order);
  }

  /** @returns {Promise<import("wake-word-detection").Heard | null>} */
  async heard() {
    return await this.#window?.webContents.executeJavaScript("heard()").catch(() => null) ?? null;
  }
}
