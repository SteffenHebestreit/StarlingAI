// @ts-check
/** Shown in the main window while the gateway cannot be reached. The app tries again by itself. */
const said = new URLSearchParams(location.hash.slice(1));
document.documentElement.lang = said.get("language") ?? "en";
for (const id of ["title", "address", "detail", "hint"]) /** @type {HTMLElement} */ (document.getElementById(id)).textContent = said.get(id);
