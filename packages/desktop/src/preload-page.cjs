// @ts-check
/**
 * What a page of the gateway gets in this app (packages/web/src/desktop/bridge.ts). It can ask; the app
 * decides, and asks the person here where it matters. The switches are not in it.
 */
const { contextBridge, ipcRenderer } = require("electron");

const gateway = process.argv.find((argument) => argument.startsWith("--gateway="))?.slice("--gateway=".length);

if (gateway && location.origin === gateway) {
  contextBridge.exposeInMainWorld("starlingDesktop", {
    computer: () => ipcRenderer.invoke("page", "computer"),
    /** @param {string} code */
    link: (code) => ipcRenderer.invoke("page", "link", code),
    openSettings: () => { void ipcRenderer.invoke("page", "openSettings"); },
    needsYou: () => { void ipcRenderer.invoke("page", "needsYou"); },
  });
}
