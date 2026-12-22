/**
 * Keeps the screen on during a hands-free conversation. A phone that goes dark suspends the page: the
 * microphone hears nothing more and the voice falls silent in the middle of a sentence.
 */
export class ScreenAwake {
  private wanted = false;
  private lock: WakeLockSentinel | null = null;

  /** Keeps the screen on until release(). The browser gives the lock back whenever the page is hidden. */
  keep(): void {
    if (this.wanted) return;
    this.wanted = true;
    document.addEventListener("visibilitychange", this.request);
    void this.request();
  }

  release(): void {
    this.wanted = false;
    document.removeEventListener("visibilitychange", this.request);
    void this.lock?.release().catch(() => undefined);
    this.lock = null;
  }

  private readonly request = async (): Promise<void> => {
    if (document.visibilityState !== "visible" || (this.lock && !this.lock.released)) return;
    // Not every browser has it, and one saves its battery instead: then the screen goes dark as usual.
    const lock = await (navigator as Partial<Navigator>).wakeLock?.request("screen").catch(() => null);
    if (!lock) return;
    if (this.wanted && (!this.lock || this.lock.released)) this.lock = lock;
    else void lock.release().catch(() => undefined);
  };
}
