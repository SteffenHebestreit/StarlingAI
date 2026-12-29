/**
 * What the desktop app offers a page it shows (packages/desktop/src/preload.cjs), and only a page of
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

export interface DesktopBridge {
  computer(): Promise<ThisComputer>;
  link(code: string): Promise<{ ok: boolean; error?: string }>;
  /** The app's own window: address, switches, log. */
  openSettings(): void;
}

export function desktopBridge(): DesktopBridge | undefined {
  return (window as unknown as { starlingDesktop?: DesktopBridge }).starlingDesktop;
}
