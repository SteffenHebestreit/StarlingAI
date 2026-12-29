// @ts-check
/** A key combination as the assistant writes it ("ctrl+shift+s"), as each system's keys. */

/** name: [Windows virtual key, X keysym]. @type {Readonly<Record<string, readonly [number, string]>>} */
const NAMED = {
  ctrl: [0x11, "ctrl"], alt: [0x12, "alt"], shift: [0x10, "shift"], super: [0x5b, "super"],
  enter: [0x0d, "Return"], escape: [0x1b, "Escape"], tab: [0x09, "Tab"], space: [0x20, "space"],
  backspace: [0x08, "BackSpace"], delete: [0x2e, "Delete"], insert: [0x2d, "Insert"],
  home: [0x24, "Home"], end: [0x23, "End"], pageup: [0x21, "Prior"], pagedown: [0x22, "Next"],
  up: [0x26, "Up"], down: [0x28, "Down"], left: [0x25, "Left"], right: [0x27, "Right"],
  printscreen: [0x2c, "Print"], menu: [0x5d, "Menu"], capslock: [0x14, "Caps_Lock"],
  plus: [0xbb, "plus"], minus: [0xbd, "minus"], comma: [0xbc, "comma"], period: [0xbe, "period"],
};

/** @type {Readonly<Record<string, string>>} */
const OTHER_NAMES = {
  control: "ctrl", strg: "ctrl", ctl: "ctrl", option: "alt", umschalt: "shift",
  win: "super", windows: "super", meta: "super", cmd: "super", command: "super",
  return: "enter", eingabe: "enter", esc: "escape", spacebar: "space", leertaste: "space", back: "backspace",
  del: "delete", entf: "delete", ins: "insert", einfg: "insert", pos1: "home", ende: "end",
  pgup: "pageup", page_up: "pageup", prior: "pageup", pgdn: "pagedown", page_down: "pagedown", next: "pagedown",
  arrowup: "up", arrowdown: "down", arrowleft: "left", arrowright: "right", prtsc: "printscreen", print: "printscreen", dot: "period",
};

export const MODIFIERS = ["ctrl", "alt", "shift", "super"];

/**
 * @param {unknown} written
 * @returns {string[]} the keys by their names here, modifiers first; throws for one it does not know
 */
export function parseKeys(written) {
  let text = String(written ?? "").trim();
  // A model sometimes sends the list itself: ["ctrl","s"].
  if (/^\[.*\]$/.test(text)) {
    try {
      const list = JSON.parse(text);
      if (Array.isArray(list)) text = list.join("+");
    } catch {
      // Taken as it is.
    }
  }
  // "ctrl++" is ctrl and plus.
  const parts = text.toLowerCase().replace(/(^|\+)\s*\+$/, "$1plus").split("+").map((part) => part.trim()).filter(Boolean);
  const keys = parts.map((part) => {
    const name = OTHER_NAMES[part] ?? part;
    if (Object.hasOwn(NAMED, name) || /^f([1-9]|1\d|2[0-4])$/.test(name) || /^[a-z0-9]$/.test(name)) return name;
    throw new Error(`Unknown key "${part}" in "${text}". Use names like ctrl, alt, shift, win, enter, tab, escape, delete, f5, or a letter or digit.`);
  });
  if (keys.length === 0) throw new Error("No key was named.");
  if (keys.length > 5) throw new Error("Too many keys at once.");
  return [...MODIFIERS.filter((modifier) => keys.includes(modifier)), ...keys.filter((key) => !MODIFIERS.includes(key))];
}

/** @param {string} key a name from parseKeys */
export function windowsKey(key) {
  if (NAMED[key]) return NAMED[key][0];
  const f = /^f(\d+)$/.exec(key);
  return f ? 0x6f + Number(f[1]) : key.toUpperCase().charCodeAt(0);
}

/** @param {string} key a name from parseKeys */
export function xKey(key) {
  return NAMED[key]?.[1] ?? (/^f\d/.test(key) ? key.toUpperCase() : key);
}
