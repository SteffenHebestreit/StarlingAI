/**
 * An avatar in a page: its picture, the words that say what it is, and the time it needs. It is
 * drawn about thirty times a second while it moves or speaks and not at all in between, nor while
 * the page is hidden or the avatar scrolled out of view.
 *
 * Free of Vue: components/AvatarCanvas.vue puts it into an interface, avatarElement.ts into the
 * tutorials.
 */
import { AvatarActor, heard, type AvatarVoice } from "./avatarActor";
import { AvatarUnreachable, loadAvatar } from "./avatarFiles";
import { bustView, type AvatarMeta } from "./avatarFormat";
import type { AvatarMood } from "./avatarLife";
import { AvatarPlayer } from "./avatarPlayer";

export interface AvatarStageOptions {
  /** The element it stands in, which has a size and a position of its own: a square as large as fits, at the foot. */
  host: HTMLElement;
  /** Where its files are. */
  folder: string;
  /** What is heard of its voice right now, which moves the mouth. Asked for with every drawing and in between. */
  voice: () => AvatarVoice;
  /** Told when it is in the picture, and when it is not: there is none, it is long in coming, or this browser cannot draw it. */
  onShown: (shown: boolean) => void;
}

/** What an interface calls its state, in the orb's words (components/OrbCanvas.vue). Every other word is none of these. */
const MOODS: Readonly<Record<string, Exclude<AvatarMood, "speaking">>> = {
  listening: "listening", waiting: "waiting", activity: "working", output: "working",
};

/** Canvas pixels to a CSS pixel, at most: the picture is not worth more on a dense screen. */
const DENSEST = 1.5;
/** The least time between two drawings: every second frame of a common screen. */
const FRAME_MS = 30;
/** Between two movements it listens this often whether a voice has begun. */
const LISTEN_MS = 50;
/** So long its place may stay empty, while its files or the graphics card are on the way. */
const PATIENCE_MS = 3_000;
/** Files that did not come are asked for again after this time: a screen that is switched on before its server stays on for days. */
const RETRY_MS = 30_000;

// Neither takes a click: what the interface puts in the avatar's place, or around it, gets them.
// Its foot dissolves into the page.
const PICTURE = "position:absolute;left:50%;bottom:0;transform:translateX(-50%);pointer-events:none;opacity:0;transition:opacity 260ms ease-out;"
  + "mask-image:linear-gradient(#000 78%,transparent 99%);";
/** On a ground of its own, to be read on every page, in as many lines as they need: also where the page around it keeps its own text in one. */
const WORDS = "position:absolute;left:50%;bottom:2%;transform:translateX(-50%);pointer-events:none;box-sizing:border-box;width:max-content;max-width:100%;white-space:normal;"
  + "padding:.35em .75em;border-radius:1em;background:rgba(9,16,26,.84);color:#fff;font:600 11px/1.2 system-ui,sans-serif;letter-spacing:.03em;text-align:center;";

export class AvatarStage {
  private readonly actor = new AvatarActor();
  private readonly canvas = document.createElement("canvas");
  private readonly words = document.createElement("span");
  private readonly calmer = window.matchMedia("(prefers-reduced-motion: reduce)");
  private readonly inView: IntersectionObserver;
  private readonly resized: ResizeObserver;
  private player: AvatarPlayer | null = null;
  private meta: AvatarMeta | null = null;
  private mood: Exclude<AvatarMood, "speaking"> = "rest";
  private side = 0;
  private visible = true;
  /** Whether it is in the picture; null until that is known. */
  private shown: boolean | null = null;
  private beginning = false;
  private gone = false;
  private frame = 0;
  private timer: number | undefined;
  private retry: number | undefined;
  private patience: number | undefined;
  private lastDrawn = -Infinity;
  private warned = false;

  constructor(private readonly options: AvatarStageOptions) {
    const { host } = options;
    this.canvas.setAttribute("aria-hidden", "true");
    this.canvas.style.cssText = PICTURE;
    this.words.style.cssText = WORDS;
    this.words.hidden = true;
    host.append(this.canvas, this.words);
    // A page that is busy tells of several changes at once, the last one last.
    this.inView = new IntersectionObserver((entries) => {
      this.visible = entries.at(-1)!.isIntersecting;
      this.wake();
    });
    this.inView.observe(host);
    this.resized = new ResizeObserver(() => this.fit());
    this.resized.observe(host);
    this.fit();
    this.followCalm();
    this.calmer.addEventListener("change", this.followCalm);
    document.addEventListener("visibilitychange", this.wake);
    this.canvas.addEventListener("webglcontextlost", this.lost);
    this.canvas.addEventListener("webglcontextrestored", this.begin);
    this.giveTime();
    void this.begin();
  }

  /** What goes on, in the orb's words. */
  set state(state: string | null | undefined) {
    this.mood = MOODS[state ?? ""] ?? "rest";
    this.wake();
  }

  /** What stands at its foot: that this is an AI. Nothing where it is empty. */
  set label(words: string) {
    this.words.textContent = words;
    this.write();
  }

  /** Draws as soon as the page is next drawn. */
  private readonly wake = (): void => {
    window.clearTimeout(this.timer);
    this.timer = undefined;
    if (this.drawable && !this.frame) this.frame = requestAnimationFrame(this.draw);
  };

  private get drawable(): boolean {
    return this.player !== null && this.visible && this.side > 0 && !document.hidden && !this.gone;
  }

  private readonly draw = (now: number): void => {
    this.frame = 0;
    const { player, meta } = this;
    if (!this.drawable || !player || !meta) return;
    if (now - this.lastDrawn < FRAME_MS) {
      this.frame = requestAnimationFrame(this.draw);
      return;
    }
    this.lastDrawn = now;
    const pixels = Math.round(this.side * Math.min(window.devicePixelRatio || 1, DENSEST));
    if (this.canvas.width !== pixels || this.canvas.height !== pixels) [this.canvas.width, this.canvas.height] = [pixels, pixels];
    player.draw(this.actor.at(now, this.voice(), this.mood), bustView(meta));
    this.show(true);
    const wait = this.actor.nextAt - now;
    if (wait <= FRAME_MS) this.frame = requestAnimationFrame(this.draw);
    else this.timer = window.setTimeout(this.listen, Math.min(wait, LISTEN_MS));
  };

  /** Nothing moves: waits until something does, or a voice begins. */
  private readonly listen = (): void => {
    const wait = this.actor.nextAt - performance.now();
    if (wait <= 0 || this.voice()) this.wake();
    else this.timer = window.setTimeout(this.listen, Math.min(wait, LISTEN_MS));
  };

  /** What is heard. An interface may be asked before it has a player, and its avatar must not stop for that. */
  private voice(): AvatarVoice {
    try {
      return heard(this.options.voice());
    } catch (error) {
      if (!this.warned) console.warn("The avatar was not told what is heard.", error);
      this.warned = true;
      return null;
    }
  }

  private readonly begin = async (): Promise<void> => {
    // What the graphics card took back and gave again before the avatar was ready goes to the beginning under way.
    if (this.beginning || this.gone) return;
    this.beginning = true;
    try {
      const files = await loadAvatar(this.options.folder);
      if (this.gone) return;
      if (!files) return this.show(false);
      const player = await AvatarPlayer.create(this.canvas, files);
      if (this.gone) return player?.dispose();
      this.meta = files.meta;
      this.player = player;
      this.wake();
    } catch (error) {
      if (this.gone) return;
      console.warn(`The avatar cannot be shown. ${error instanceof Error ? error.message : String(error)}`);
      this.show(false);
      if (error instanceof AvatarUnreachable) this.retry = window.setTimeout(this.begin, RETRY_MS);
    } finally {
      this.beginning = false;
    }
  };

  // The graphics card may take back what it was given, on a phone above all, and give it again, most often at once.
  private readonly lost = (event: Event): void => {
    event.preventDefault();
    this.player = null;
    this.canvas.style.opacity = "0";
    this.giveTime();
  };

  /** Gives it a moment to come before its place goes to something else. */
  private giveTime(): void {
    window.clearTimeout(this.patience);
    this.patience = window.setTimeout(() => {
      if (!this.player) this.show(false);
    }, PATIENCE_MS);
  }

  private readonly followCalm = (): void => {
    this.actor.calm = this.calmer.matches;
    this.wake();
  };

  private fit(): void {
    const { clientWidth, clientHeight } = this.options.host;
    this.side = Math.min(clientWidth, clientHeight);
    this.canvas.style.width = this.canvas.style.height = `${this.side}px`;
    this.words.style.fontSize = `${Math.max(11, Math.round(this.side / 40))}px`;
    this.wake();
  }

  private write(): void {
    this.words.hidden = !this.shown || !this.words.textContent;
  }

  private show(shown: boolean): void {
    this.canvas.style.opacity = shown ? "1" : "0";
    if (this.shown === shown) return;
    this.shown = shown;
    this.write();
    this.options.onShown(shown);
  }

  dispose(): void {
    this.gone = true;
    cancelAnimationFrame(this.frame);
    window.clearTimeout(this.timer);
    window.clearTimeout(this.retry);
    window.clearTimeout(this.patience);
    this.inView.disconnect();
    this.resized.disconnect();
    this.calmer.removeEventListener("change", this.followCalm);
    document.removeEventListener("visibilitychange", this.wake);
    this.canvas.removeEventListener("webglcontextlost", this.lost);
    this.canvas.removeEventListener("webglcontextrestored", this.begin);
    this.player?.dispose();
    this.canvas.remove();
    this.words.remove();
  }
}
