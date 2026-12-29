import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { responseErrorMessage } from "@/composables/httpErrors";
import { SpeechStream } from "@/speech/speechStream";
import { GatewayHttpError, useGatewayStore } from "./gateway";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const text = (status: number, body: string) => new Response(body, { status, headers: { "content-type": "text/plain" } });

describe("gateway.authorizedFetch", () => {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  let next: () => Response;

  beforeEach(() => {
    setActivePinia(createPinia());
    calls.length = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return next();
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    [401, () => json(401, { error: "Unauthorized" })],
    [403, () => json(403, { error: "operator role required" })],
    [404, () => text(404, "Not Found")],
    [500, () => json(500, {})],
    [503, () => new Response("", { status: 503 })],
  ])("throws a GatewayHttpError that carries the status %i, with the message it always had", async (status, response) => {
    const gateway = useGatewayStore();
    next = response;
    const error = await gateway.authorizedFetch("/api/anything").then(() => null, (err: unknown) => err);

    expect(error).toBeInstanceOf(GatewayHttpError);
    expect(error).toBeInstanceOf(Error);
    expect((error as GatewayHttpError).status).toBe(status);
    expect((error as GatewayHttpError).name).toBe("GatewayHttpError");
    // The message is still exactly what responseErrorMessage says for that answer.
    expect((error as GatewayHttpError).message).toBe(await responseErrorMessage(response()));
  });

  it("hands the parsed JSON body along", async () => {
    const gateway = useGatewayStore();
    next = () => json(409, { error: "already exists", id: "kb-1" });
    const error = await gateway.authorizedFetch("/api/knowledge-bases", { method: "POST" }).then(() => null, (err: unknown) => err);
    expect(error).toMatchObject({ status: 409, message: "already exists", body: { error: "already exists", id: "kb-1" } });
  });

  it("returns a good answer untouched, and sends the token to the REST base of the socket URL", async () => {
    const gateway = useGatewayStore();
    gateway.token = "t0k";
    gateway.wsUrl = "wss://gw.example:8443/ws/?client=web#x";
    next = () => json(200, { ok: true });
    const response = await gateway.authorizedFetch("/api/health/subsystems");
    expect(await response.json()).toEqual({ ok: true });
    expect(calls[0]?.url).toBe("https://gw.example:8443/api/health/subsystems");
    expect(new Headers(calls[0]?.init?.headers).get("Authorization")).toBe("Bearer t0k");
    expect(gateway.restBaseUrl()).toBe("https://gw.example:8443");
  });

  describe("that is refused", () => {
    /** `whose`: what the gateway says to the question whose sign-in this is. */
    async function refused(whose: () => Response) {
      const gateway = useGatewayStore();
      Object.assign(gateway, { token: "t0k", wsUrl: "wss://gw.example/ws", connected: true });
      vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        return url.endsWith("/api/auth/me") ? whose() : json(401, { error: "Unauthorized" });
      }));
      const error = await gateway.authorizedFetch("/api/multimodal/stt", { method: "POST" }).then(() => null, (err: unknown) => err);
      expect(error, "whoever asked still hears of it").toMatchObject({ status: 401, message: "Unauthorized" });
      for (let step = 0; step < 20; step += 1) await Promise.resolve();
      return { signedIn: gateway.token, connected: gateway.connected, signInAgain: gateway.authFailed };
    }

    it("with a sign-in that is over, ends the connection as well, which was let in while it was good", async () => {
      expect(await refused(() => json(401, { error: "Unauthorized" }))).toEqual({ signedIn: "", connected: false, signInAgain: true });
      expect(calls.map(({ url }) => url)).toEqual(["https://gw.example/api/multimodal/stt", "https://gw.example/api/auth/me"]);
      expect(new Headers(calls[1]?.init?.headers).get("Authorization")).toBe("Bearer t0k");
    });

    it("for a reason of its own, a wrong password for example, or while the gateway cannot say, changes nothing", async () => {
      const asBefore = { signedIn: "t0k", connected: true, signInAgain: false };
      expect(await refused(() => json(200, { username: "mira", role: "operator" }))).toEqual(asBefore);
      expect(await refused(() => json(503, {}))).toEqual(asBefore);
      expect(await refused(() => { throw new TypeError("fetch failed"); })).toEqual(asBefore);
    });

    it("asks nothing where nobody has signed in, or when it is refused for something else", async () => {
      const gateway = useGatewayStore();
      Object.assign(gateway, { token: "", wsUrl: "wss://gw.example/ws", connected: true });
      next = () => json(401, { error: "Unauthorized" });
      await gateway.authorizedFetch("/api/anything").catch(() => undefined);
      gateway.token = "t0k";
      for (const answer of [() => json(403, {}), () => text(404, "Not Found"), () => json(500, {}), () => json(200, {})]) {
        next = answer;
        await gateway.authorizedFetch("/api/anything").catch(() => undefined);
      }
      expect(calls.map(({ url }) => url)).toEqual(Array(5).fill("https://gw.example/api/anything"));
      expect([gateway.connected, gateway.authFailed]).toEqual([true, false]);
    });

    it("does not end the sign-in that has taken the place of its own meanwhile", async () => {
      expect(await refused(() => {
        useGatewayStore().token = "signed-in-anew";
        return json(401, {});
      })).toEqual({ signedIn: "signed-in-anew", connected: true, signInAgain: false });
    });
  });

  it("asks for speech that can be played while it is made, and gives a whole clip where only that comes", async () => {
    const gateway = useGatewayStore();
    const abort = new AbortController();
    // Four samples at 8 kHz, begun before their number was known.
    const wav = Uint8Array.from(atob("UklGRv////9XQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0Yf////8AQADAACAA4A=="), (char) => char.charCodeAt(0));
    next = () => new Response(wav, { headers: { "content-type": "audio/wav" } });
    const stream = await gateway.streamSpeech({ text: "Hallo.", language: "de" }, { signal: abort.signal }) as SpeechStream;
    expect(stream).toBeInstanceOf(SpeechStream);
    await stream.made;
    expect([...stream.read(0, stream.length)]).toEqual([0.5, -0.5, 0.25, -0.25]);
    expect(calls[0]?.url).toMatch(/\/api\/multimodal\/tts$/);
    expect(calls[0]?.init).toMatchObject({ method: "POST", signal: abort.signal });
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ text: "Hallo.", language: "de", stream: true });
    next = () => new Response("ID3", { headers: { "content-type": "audio/mpeg" } });
    expect(await gateway.streamSpeech({ text: "Hallo." })).toBeInstanceOf(Blob);
    // What is saved or downloaded is asked for whole.
    await gateway.synthesizeSpeech({ text: "Hallo." });
    expect(JSON.parse(String(calls[2]?.init?.body))).toEqual({ text: "Hallo." });
  });
});
