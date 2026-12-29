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

/** For the page at /companion, which draws the figure on the desktop: its window is as large as a tall card, without a frame or a ground. */
export interface CompanionBridge {
  /** Whether it is there now. Hidden, the page goes on: it hears of news, and comes back for them. */
  show(here: boolean): void;
  /** What the window consists of. Beside these areas there is no window: one sees and clicks what lies behind it. */
  shape(areas: ReadonlyArray<{ x: number; y: number; width: number; height: number }>): void;
  /** The person drags the figure. */
  moveBy(x: number, y: number): void;
  /** They let go of it: where it stands is kept. */
  moved(): void;
  /** The window with the whole stage, on this conversation, or with another page of the dashboard. */
  open(where: { session?: string; path?: string }): void;
  /** What the icon next to the clock says. */
  tell(state: { signedIn: boolean; unread: number }): void;
  /** Seconds since somebody last used this computer. */
  idle(): Promise<number>;
  /** What the app tells: somebody called, by hand or by the wake word; they sent it away; which edge of the screen is near;
   *  whether it can be seen now, for the person may not want to be disturbed, or the assistant works on the screen. */
  onEvent(listener: (event: CompanionEvent) => void): void;
}
export type CompanionEvent =
  | { type: "called"; by: "hand" | "word" }
  | { type: "leave" }
  | { type: "side"; side: "left" | "right" }
  | { type: "visible"; visible: boolean };

export interface DesktopBridge {
  computer(): Promise<ThisComputer>;
  link(code: string): Promise<{ ok: boolean; error?: string }>;
  /** The app's own window: address, switches, log. */
  openSettings(): void;
  /** An answer is waited for on this page: the app's window comes back when it stepped aside for the assistant. */
  needsYou(): void;
  companion?: CompanionBridge;
}

export function desktopBridge(): DesktopBridge | undefined {
  return (window as unknown as { starlingDesktop?: DesktopBridge }).starlingDesktop;
}
