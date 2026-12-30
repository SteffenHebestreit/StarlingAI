// @ts-check
/** For ui/ear.js: what it is to do, and what it tells of. */
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("starlingEar", {
  /** @param {(order: unknown) => void} listener */
  onOrder: (listener) => { ipcRenderer.on("ear", (_event, order) => listener(order)); },
  /** @param {unknown} event */
  tell: (event) => ipcRenderer.send("ear", event),
});
