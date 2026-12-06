import { inflateSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { _resetModelEndpointPoliciesForTests, registerModelEndpointPolicy, type ModelEndpointTarget } from "../providers/endpoint-policy.js";
import {
  diffSuggestion,
  httpProbeTransport,
  levelsSeparate,
  probeModel,
  probeStopMessage,
  solidPng,
  suggestProfileFromProbe,
  type ProbeCallResult,
  type ProbeTransport,
} from "../providers/model-probe.js";
import { resolveModelProfile } from "../providers/model-profiles.js";
import type { ChatTemplateFacts, ModelServerInfo } from "../providers/model-server-info.js";

type Body = Record<string, unknown>;
type Reply = { status: number; json: unknown; ms: number };

interface FakeModel {
  /** HTTP status + message for a body the server refuses, or undefined to answer it. */
  refuse?: (body: Body) => { status: number; message: string } | undefined;
  /** Reasoning characters for an accepted body. */
  reasoning: (body: Body, run: number) => number;
  sees?: boolean;
  callsTools?: boolean;
}

/** A transport that plays a model server, records every body, and counts runs per body shape. */
function fakeServer(model: FakeModel) {
  const bodies: Body[] = [];
  const runs = new Map<string, number>();
  const transport: ProbeTransport = async (body) => {
    bodies.push(body);
    const refusal = model.refuse?.(body);
    if (refusal) return { status: refusal.status, json: { error: { message: refusal.message } }, ms: 5 } satisfies Reply;
    const key = JSON.stringify({ e: body["reasoning_effort"], k: body["chat_template_kwargs"] });
    const run = runs.get(key) ?? 0;
    runs.set(key, run + 1);
    const messages = body["messages"] as Array<{ role: string; content: unknown }>;
    const reasoning = "r".repeat(model.reasoning(body, run));
    if (body["tools"] && model.callsTools !== false) {
      return { status: 200, ms: 5, json: { choices: [{ finish_reason: "tool_calls", message: { content: null, reasoning_content: reasoning, tool_calls: [{ function: { name: "get_weather" } }] } }] } };
    }
    if (body["response_format"]) {
      return { status: 200, ms: 5, json: { choices: [{ message: { content: '{"city":"Leipzig","population":600000}', reasoning_content: reasoning } }] } };
    }
    if (Array.isArray(messages.at(-1)?.content)) {
      return { status: 200, ms: 5, json: { choices: [{ message: { content: model.sees === false ? "I cannot see images." : "Red.", reasoning_content: reasoning } }] } };
    }
    return { status: 200, ms: 5, json: { choices: [{ finish_reason: "stop", message: { content: "9", reasoning_content: reasoning } }] } };
  };
  return { transport, bodies };
}

const kwargs = (body: Body) => (body["chat_template_kwargs"] ?? {}) as Record<string, unknown>;
const effort = (body: Body) => body["reasoning_effort"] as string | undefined;
const toggledOff = (body: Body, key = "enable_thinking") => kwargs(body)[key] === false;

/** Graded like Qwen4 on llama.cpp: medium refused, the toggle with a level refused, levels honoured. */
const GRADED: FakeModel = {
  refuse: (body) => {
    if (effort(body) === "medium") return { status: 400, message: 'reasoning_effort "medium" is not supported by the chat template,\n  supported levels: low, high, xhigh' };
    if (toggledOff(body) && effort(body) && effort(body) !== "none") return { status: 500, message: "------------\nWhile executing CallExpression" };
    return undefined;
  },
  reasoning: (body) => {
    if (effort(body) === "none" || toggledOff(body)) return 0;
    return ({ low: 100, high: 400, xhigh: 800 } as Record<string, number>)[effort(body) ?? "high"] ?? 400;
  },
};

/** Accepts every level and reasons the same at each, like Qwen3.6 did (5 repeats, 2026-09-09). */
const FLAT: FakeModel = {
  reasoning: (body, run) => (effort(body) === "none" || toggledOff(body) ? 0 : 300 + (run % 3) * 40),
};

const gradedTemplate: ChatTemplateFacts = {
  hash: "0123456789abcdef",
  length: 100,
  toolCallSyntax: "qwen-xml",
  thinkingToggle: "enable_thinking",
  reasoningEffort: { accepted: ["xhigh", "high", "low", "off"], default: "high", conflictsWithToggle: true },
  reasoningTag: "think",
  systemRole: "supported",
};

function serverInfo(template?: ChatTemplateFacts): ModelServerInfo {
  return {
    model: "x",
    kind: "llama-swap",
    listed: true,
    instances: [{ id: "x", ...(template ? { template } : {}) }],
    notLoaded: [],
    errors: [],
  };
}

const TODAY = new Date("2026-12-04T12:00:00Z");

describe("probeModel + suggestProfileFromProbe", () => {
  it("proposes the effort mechanism for a graded model, with medium mapped to nothing", async () => {
    const { transport, bodies } = fakeServer(GRADED);
    const info = serverInfo(gradedTemplate);
    const report = await probeModel({ model: "invented-graded-35b", transport, serverInfo: info, repeats: 3 });

    // A refused condition is not repeated.
    expect(report.thinking?.effort_medium).toHaveLength(1);
    expect(report.thinking?.toggle_off_with_effort_low).toHaveLength(1);
    expect(report.thinking?.effort_low).toHaveLength(3);
    expect(report.thinking?.effort_medium?.[0]?.error).toBe('reasoning_effort "medium" is not supported by the chat template, supported levels: low, high, xhigh');

    // The probe's own non-thinking calls use the measured off switch.
    const later = bodies.filter((body) => body["tools"] || body["response_format"] || Array.isArray((body["messages"] as Array<{ content: unknown }>).at(-1)?.content));
    expect(later).toHaveLength(5);
    for (const body of later) expect(body["reasoning_effort"]).toBe("none");
    expect(report.tools && Object.keys(report.tools)).toEqual(["auto", "required", "required_qwen_xml_opener"]);
    const opener = bodies.find((body) => (body["messages"] as Array<{ role: string; content: unknown }>).at(-1)?.role === "assistant");
    expect((opener?.["messages"] as Array<{ content: string }>).at(-1)?.content).toBe("<tool_call>\n<function=");

    const suggestion = suggestProfileFromProbe(report, info, TODAY);
    expect(suggestion.name).toBe("invented-graded-35b");
    expect(suggestion.profile).toEqual({
      description: "Measured by sai models probe on 2026-12-04.",
      match: ["invented-graded-35b"],
      thinking: { mechanism: "effort", levels: { none: "none", low: "low", medium: null, high: "high", xhigh: "xhigh" }, toggleOff: "none", toggleOn: null },
      toolCalls: { prefill: "qwen-xml" },
      vision: { disableThinking: true },
    });
    expect(suggestion.notes.join("\n")).toMatch(/never send both/);
    expect(suggestion.notes.join("\n")).toMatch(/medium maps to nothing/);
  });

  it("proposes the effort mechanism on a refused level alone, without a template", async () => {
    const { transport } = fakeServer(GRADED);
    const report = await probeModel({ model: "m", transport, parts: ["thinking"] });
    const suggestion = suggestProfileFromProbe(report, undefined, TODAY);
    expect(suggestion.profile.thinking?.mechanism).toBe("effort");
    expect(report.tools).toBeUndefined();
    expect(suggestion.profile.toolCalls).toBeUndefined();
  });

  it("proposes the TOGGLE when levels are accepted but nothing shows they are honoured", async () => {
    const { transport } = fakeServer(FLAT);
    const once = suggestProfileFromProbe(await probeModel({ model: "m", transport, parts: ["thinking"] }), undefined, TODAY);
    expect(once.profile.thinking).toEqual({ mechanism: "toggle", toggleKey: "enable_thinking", sendOff: true, offEffort: "none", vetoLevels: ["medium", "high", "xhigh"] });
    expect(once.notes.join("\n")).toMatch(/--repeats 5/);

    // Three runs each that overlap still do not separate the levels.
    const repeated = suggestProfileFromProbe(await probeModel({ model: "m", transport: fakeServer(FLAT).transport, parts: ["thinking"], repeats: 3 }), undefined, TODAY);
    expect(repeated.profile.thinking?.mechanism).toBe("toggle");
  });

  it("proposes the effort mechanism when only the template declares the levels", async () => {
    const info = serverInfo(gradedTemplate);
    const report = await probeModel({ model: "m", transport: fakeServer(FLAT).transport, parts: ["thinking"], serverInfo: info });
    expect(suggestProfileFromProbe(report, info, TODAY).profile.thinking?.mechanism).toBe("effort");
  });

  it("proposes the effort mechanism when repeated runs separate accepted levels", async () => {
    const SEPARATED: FakeModel = {
      reasoning: (body, run) => {
        if (effort(body) === "none" || toggledOff(body)) return 0;
        return ({ low: 100, medium: 300, high: 600, xhigh: 900 } as Record<string, number>)[effort(body) ?? "high"]! + run * 10;
      },
    };
    const report = await probeModel({ model: "m", transport: fakeServer(SEPARATED).transport, parts: ["thinking"], repeats: 3 });
    const suggestion = suggestProfileFromProbe(report, undefined, TODAY);
    expect(suggestion.profile.thinking).toEqual({ mechanism: "effort", levels: { none: "none", low: "low", medium: "medium", high: "high", xhigh: "xhigh" }, toggleOff: "none", toggleOn: null });
  });

  it("falls a missing level back to its neighbour", async () => {
    const NO_XHIGH: FakeModel = {
      refuse: (body) => (effort(body) === "xhigh" || effort(body) === "medium" ? { status: 400, message: "unsupported" } : undefined),
      reasoning: (body) => (effort(body) === "none" ? 0 : 200),
    };
    const report = await probeModel({ model: "m", transport: fakeServer(NO_XHIGH).transport, parts: ["thinking"] });
    const levels = (suggestProfileFromProbe(report, undefined, TODAY).profile.thinking as { levels?: Record<string, unknown> }).levels;
    expect(levels).toEqual({ none: "none", low: "low", medium: null, high: "high", xhigh: "high" });
  });

  it("uses the template's toggle key, and does not send the toggle off when only effort none works", async () => {
    const KEYED: FakeModel = {
      // The toggle is read but does not stop the reasoning; only effort none does.
      reasoning: (body) => (effort(body) === "none" ? 0 : 250),
    };
    const { transport, bodies } = fakeServer(KEYED);
    const info = serverInfo({ ...gradedTemplate, thinkingToggle: "thinking", reasoningEffort: undefined, toolCallSyntax: "json" });
    const report = await probeModel({ model: "m", transport, serverInfo: info, parts: ["thinking", "tools"] });
    expect(report.toggleKey).toBe("thinking");
    expect(bodies.some((body) => kwargs(body)["thinking"] === false)).toBe(true);
    expect(bodies.some((body) => "enable_thinking" in kwargs(body))).toBe(false);
    expect(report.tools && Object.keys(report.tools)).toEqual(["auto", "required"]);

    const suggestion = suggestProfileFromProbe(report, info, TODAY);
    expect(suggestion.profile.thinking).toEqual({ mechanism: "toggle", toggleKey: "thinking", sendOff: false, offEffort: "none", vetoLevels: ["medium", "high", "xhigh"] });
    expect(suggestion.notes.join("\n")).toMatch(/thinking:false did not stop the reasoning/);
  });

  it("leaves thinking alone when nothing turns it off", async () => {
    const STUBBORN: FakeModel = { reasoning: () => 120 };
    const report = await probeModel({ model: "m", transport: fakeServer(STUBBORN).transport, parts: ["thinking", "vision"] });
    const suggestion = suggestProfileFromProbe(report, undefined, TODAY);
    expect(suggestion.profile.thinking).toEqual({ mechanism: "none" });
    expect(suggestion.notes.join("\n")).toMatch(/No measured control turns thinking off/);
    // It saw the picture and thinks by default.
    expect(suggestion.profile.vision).toEqual({ disableThinking: true });
  });

  it("proposes no vision flag for a model that did not see the picture or does not think", async () => {
    const BLIND: FakeModel = { reasoning: (body) => (toggledOff(body) ? 0 : 50), sees: false };
    const blind = suggestProfileFromProbe(await probeModel({ model: "m", transport: fakeServer(BLIND).transport, parts: ["thinking", "vision"] }), undefined, TODAY);
    expect(blind.profile.vision).toBeUndefined();

    const PLAIN: FakeModel = { reasoning: () => 0 };
    const plain = suggestProfileFromProbe(await probeModel({ model: "m", transport: fakeServer(PLAIN).transport, parts: ["thinking", "vision"] }), undefined, TODAY);
    expect(plain.profile.vision).toBeUndefined();
    // Silent under every control is no evidence of a switch: no controls proposed.
    expect(plain.profile.thinking).toEqual({ mechanism: "none" });
    expect(plain.notes.join("\n")).toMatch(/reasoned under no control/);
    expect(plain.notes.join("\n")).not.toMatch(/--repeats 5/);
  });

  it("proposes the toggle for a model that thinks only when asked", async () => {
    const ON_REQUEST: FakeModel = { reasoning: (body) => (kwargs(body)["enable_thinking"] === true ? 90 : 0) };
    const report = await probeModel({ model: "m", transport: fakeServer(ON_REQUEST).transport, parts: ["thinking"] });
    expect(suggestProfileFromProbe(report, undefined, TODAY).profile.thinking?.mechanism).toBe("toggle");
  });

  it("proposes no prefill when the opener call comes back without a parsed call", async () => {
    const NO_TOOLS: FakeModel = { reasoning: () => 0, callsTools: false };
    const report = await probeModel({ model: "m", transport: fakeServer(NO_TOOLS).transport, parts: ["tools"], serverInfo: serverInfo(gradedTemplate) });
    expect(report.tools?.["required_qwen_xml_opener"]?.toolCalls).toEqual([]);
    expect(suggestProfileFromProbe(report, serverInfo(gradedTemplate), TODAY).profile.toolCalls).toBeUndefined();
  });

  it("proposes no prefill when plain calls parse but the opener's does not", async () => {
    const transport: ProbeTransport = async (body) => {
      const opener = (body["messages"] as Array<{ role: string }>).at(-1)?.role === "assistant";
      return { status: 200, ms: 1, json: { choices: [{ message: { content: "", tool_calls: opener ? [] : [{ function: { name: "get_weather" } }] } }] } };
    };
    const info = serverInfo(gradedTemplate);
    const report = await probeModel({ model: "m", transport, parts: ["tools"], serverInfo: info });
    expect(report.tools?.["required"]?.toolCalls).toEqual(["get_weather"]);
    expect(suggestProfileFromProbe(report, info, TODAY).profile.toolCalls).toBeUndefined();
  });

  it("moves instructions into the first user message when the template refuses a system role", () => {
    const suggestion = suggestProfileFromProbe({ model: "m", toggleKey: "enable_thinking" }, serverInfo({ ...gradedTemplate, systemRole: "unsupported" }), TODAY);
    expect(suggestion.profile.messages).toEqual({ systemMessages: "in-first-user" });
    expect(suggestion.profile.thinking).toBeUndefined();
  });

  it("never names a suggestion after a built-in profile", () => {
    const name = (model: string) => suggestProfileFromProbe({ model, toggleKey: "enable_thinking" }, undefined, TODAY).name;
    expect(name("qwen")).toBe("qwen-probed");
    expect(name("gpt-oss")).toBe("gpt-oss-probed");
    expect(name("Qwen4-35B-A3B")).toBe("qwen4-35b-a3b");
    expect(name("corsair/qwen4 35b")).toBe("corsair-qwen4-35b");
    expect(name("///")).toBe("model");
  });

  it("counts inline reasoning tags as reasoning and keeps an error to one line", async () => {
    const transport: ProbeTransport = async (body) => {
      if (effort(body) === "medium") return { status: 400, ms: 1, json: { error: "  bad\n\n  level  " } };
      if (effort(body) === "high") return { status: 400, ms: 1, json: { error: { message: "\n" } } };
      return { status: 200, ms: 1, json: { choices: [{ message: { content: "<thought>abcd</thought>9" } }] } };
    };
    const report = await probeModel({ model: "m", transport, parts: ["thinking"] });
    expect(report.thinking?.no_control?.[0]?.reasoningChars).toBe(4);
    expect(report.thinking?.effort_medium?.[0]?.error).toBe("bad level");
    expect(report.thinking?.effort_high?.[0]?.error).toBe("HTTP 400");
    expect(report.thinking?.effort_low?.[0]?.error).toBeUndefined();
  });
});

describe("levelsSeparate", () => {
  const runs = (...chars: number[]): ProbeCallResult[] => chars.map((reasoningChars) => ({ status: 200, ms: 1, reasoningChars, contentChars: 1, content: "", toolCalls: [] }));

  it("needs at least two levels with three good runs each", () => {
    expect(levelsSeparate([runs(100, 100), runs(900, 900)])).toBe(false);
    expect(levelsSeparate([runs(100, 100, 100)])).toBe(false);
    const refused = runs(900, 900, 900).map((run, index) => (index === 0 ? { ...run, status: 400 } : run));
    expect(levelsSeparate([runs(100, 100, 100), refused])).toBe(false);
  });

  it("separates only when the means differ by more than the widest range within a level", () => {
    expect(levelsSeparate([runs(100, 110, 120), runs(300, 310, 320)])).toBe(true);
    expect(levelsSeparate([runs(100, 300, 500), runs(350, 360, 370)])).toBe(false);
    // Spread of means (10 -> 40) equal to the widest range (0..30): not separated.
    expect(levelsSeparate([runs(0, 0, 30), runs(40, 40, 40)])).toBe(false);
    expect(levelsSeparate([runs(0, 0, 30), runs(41, 41, 41)])).toBe(true);
  });
});

describe("diffSuggestion", () => {
  it("lists what replacing the thinking block would change, and nothing else", () => {
    const current = resolveModelProfile("invented-qwen-9b");
    const changes = diffSuggestion(current, {
      thinking: { mechanism: "effort", levels: { none: "none", low: "low", medium: null, high: "high", xhigh: "xhigh" }, toggleOff: "none", toggleOn: null },
      toolCalls: { prefill: "qwen-xml" },
    });
    const byPath = Object.fromEntries(changes.map((change) => [change.path, [change.current, change.suggested]]));
    expect(byPath["thinking.mechanism"]).toEqual(["toggle", "effort"]);
    expect(byPath["thinking.vetoLevels"]).toEqual([["medium", "high", "xhigh"], undefined]);
    expect(byPath["thinking.toggleKey"]).toEqual(["enable_thinking", undefined]);
    expect(byPath["thinking.levels.high"]).toEqual([undefined, "high"]);
    expect(byPath["toolCalls.prefill"]).toEqual([undefined, "qwen-xml"]);
    // null means "send nothing": no entry, so nothing to change from an absent one.
    expect(byPath["thinking.levels.medium"]).toBeUndefined();
    expect(Object.keys(byPath).some((path) => path.startsWith("sampling."))).toBe(false);
    expect(changes.map((change) => change.path)).toEqual([...changes.map((change) => change.path)].sort());
  });

  it("changes only the named field when the thinking block names no mechanism", () => {
    const current = resolveModelProfile("invented-qwen-9b");
    expect(diffSuggestion(current, { thinking: { sendOff: false } })).toEqual([{ path: "thinking.sendOff", current: true, suggested: false }]);
    expect(diffSuggestion(current, { thinking: { offEffort: null } })).toEqual([{ path: "thinking.offEffort", current: "none", suggested: undefined }]);
  });

  it("is empty when the suggestion matches the profile in force", () => {
    const current = resolveModelProfile("invented-qwen-9b");
    expect(diffSuggestion(current, { vision: { disableThinking: true }, messages: { systemMessages: "head" } })).toEqual([]);
    expect(diffSuggestion(current, { thinking: { mechanism: "toggle", toggleKey: "enable_thinking", sendOff: true, offEffort: "none", vetoLevels: ["medium", "high", "xhigh"] } })).toEqual([]);
  });
});

describe("solidPng", () => {
  it("is a valid PNG of the asked size and colour", () => {
    const png = solidPng(3, 2, [220, 20, 20]);
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(png.subarray(12, 16).toString("ascii")).toBe("IHDR");
    expect(png.readUInt32BE(16)).toBe(3);
    expect(png.readUInt32BE(20)).toBe(2);
    expect([png[24], png[25]]).toEqual([8, 2]);
    // The IEND chunk's CRC is a constant of the format: it checks the CRC routine itself.
    expect(png.subarray(-12).toString("hex")).toBe("0000000049454e44ae426082");

    const idatLength = png.readUInt32BE(33);
    expect(png.subarray(37, 41).toString("ascii")).toBe("IDAT");
    const raw = inflateSync(png.subarray(41, 41 + idatLength));
    const row = [0, 220, 20, 20, 220, 20, 20, 220, 20, 20];
    expect([...raw]).toEqual([...row, ...row]);
  });
});

describe("httpProbeTransport", () => {
  const target = (baseUrl: string): ModelEndpointTarget => ({ purpose: "chat", baseUrl, providerId: "lmstudio", model: "lmstudio/m" });
  afterEach(() => _resetModelEndpointPoliciesForTests());

  it("posts to chat/completions with the key, and keeps the address out of a failure", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const ok = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), init });
      return new Response("not json at all", { status: 502 });
    }) as typeof fetch;
    const reply = await httpProbeTransport(target("http://model-host.invalid:9000/v1/"), "sk-invented", 1000, ok)({ model: "m" });
    expect(seen[0]!.url).toBe("http://model-host.invalid:9000/v1/chat/completions");
    expect((seen[0]!.init?.headers as Record<string, string>)["authorization"]).toBe("Bearer sk-invented");
    expect(reply.status).toBe(502);
    expect(reply.json).toEqual({ error: { message: "not json at all" } });

    const failing = (async () => { throw new Error("fetch failed for http://model-host.invalid:9000/v1/chat/completions"); }) as typeof fetch;
    const failed = await httpProbeTransport(target("http://model-host.invalid:9000/v1"), undefined, 1000, failing)({ model: "m" });
    expect(failed.status).toBe(0);
    expect(JSON.stringify(failed.json)).not.toContain("model-host.invalid");
  });

  it("judges every request as a chat call (not an inquiry) and sends nothing when a policy refuses", async () => {
    const seen: ModelEndpointTarget[] = [];
    let allow = true;
    registerModelEndpointPolicy("house-rule", {
      check: (judged) => {
        seen.push(judged);
        return allow ? { allowed: true } : { allowed: false, reason: "only the house server" };
      },
    });
    let sent = 0;
    const counting = (async () => { sent += 1; return new Response("{}", { status: 200 }); }) as typeof fetch;
    const transport = httpProbeTransport(target("http://model-host.invalid:9000/v1"), "sk-invented", 1000, counting);
    expect((await transport({ model: "m" })).status).toBe(200);
    expect(seen).toEqual([{ purpose: "chat", baseUrl: "http://model-host.invalid:9000/v1", providerId: "lmstudio", model: "lmstudio/m" }]);

    allow = false;
    const refused = await transport({ model: "m" }).then(() => undefined, (err: unknown) => err);
    expect(sent).toBe(1);
    expect((refused as { code?: string }).code).toBe("model_endpoint_refused");
    expect(probeStopMessage(refused)).toBe('refused by the "house-rule" model-endpoint policy: only the house server');
  });

  it("follows no redirect: a 3xx ends the probe, its message without the host", async () => {
    const inits: RequestInit[] = [];
    const redirecting = (async (_url: string | URL | Request, init?: RequestInit) => {
      inits.push(init ?? {});
      return new Response(null, { status: 308, headers: { location: "http://elsewhere.invalid/v1/chat/completions" } });
    }) as typeof fetch;
    const stopped = await httpProbeTransport(target("http://model-host.invalid:9000/v1"), "sk-invented", 1000, redirecting)({ model: "m" })
      .then(() => undefined, (err: unknown) => err);
    expect(inits).toHaveLength(1);
    expect(inits[0]!.redirect).toBe("manual");
    expect((stopped as { code?: string }).code).toBe("model_endpoint_redirect");
    expect(probeStopMessage(stopped)).toContain("redirect (HTTP 308)");
    expect(probeStopMessage(stopped)).not.toContain("model-host.invalid");
  });

  it("a refusal fails the whole probe instead of reading as failed conditions", async () => {
    registerModelEndpointPolicy("house-rule", { check: () => ({ allowed: false, reason: "only the house server" }) });
    const never = (async () => { throw new Error("must not be sent"); }) as typeof fetch;
    const probe = probeModel({ model: "m", transport: httpProbeTransport(target("http://model-host.invalid:9000/v1"), undefined, 1000, never), parts: ["json"] });
    await expect(probe).rejects.toMatchObject({ code: "model_endpoint_refused" });
  });
});
