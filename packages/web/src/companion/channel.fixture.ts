/** A BroadcastChannel in memory, for tests: the one of Node keeps a run alive for as long as it is open. */
export class ChannelInMemory {
  static readonly open = new Set<ChannelInMemory>();
  onmessage: ((event: { data: unknown }) => void) | null = null;

  constructor(readonly name: string) {
    ChannelInMemory.open.add(this);
  }
  postMessage(data: unknown): void {
    for (const other of [...ChannelInMemory.open]) if (other !== this && other.name === this.name) other.onmessage?.({ data: structuredClone(data) });
  }
  close(): void {
    ChannelInMemory.open.delete(this);
  }
}
