// @ts-check
/**
 * What a page of the gateway gets in this app (packages/web/src/desktop/bridge.ts). It can ask; the app
 * decides, and asks the person here where it matters. The switches are not in it.
 */
const { contextBridge, ipcRenderer } = require("electron");

const gateway = process.argv.find((argument) => argument.startsWith("--gateway="))?.slice("--gateway=".length);

/** @param {string} action @param {unknown} [value] */
const tell = (action, value) => { void ipcRenderer.invoke("companion", action, value); };
const companion = {
  /** @param {boolean} here @param {boolean} own */
  show: (here, own) => tell("show", { here, own }),
  /** @param {unknown} areas */
  shape: (areas) => tell("shape", areas),
  /** @param {number} x @param {number} y */
  moveBy: (x, y) => tell("moveBy", { x, y }),
  moved: () => tell("moved"),
  /** @param {unknown} where */
  open: (where) => tell("open", where),
  /** @param {unknown} state */
  tell: (state) => tell("tell", state),
  idle: () => ipcRenderer.invoke("companion", "idle"),
  heard: () => ipcRenderer.invoke("companion", "heard"),
  /** @param {(event: unknown) => void} listener */
  onEvent: (listener) => { ipcRenderer.on("companion", (_event, what) => listener(what)); },
};

if (gateway && location.origin === gateway) {
  contextBridge.exposeInMainWorld("starlingDesktop", {
    computer: () => ipcRenderer.invoke("page", "computer"),
    /** @param {string} code */
    link: (code) => ipcRenderer.invoke("page", "link", code),
    openSettings: () => { void ipcRenderer.invoke("page", "openSettings"); },
    /** @param {{ id?: string, title: string, message: string }} notice a click on it brings the window with this page */
    notify: (notice) => { void ipcRenderer.invoke("page", "notify", notice); },
    needsYou: () => { void ipcRenderer.invoke("page", "needsYou"); },
    /** @param {boolean} open */
    microphone: (open) => { void ipcRenderer.invoke("page", "microphone", open); },
    /** @param {(locked: boolean) => void} listener */
    onLocked: (listener) => { ipcRenderer.on("locked", (_event, locked) => listener(locked)); },
    ...(process.argv.includes("--companion") ? { companion } : {}),
  });
}
