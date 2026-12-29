// @ts-check
/** For the app's own pages in ui/: what they show, and what the person presses. */
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("starlingOwn", {
  /** @param {string} action @param {unknown} [value] */
  do: (action, value) => ipcRenderer.invoke("own", action, value),
  /** @param {(state: unknown) => void} show called with every new state, the present one first */
  onState: (show) => {
    ipcRenderer.on("state", (_event, state) => show(state));
    void ipcRenderer.invoke("own", "state").then(show);
  },
});
