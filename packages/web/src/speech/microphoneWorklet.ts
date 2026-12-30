/**
 * Hands the microphone's sound to the page (voiceCapture.ts), in pieces of the length it asks for.
 *
 * This runs in the browser's audio thread. However busy the page is, with a figure to draw or a long text to set,
 * no sound is lost: the pieces wait until it has time for them. A ScriptProcessorNode, which runs in the page, lost
 * or repeated some while the figure was being loaded, and a recogniser made one word of a whole sentence.
 */

// A module of its own, or the page would seem to have what is declared here.
export {};

/** What there is in that thread, of which the page's own types know nothing. */
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: new (options: { processorOptions: { length: number } }) => AudioWorkletProcessor): void;

registerProcessor("microphone", class extends AudioWorkletProcessor {
  private piece: Float32Array<ArrayBuffer>;
  private filled = 0;
  private open = true;

  constructor({ processorOptions: { length } }: { processorOptions: { length: number } }) {
    super();
    this.piece = new Float32Array(length);
    this.port.onmessage = () => { this.open = false; };
  }

  /** The browser calls this for every 128 samples, for as long as it says that it goes on. */
  process([[samples]]: Float32Array[][]): boolean {
    if (samples) {
      this.piece.set(samples, this.filled);
      this.filled += samples.length;
      const { length } = this.piece;
      if (this.filled >= length) {
        // What is handed over is gone from here.
        this.port.postMessage(this.piece, [this.piece.buffer]);
        this.piece = new Float32Array(length);
        this.filled = 0;
      }
    }
    return this.open;
  }
});
