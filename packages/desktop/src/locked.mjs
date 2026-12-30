// @ts-check
/**
 * Whether the screen is locked. Nobody sees the figure then, and whoever speaks to this computer need not be the
 * person who is signed in: it neither comes nor listens. Windows and macOS tell of it, and a Linux desktop on its bus.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

/** The system is asked as well, this often: it can be locked already when the app starts, and a simple Linux desktop tells nobody. */
const ASKED_EVERY_MS = 2_000;

/** What listens on the bus ends with it. One that ended sooner than this never heard anything there. */
const LISTENED_MS = 10_000;

/** @typedef {(locked: boolean) => void} Tell */

/**
 * What `dbus-monitor` writes, line by line. GNOME, KDE, Cinnamon, MATE and Xfce have a name of their own for it each,
 * and all of them the same signal.
 * @param {Tell} tell @returns {(line: string) => void}
 */
export function signalsIn(tell) {
  let ours = false;
  return (line) => {
    if (/^\S/.test(line)) ours = /^signal .*interface=org\.[\w.]+\.ScreenSaver; member=ActiveChanged$/.test(line);
    else if (ours) tell(line.trim() === "boolean true");
  };
}

/** @param {Tell} tell @param {typeof spawn} [start] */
export function onBus(tell, start = spawn) {
  const began = Date.now();
  const bus = start("dbus-monitor", ["--session", "type='signal',member='ActiveChanged'"], { stdio: ["ignore", "pipe", "ignore"] });
  let over = false;
  const end = () => {
    over = true;
    bus.kill();
  };
  // Without it, asking is left.
  bus.on("error", () => undefined);
  createInterface({ input: bus.stdout }).on("line", signalsIn(tell));
  process.on("exit", end);
  bus.on("exit", () => {
    process.off("exit", end);
    // The app is still there for a moment after its end. The next one would stay behind for good.
    if (over) return;
    // Locked stays locked until the next one hears of it. Without a next one, nobody would.
    if (Date.now() - began >= LISTENED_MS) onBus(tell, start);
    else tell(false);
  });
}

export class LockedScreen {
  #told = false;
  /** As it was seen last. */
  #before = false;

  /**
   * @param {object} parts
   * @param {Pick<Electron.PowerMonitor, "on" | "getSystemIdleState">} parts.monitor
   * @param {() => void} parts.onChange
   * @param {string} [parts.platform] @param {(tell: Tell) => void} [parts.bus] @param {number} [parts.everyMs]
   */
  constructor({ monitor, onChange, platform = process.platform, bus = onBus, everyMs = ASKED_EVERY_MS }) {
    this.monitor = monitor;
    this.onChange = onChange;
    /** @type {Tell} */
    const tell = (locked) => {
      this.#told = locked;
      this.#look();
    };
    if (platform === "linux") bus(tell);
    else {
      monitor.on("lock-screen", () => tell(true));
      monitor.on("unlock-screen", () => tell(false));
    }
    setInterval(() => this.#look(), everyMs).unref();
  }

  get now() {
    return this.#look();
  }

  /** Everybody hears of a change, whoever has seen it by asking: it may be over by the next look, and some would go by it and others not. */
  #look() {
    const locked = this.#told || this.monitor.getSystemIdleState(1) === "locked";
    if (locked !== this.#before) {
      this.#before = locked;
      queueMicrotask(this.onChange);
    }
    return locked;
  }
}
