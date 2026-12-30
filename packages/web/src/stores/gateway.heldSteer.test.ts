import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { effectScope } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import { holdAppUpdate, watchAppUpdate } from "@/composables/appUpdate";
import { useGatewayStore } from "./gateway";

/**
 * A message typed into a turn that the turn never read comes back with the turn's final status
 * (unconsumedSteering), and the page sends it on as the next turn by itself.
 */

type Sent = { id: string; method: string; params?: Record<string, unknown> };

class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static last: FakeSocket | null = null;
  readyState = FakeSocket.CONNECTING;
  sent: Sent[] = [];
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor(public url: URL | string) {
    FakeSocket.last = this;
    queueMicrotask(() => {
      this.readyState = FakeSocket.OPEN;
      this.onopen?.();
      this.push({ type: "hello-ok", data: { sessions: [] } });
    });
  }
  send(raw: string): void {
    const frame = JSON.parse(raw) as Sent;
    this.sent.push(frame);
    queueMicrotask(() => this.push({ type: "rpc.response", id: frame.id, ok: true, payload: replyTo(frame) }));
  }
  close(): void {
    this.readyState = FakeSocket.CLOSED;
  }
  push(message: unknown): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

const SESSION = "sess-invented-0001";

function replyTo(frame: Sent): unknown {
  switch (frame.method) {
    case "session.create": return { sessionId: SESSION };
    case "session.list": return [{ id: SESSION, channel: "webchat", createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), messageCount: 0 }];
    case "chat.send": return { accepted: true };
    default: return {};
  }
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
  }
}

describe("a message the turn never read", () => {
  let steerBodies: Array<Record<string, unknown>>;

  beforeEach(() => {
    vi.useFakeTimers();
    setActivePinia(createPinia());
    steerBodies = [];
    FakeSocket.last = null;
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/steer")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        steerBodies.push(body);
        return json({ steered: true, active: true, id: body["clientMessageId"] });
      }
      return json({});
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function startTurn() {
    const gateway = useGatewayStore();
    gateway.token = "t0k";
    gateway.wsUrl = "ws://gw.invalid/ws";
    gateway.connect();
    await settle();
    expect(gateway.connected).toBe(true);
    const sending = gateway.sendMessage("Which shelf holds the most weight?");
    await settle();
    await sending;
    const socket = FakeSocket.last!;
    const first = socket.sent.find((frame) => frame.method === "chat.send")!;
    const requestId = String(first.params?.["requestId"]);
    socket.push({ type: "status", data: { status: "accepted", requestId } });
    await settle();
    return { gateway, socket, requestId };
  }

  it("goes out as the next turn once the turn has ended on its own", async () => {
    const { gateway, socket, requestId } = await startTurn();

    const outcome = await gateway.steerRunningTurn("Only the strongest variant, with accessories.");
    await settle();
    expect(outcome).toBe("queued");
    const clientId = String(steerBodies[0]?.["clientMessageId"]);

    socket.push({ type: "status", data: {
      status: "ok",
      requestId,
      response: "The standard shelf holds 80 kg.",
      unconsumedSteering: [{ id: clientId, text: "Only the strongest variant, with accessories." }],
    } });
    await settle();

    const sends = socket.sent.filter((frame) => frame.method === "chat.send");
    expect(sends).toHaveLength(2);
    expect(sends[1]?.params?.["message"]).toBe("Only the strongest variant, with accessories.");
  });

  it("asks for an answer made for a stage while the page with one is on screen, as the message before did", async () => {
    for (const onStage of [true, false]) {
      setActivePinia(createPinia());
      steerBodies = [];
      useGatewayStore().stageOnScreen = onStage;
      const { gateway, socket, requestId } = await startTurn();
      await gateway.steerRunningTurn("Only the strongest one.");
      await settle();
      socket.push({ type: "status", data: {
        status: "ok", requestId, response: "The standard shelf holds 80 kg.",
        unconsumedSteering: [{ id: String(steerBodies[0]?.["clientMessageId"]), text: "Only the strongest one." }],
      } });
      await settle();
      const sends = socket.sent.filter((frame) => frame.method === "chat.send");
      expect(sends).toHaveLength(2);
      expect(sends.map((frame) => frame.params?.["stage"])).toEqual(onStage ? [true, true] : [undefined, undefined]);
    }
  });

  it("keeps the mark of one that was spoken, and gives none to one that was typed", async () => {
    for (const spoken of [true, false]) {
      setActivePinia(createPinia());
      steerBodies = [];
      const { gateway, socket, requestId } = await startTurn();
      await gateway.steerRunningTurn("Only the strongest one.", spoken ? { spoken: { spoken: true } } : {});
      await settle();
      socket.push({ type: "status", data: {
        status: "ok", requestId, response: "The standard shelf holds 80 kg.",
        unconsumedSteering: [{ id: String(steerBodies[0]?.["clientMessageId"]), text: "Only the strongest one." }],
      } });
      await settle();
      const next = socket.sent.filter((frame) => frame.method === "chat.send")[1];
      expect(next?.params?.["message"]).toBe("Only the strongest one.");
      expect(next?.params?.["spoken"]).toBe(spoken ? true : undefined);
    }
  });

  it("sent again by hand is a message like a typed one: nobody has just cut an answer off with it", async () => {
    const { gateway, socket, requestId } = await startTurn();
    await gateway.steerRunningTurn("Only the strongest one.", { spoken: { spoken: true } });
    await settle();
    socket.push({ type: "status", data: {
      status: "error", requestId, error: "The model did not answer.",
      unconsumedSteering: [{ id: String(steerBodies[0]?.["clientMessageId"]), text: "Only the strongest one." }],
    } });
    await settle();
    expect(socket.sent.filter((frame) => frame.method === "chat.send")).toHaveLength(1);
    const unread = gateway.messages.find((message) => message.steer?.state === "undelivered");
    await gateway.resendSteer(unread!.id);
    await settle();
    const next = socket.sent.filter((frame) => frame.method === "chat.send")[1];
    expect(next?.params?.["message"]).toBe("Only the strongest one.");
    expect(next?.params).not.toHaveProperty("spoken");
    expect(next?.params).not.toHaveProperty("heardReply");
  });

  it("is on this page and nowhere else: a new build does not reload it away, not even from a tab nobody looks at", async () => {
    const reload = vi.fn();
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/", component: { render: () => null } }] });
    const onNewBuild = watchAppUpdate(router, { reload, load: vi.fn(), notify: vi.fn(), dismiss: () => false, hidden: () => true, used: () => true, typed: () => false, onHidden: () => undefined });
    const { gateway, socket, requestId } = await startTurn();
    const shell = effectScope();
    shell.run(() => { holdAppUpdate(() => gateway.reloadCosts); });
    const typeInto = async () => {
      await gateway.steerRunningTurn("Only the strongest one.");
      await settle();
      return { id: String(steerBodies.at(-1)?.["clientMessageId"]), text: "Only the strongest one." };
    };
    const end = async (turn: string, status: Record<string, unknown>) => {
      socket.push({ type: "status", data: { requestId: turn, response: "The standard shelf holds 80 kg.", ...status } });
      await settle();
    };
    const sends = () => socket.sent.filter((frame) => frame.method === "chat.send");

    const unread = await typeInto();
    onNewBuild();
    // Between the end of the turn that never read it and the next one, which it opens.
    await end(requestId, { status: "ok", unconsumedSteering: [unread] });
    expect(sends()).toHaveLength(2);
    expect(reload).not.toHaveBeenCalled();

    // A turn that failed sends nothing on: it stands there with its button until the person sends it.
    const left = await typeInto();
    await end(String(sends()[1]!.params!["requestId"]), { status: "error", error: "The model did not answer.", unconsumedSteering: [left] });
    expect(gateway.isLoading).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    await gateway.resendSteer(gateway.messages.find((message) => message.steer?.state === "undelivered")!.id);
    await settle();
    expect(reload).not.toHaveBeenCalled();
    await end(String(sends()[2]!.params!["requestId"]), { status: "ok" });
    expect(reload).toHaveBeenCalledTimes(1);
    shell.stop();
  });

  it("is offered to be sent again when another message got ahead of it and that turn is stopped: nothing sends it by itself then", async () => {
    const { gateway, socket, requestId } = await startTurn();
    await gateway.steerRunningTurn("Only the strongest one.");
    await settle();
    socket.push({ type: "status", data: {
      status: "ok", requestId, response: "The standard shelf holds 80 kg.",
      unconsumedSteering: [{ id: String(steerBodies[0]?.["clientMessageId"]), text: "Only the strongest one." }],
    } });
    void gateway.sendMessage("And in white?");
    await settle();
    const states = () => gateway.messages.flatMap(({ steer }) => (steer ? [steer.state] : []));
    expect(states()).toEqual(["held"]);
    void gateway.cancelTurn();
    await settle();
    expect(states()).toEqual(["undelivered"]);
    expect(socket.sent.filter((frame) => frame.method === "chat.send").map((frame) => frame.params?.["message"])).toEqual(["Which shelf holds the most weight?", "And in white?"]);
  });

  it("carries what the person had heard of the answer they talked over", async () => {
    const { gateway, socket } = await startTurn();
    await gateway.sendMessage("And in white?", undefined, undefined, undefined, { spoken: { spoken: true, heardReply: "The standard shelf holds" } });
    await settle();
    const params = socket.sent.filter((frame) => frame.method === "chat.send").at(-1)?.params;
    expect(params).toMatchObject({ message: "And in white?", spoken: true, heardReply: "The standard shelf holds" });
  });

  it("goes out after a delegated, reviewed turn as well", async () => {
    const { gateway, socket, requestId } = await startTurn();
    const now = new Date().toISOString();
    const swarmState = {
      sessionId: SESSION,
      tasks: { t1: { id: "t1", agentName: "researcher", status: "completed", attempts: [{ id: "a1", status: "completed", startedAt: now, completedAt: now }] } },
    };
    socket.push({ type: "agent.progress", data: { requestId, id: `${SESSION}:p:1`, kind: "plan", text: "Plan: look up the shelf ratings.", timestamp: now } });
    socket.push({ type: "agent.tool_start", data: { requestId, toolCallId: "c1", name: "record_plan", args: {} } });
    socket.push({ type: "agent.tool_done", data: { requestId, toolCallId: "c1", name: "record_plan", result: "ok" } });
    socket.push({ type: "agent.tool_start", data: { requestId, toolCallId: "c2", name: "delegate_to_agent", args: { agent: "researcher" } } });
    socket.push({ type: "status", data: { requestId, status: "delegating", message: "researcher started", sourceAgent: "researcher", delegated: true, lifecycle: "started" } });
    socket.push({ type: "agent.swarm", data: { requestId, swarmState } });
    socket.push({ type: "agent.heartbeat", data: { requestId, sourceAgent: "researcher", delegated: true, activity: "reading", chars: 1200 } });
    socket.push({ type: "agent.tool_start", data: { requestId, toolCallId: "r1", name: "web_fetch", args: { url: "https://shelves.invalid/spec" }, sourceAgent: "researcher", delegated: true } });
    socket.push({ type: "agent.tool_done", data: { requestId, toolCallId: "r1", name: "web_fetch", result: "spec", sourceAgent: "researcher", delegated: true } });
    socket.push({ type: "status", data: { requestId, status: "delegating", message: "researcher finished", sourceAgent: "researcher", delegated: true, lifecycle: "completed" } });
    socket.push({ type: "agent.tool_done", data: { requestId, toolCallId: "c2", name: "delegate_to_agent", result: "findings" } });
    socket.push({ type: "agent.progress", data: { requestId, id: `${SESSION}:p:2`, kind: "step_done", text: "Step 1 done.", timestamp: now } });
    socket.push({ type: "status", data: { requestId, status: "reviewing", message: "Reviewing", iteration: 1 } });
    await settle();

    const outcome = await gateway.steerRunningTurn("Only the strongest variant, with accessories.");
    await settle();
    expect(outcome).toBe("queued");
    const clientId = String(steerBodies[0]?.["clientMessageId"]);
    socket.push({ type: "agent.reasoning", data: { requestId, text: "checking" } });
    await settle();

    socket.push({ type: "status", data: {
      status: "ok",
      requestId,
      response: "The standard shelf holds 80 kg.",
      toolCallsExecuted: 1,
      guardrailEvents: [{ type: "qa_delivery_loop", details: "fail" }],
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      swarmState,
      performance: { turnDurationMs: 580000, llmCalls: 2, llmTimeMs: 99000, toolIterations: 1, finishReason: "stop" },
      unconsumedSteering: [{ id: clientId, text: "Only the strongest variant, with accessories." }],
    } });
    await settle();

    const sends = socket.sent.filter((frame) => frame.method === "chat.send");
    expect(sends.map((frame) => frame.params?.["message"])).toEqual(["Which shelf holds the most weight?", "Only the strongest variant, with accessories."]);
    expect(gateway.messages.filter((message) => message.steer).map((message) => message.steer?.state)).toEqual([]);
  });

  // The final status of a delegated turn can come without a swarm state (the runtime keeps none
  // to persist, e.g. a plan's step ran the specialist): the page then records the run it followed
  // live, which it holds as reactive state.
  it("goes out when the final status brings no swarm state of its own", async () => {
    const { gateway, socket, requestId } = await startTurn();
    const now = new Date().toISOString();
    socket.push({ type: "agent.swarm", data: { requestId, swarmState: {
      objective: "Look up the shelf ratings",
      startedAt: now,
      updatedAt: now,
      tasks: { t1: { id: "t1", title: "Shelf ratings", agentName: "researcher", status: "completed", attempts: [] } },
    } } });
    await settle();

    const outcome = await gateway.steerRunningTurn("Only the strongest variant, with accessories.");
    await settle();
    expect(outcome).toBe("queued");
    const clientId = String(steerBodies[0]?.["clientMessageId"]);

    socket.push({ type: "status", data: {
      status: "ok",
      requestId,
      response: "The standard shelf holds 80 kg.",
      unconsumedSteering: [{ id: clientId, text: "Only the strongest variant, with accessories." }],
    } });
    await settle();

    const sends = socket.sent.filter((frame) => frame.method === "chat.send");
    expect(sends.map((frame) => frame.params?.["message"])).toEqual(["Which shelf holds the most weight?", "Only the strongest variant, with accessories."]);
    // The run is still on record for the session's swarm history.
    expect(gateway.currentSessionSwarmRuns.map((run) => run.state.objective)).toEqual(["Look up the shelf ratings"]);
  });
});
