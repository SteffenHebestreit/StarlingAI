/** The live picture of a computer session: how often the page asks for one, and what it does when there is none any more. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useComputerStore } from "./computer";
import { useGatewayStore } from "./gateway";

const session = (state = "active") => ({ id: "cs-1", adapter: "linked_computer", state, createdAt: 1, updatedAt: 1, leaseOwner: "chat-a" });

let listed: Array<ReturnType<typeof session>> = [];
let picture: () => Promise<unknown> = async () => ({ ok: true });
let asked: string[] = [];

beforeEach(async () => {
  vi.useFakeTimers();
  setActivePinia(createPinia());
  listed = [session()];
  picture = async () => ({ ok: true });
  asked = [];
  const gateway = useGatewayStore();
  gateway.connected = true;
  vi.spyOn(gateway, "rpc").mockImplementation(async (method: string) => {
    asked.push(method);
    return method === "computer.list_sessions" ? { sessions: listed } : picture();
  });
});

afterEach(() => {
  useComputerStore().observeSession(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const pictures = () => asked.filter((method) => method === "computer.request_screenshot").length;

describe("the live picture of a computer session", () => {
  it("is asked for once a second, but not while the last request is still out", async () => {
    useComputerStore();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(pictures()).toBe(3);
    let arrives = (): void => undefined;
    picture = () => new Promise((resolve) => { arrives = () => resolve({ ok: true }); });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(pictures()).toBe(4);
    arrives();
    picture = async () => { throw new Error("RPC timeout"); };
    await vi.advanceTimersByTimeAsync(2_000);
    expect(pictures()).toBe(6);
  });

  it("ends when the gateway says there is none: the session ended, and nobody told this page", async () => {
    const store = useComputerStore();
    await vi.advanceTimersByTimeAsync(1_000);
    listed = [session("stopped")];
    picture = async () => ({ ok: false, error: "No active session: cs-1" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(store.sessions.map(({ state }) => state)).toEqual(["stopped"]);
    expect(pictures()).toBe(2);
  });
});
