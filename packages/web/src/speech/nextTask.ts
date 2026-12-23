/**
 * Runs something in a task of its own, soon. A timer would do the same, but in a page that is not
 * looked at a browser lets timers wait for up to a second.
 */

const waiting: Array<() => void> = [];
let channel: MessageChannel | null = null;

export function nextTask(run: () => void): void {
  if (!channel) {
    channel = new MessageChannel();
    channel.port1.onmessage = () => waiting.shift()?.();
  }
  waiting.push(run);
  channel.port2.postMessage(null);
}
