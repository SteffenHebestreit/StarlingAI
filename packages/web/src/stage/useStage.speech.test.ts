import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref } from "vue";
import { useMultimodalStore } from "@/stores/multimodal";

/** Whether the page can be talked to, with the real stores and an invented gateway: its socket, and what it says of the speech service. */
vi.mock("vue", async (original) => ({ ...await original<typeof import("vue")>(), onMounted: (run: () => void) => run(), onUnmounted: () => {}, onBeforeUnmount: () => {} }));
const voice = vi.hoisted(() => ({ options: undefined as undefined | { noSwitch?: boolean } }));
vi.mock("@/speech/useVoice", () => ({ useVoice: (options: { noSwitch?: boolean }) => { voice.options = options; return { conversation: ref(false), phase: ref("off"), activity: ref(null), notice: ref(""), approvalBySpeech: ref(false), spokenMark: () => undefined }; } }));
const { useStage } = await import("./useStage");
const { useGatewayStore } = await import("@/stores/gateway");

class Socket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  readyState = Socket.CONNECTING;
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor() {
    queueMicrotask(() => {
      this.readyState = Socket.OPEN;
      this.onopen?.();
      this.onmessage?.({ data: JSON.stringify({ type: "hello-ok", data: { sessions: [], openPrompts: [], serverNow: Date.now() } }) });
    });
  }
  send(raw: string) {
    const { id } = JSON.parse(raw) as { id: string };
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: "rpc.response", id, ok: true, payload: {} }) }));
  }
  close() { this.readyState = 3; }
}

/** What the gateway says of the two services; no answer at all while it is undefined. */
let speech: { stt: object; tts: object } | undefined;
let asked = 0;
const MINUTE = 60_000;
beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  setActivePinia(createPinia());
  asked = 0;
  const config = { maxUploadBytes: 1, files: { baseUrl: "" }, stt: { baseUrl: "http://speech.invalid" }, tts: { baseUrl: "http://speech.invalid", defaultLanguage: "German" }, wakeWord: { enabled: false, language: "de-DE", keywords: [], stopPhrases: [], silenceTimeoutMs: 4_000 } };
  const fetch = async (url: string) => {
    const status = url.endsWith("/api/multimodal/status");
    if (status) asked += 1;
    if (status && !speech) return new Response("", { status: 502 });
    return new Response(JSON.stringify(status ? { files: { ok: false }, vision: null, imageGeneration: null, ...speech } : url.endsWith("/api/multimodal/config") ? config : {}), { status: 200, headers: { "content-type": "application/json" } });
  };
  const target = { addEventListener: () => undefined, removeEventListener: () => undefined, visibilityState: "visible" };
  vi.stubGlobal("document", target);
  vi.stubGlobal("window", { setTimeout, clearTimeout, setInterval, clearInterval, fetch, speechSynthesis: {}, location: { protocol: "http:", host: "gw.invalid", origin: "http://gw.invalid" }, ...target });
  vi.stubGlobal("fetch", fetch);
  const storage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("sessionStorage", storage);
  vi.stubGlobal("navigator", { language: "de", mediaDevices: { getUserMedia: () => {} } });
  vi.stubGlobal("WebSocket", Socket);
});
const scope = { stop: () => {} };
afterEach(() => { scope.stop(); useGatewayStore().disconnect(); vi.useRealTimers(); vi.unstubAllGlobals(); });

async function open() {
  const gateway = useGatewayStore();
  Object.assign(gateway, { token: "t0k", wsUrl: "ws://gw.invalid/ws" });
  const lives = effectScope();
  scope.stop = () => lives.stop();
  const stage = lives.run(() => useStage({ beginAtOnce: false }))!;
  gateway.connect();
  const pass = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await nextTick(); await nextTick(); };
  await pass(2_000);
  return { stage, pass, gateway };
}

it("can be talked to soon after the speech service has come up, also when that was later than the gateway", async () => {
  for (const before of [{ stt: { ok: false }, tts: { ok: false } }, undefined]) {
    speech = before;
    const { stage, pass, gateway } = await open();
    expect([stage.canTalk.value, voice.options?.noSwitch], "it has no switch for reading aloud").toEqual([false, true]);
    asked = 0;
    await pass(10 * MINUTE);
    expect(asked, "once a minute").toBe(10);
    speech = { stt: { ok: true }, tts: { ok: true } };
    await pass(MINUTE + 2_000);
    expect(stage.canTalk.value).toBe(true);
    const known = asked;
    await pass(30 * MINUTE);
    expect(asked, "no need to ask any more").toBe(known);
    scope.stop(); gateway.disconnect(); setActivePinia(createPinia());
  }
});

it("asks at once when it is called, and not for a service that is switched off, or while there is no connection", async () => {
  speech = { stt: { ok: false }, tts: { ok: true } };
  const { stage, pass, gateway } = await open();
  speech = { stt: { ok: true }, tts: { ok: true } };
  stage.lookForSpeech(); await pass(100);
  expect(stage.canTalk.value).toBe(true);
  useMultimodalStore().status!.tts = { ok: false, disabled: true };
  useMultimodalStore().status!.stt = { ok: false, disabled: true };
  const known = asked;
  stage.lookForSpeech(); await pass(10 * MINUTE);
  expect(asked).toBe(known);
  // It hears, and cannot speak yet.
  speech = { stt: { ok: true }, tts: { ok: true } };
  Object.assign(useMultimodalStore().status!, { stt: { ok: true }, tts: { ok: false } });
  stage.lookForSpeech(); await pass(100);
  expect([asked, useMultimodalStore().status!.tts.ok]).toEqual([known + 1, true]);
  useMultimodalStore().status!.stt = { ok: false };
  gateway.disconnect(); stage.lookForSpeech(); await pass(100);
  expect(asked).toBe(known + 1);
});
