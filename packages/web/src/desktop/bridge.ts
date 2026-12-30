/**
 * What the desktop app offers a page it shows (packages/desktop/src/preload-page.cjs), and only a page of
 * the gateway it is set up for. In a browser there is none.
 *
 * The page can ask; the app decides. Linking opens a question of the app's own, and its switches for
 * screen, input and commands are not in here at all.
 */
export interface ThisComputer {
  /** Linked with this gateway. */
  linked: boolean;
  id?: string;
  name: string;
}

/** What another microphone has heard: the app's, up to when the page it called has one of its own. */
export interface HeardSound {
  samples: Float32Array;
  /** So many of them a second. */
  rate: number;
  /** After so many seconds of it the wake word is over. */
  word: number;
  /** It was heard so clearly that it can hardly have been anything else. */
  clear: boolean;
}

/** For the page at /companion, which draws the figure on the desktop: its window is as large as a tall card, without a frame or a ground. */
export interface CompanionBridge {
  /** Whether it is there now. Hidden, the page goes on: it hears of news, and comes back for them. `own`: something of it is
   *  told nowhere else, an answer to what was asked here for example; without it, the app's window in front is enough. */
  show(here: boolean, own: boolean): void;
  /** What the window consists of. Beside these areas there is no window: one sees and clicks what lies behind it. */
  shape(areas: ReadonlyArray<{ x: number; y: number; width: number; height: number }>): void;
  /** The person drags the figure. */
  moveBy(x: number, y: number): void;
  /** They let go of it: where it stands is kept. */
  moved(): void;
  /** The window with the whole stage, on this conversation, or with another page of the dashboard. */
  open(where: { session?: string; path?: string }): void;
  /** What the icon next to the clock says; and whether it listens, which the bar says while the figure has made room. */
  tell(state: { signedIn: boolean; unread: number; listens: boolean }): void;
  /** Seconds since somebody last used this computer: Infinity while it is locked, null where the desktop does not tell. */
  idle(): Promise<number | null>;
  /** Called by the wake word: what was said from there on, once. Null when nothing is known of it. */
  heard(): Promise<HeardSound | null>;
  /** What the app tells: somebody called, by hand or by the wake word; they sent it away; which edge of the screen is near;
   *  what the person sees of it. */
  onEvent(listener: (event: CompanionEvent) => void): void;
}
/** What the person sees. shown: the figure. window: the app's window instead, which tells the same news. aside: a bar only, while
 *  the assistant works on the screen. hidden: nothing, for they do not want to be disturbed, or something of the app's is in its place. */
export type Sight = "shown" | "window" | "aside" | "hidden";
export type CompanionEvent =
  | { type: "called"; by: "hand" }
  | { type: "called"; by: "word"; word: string }
  | { type: "leave" }
  | { type: "side"; side: "left" | "right" }
  | { type: "sight"; sight: Sight };

export interface DesktopBridge {
  computer(): Promise<ThisComputer>;
  link(code: string): Promise<{ ok: boolean; error?: string }>;
  /** The app's own window: address, switches, log. */
  openSettings(): void;
  /** An answer is waited for on this page: the app's window comes back when it stepped aside for the assistant. */
  needsYou(): void;
  /** A notice of the system, shown by the app: a click on it brings the app's window, also from the list the system keeps of
   *  past ones, where a page hears nothing of it any more. One with the same id takes the place of the one before. An older
   *  app has no such thing. */
  notify?(notice: { id: string; title: string; message: string }): void;
  /** This page has the microphone open: the app does not listen for its wake word beside it. */
  microphone(open: boolean): void;
  /** The screen is locked, or no longer. */
  onLocked(listener: (locked: boolean) => void): void;
  companion?: CompanionBridge;
}

export function desktopBridge(): DesktopBridge | undefined {
  return (globalThis as unknown as { starlingDesktop?: DesktopBridge }).starlingDesktop;
}
