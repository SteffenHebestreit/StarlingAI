// @ts-check
/** The one display the assistant sees, as pictures, and the way from a picture's pixels to the desktop's. */
import { desktopCapturer, screen } from "electron";
import { onWayland } from "./wayland.mjs";

/** @typedef {import("./computer.mjs").Area} Area @typedef {import("./computer.mjs").Screen} Screen */

/** A picture is at most this wide: text stays readable, and the model gets no more pixels than it can use. */
const MAX_WIDTH = 1920;

/** @implements {Screen} */
export class DisplayScreen {
  /** @param {() => number | undefined} chosen the id of the display the person chose */
  constructor(chosen) {
    this.chosen = chosen;
  }

  /** Why the assistant sees nothing here, by the name of the text that says it to the person. */
  reason() {
    if (onWayland()) return "noWayland";
    const chosen = this.chosen();
    // Never another one instead: the person chose it so that the others stay theirs.
    return chosen === undefined || screen.getAllDisplays().some(({ id }) => id === chosen) ? undefined : "displayMissing";
  }

  /** The display it is about, or the main one while that is not there. */
  display() {
    return screen.getAllDisplays().find((display) => display.id === this.chosen()) ?? screen.getPrimaryDisplay();
  }

  /** The display on the desktop, in the system's own pixels. @returns {Area} */
  #place() {
    const { bounds, scaleFactor } = this.display();
    if (process.platform === "win32") return screen.dipToScreenRect(null, bounds);
    return { x: Math.round(bounds.x * scaleFactor), y: Math.round(bounds.y * scaleFactor), width: Math.round(bounds.width * scaleFactor), height: Math.round(bounds.height * scaleFactor) };
  }

  size() {
    const { width, height } = this.#place();
    const scale = Math.min(1, MAX_WIDTH / width);
    return { width: Math.round(width * scale), height: Math.round(height * scale) };
  }

  async unavailable() {
    switch (this.reason()) {
      case "noWayland": return "This desktop runs on Wayland, whose screen the app cannot show yet. Commands work (computer_run_command); for the screen the person signs in to an X11 session (\"Xorg\" on the sign-in screen) where the system has one.";
      case "displayMissing": return "The display the person chose for you is not connected. Only they can choose another one, in the app on that computer.";
      default: return undefined;
    }
  }

  /** Changes with everything the coordinates of a picture depend on. */
  get where() {
    const { id, bounds, scaleFactor } = this.display();
    return JSON.stringify([this.reason(), id, bounds, scaleFactor]);
  }

  /** @param {Area} [area] a part of the picture, answered in the display's full sharpness */
  async capture(area) {
    const display = this.display();
    const shown = this.size();
    const place = this.#place();
    const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: area ? { width: place.width, height: place.height } : shown });
    // Not every system says which display a source is. With one of each there is no doubt.
    const displays = screen.getAllDisplays();
    const only = sources.length === 1 && displays.length === 1 && displays[0].id === display.id ? sources[0] : undefined;
    const source = sources.find(({ display_id }) => display_id === String(display.id)) ?? only;
    if (!source || source.thumbnail.isEmpty()) throw new Error("The system gave no picture of the screen.");
    let image = source.thumbnail;
    const got = image.getSize();
    if (area) {
      const factor = got.width / shown.width;
      const left = clamp(Math.round(area.x * factor), 0, got.width - 1);
      const top = clamp(Math.round(area.y * factor), 0, got.height - 1);
      image = image.crop({ x: left, y: top, width: clamp(Math.round(area.width * factor), 1, got.width - left), height: clamp(Math.round(area.height * factor), 1, got.height - top) });
      if (image.getSize().width > MAX_WIDTH) image = image.resize({ width: MAX_WIDTH });
    } else if (got.width !== shown.width || got.height !== shown.height) {
      // The coordinates of the next click are read off this picture: it has the size that was announced.
      image = image.resize(shown);
    }
    const png = image.toPNG();
    return { png, dataUrl: `data:image/png;base64,${png.toString("base64")}`, ...image.getSize() };
  }

  /** @param {number} x @param {number} y */
  toDesktop(x, y) {
    const place = this.#place();
    const shown = this.size();
    return { x: place.x + Math.floor(((x + 0.5) * place.width) / shown.width), y: place.y + Math.floor(((y + 0.5) * place.height) / shown.height) };
  }

  /** @param {Area} area @returns {Area | undefined} */
  toPicture(area) {
    const place = this.#place();
    if (area.x + area.width <= place.x || area.y + area.height <= place.y || area.x >= place.x + place.width || area.y >= place.y + place.height) return undefined;
    const factor = this.size().width / place.width;
    return { x: Math.round((area.x - place.x) * factor), y: Math.round((area.y - place.y) * factor), width: Math.round(area.width * factor), height: Math.round(area.height * factor) };
  }
}

/** @param {number} value @param {number} least @param {number} most */
const clamp = (value, least, most) => Math.min(most, Math.max(least, Number.isFinite(value) ? value : least));
