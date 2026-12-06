import { afterEach, describe, expect, it } from "vitest";
import { _resetModelEndpointPoliciesForTests, registerModelEndpointPolicy, type ModelEndpointTarget } from "../providers/endpoint-policy.js";
import { instanceFromProps, parseChatTemplate, readModelServerInfo } from "../providers/model-server-info.js";

// Every template fragment and id below is invented for the test: the shapes match what llama.cpp
// and llama-swap serve, the content is not copied from any model's real template.

/** A graded-effort template in the Qwen4 style: a toggle, a listed level set, a default, a conflict raise. */
const GRADED_TEMPLATE = [
  "{%- if enable_thinking is defined and reasoning_effort is defined and not enable_thinking and reasoning_effort != 'off' -%}",
  "{{- raise_exception('Conflicting thinking settings: enable_thinking and reasoning_effort') -}}",
  "{%- endif -%}",
  "{%- if reasoning_effort is defined and reasoning_effort not in ['xhigh', 'high', 'low', 'off'] -%}",
  "{{- raise_exception('unsupported reasoning_effort') -}}",
  "{%- endif -%}",
  "{%- set level = reasoning_effort if reasoning_effort is not none else 'high' -%}",
  "{%- for message in messages -%}{%- if message.role == 'system' -%}{{ message.content }}{%- endif -%}{%- endfor -%}",
  "<tool_call>\n<function={{ call.name }}>\n<parameter={{ key }}>\n{{ value }}\n</parameter>\n</function>\n</tool_call>",
  "{%- if add_generation_prompt -%}<think>\n{%- endif -%}",
].join("\n");

/** Gemma style: no system role, its own turn markers, reasoning in <thought>. */
const NO_SYSTEM_TEMPLATE = [
  "{%- if messages[0]['role'] == 'system' -%}{{ raise_exception('System role not supported') }}{%- endif -%}",
  "<start_of_turn>{{ message['role'] }}\n{{ message['content'] }}<end_of_turn>",
  "<thought>{{ message.reasoning }}</thought>",
].join("\n");

/** DeepSeek style: a bare `thinking` switch and a JSON tool-call block. */
const BARE_THINKING_TEMPLATE = [
  "{%- if message['role'] == 'system' -%}{{ message['content'] }}{%- endif -%}",
  "{%- if thinking is defined and thinking -%}<think>{%- else -%}</think>{%- endif -%}",
  "<tool_call>\n{\"name\": \"{{ call.name }}\", \"arguments\": {{ call.arguments | tojson }}}\n</tool_call>",
].join("\n");

interface FakeRoute { status?: number; body: unknown }

/** A fetch that answers from a URL table and records every URL and header it was asked for. */
function fakeFetch(routes: Record<string, FakeRoute | (() => never)>) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    const route = routes[url];
    if (typeof route === "function") return route();
    if (!route) return new Response("not found", { status: 404 });
    return new Response(typeof route.body === "string" ? route.body : JSON.stringify(route.body), { status: route.status ?? 200 });
  }) as typeof fetch;
  return { impl, calls };
}

const BASE = "http://model-host.invalid:9000/v1";
const ROOT = "http://model-host.invalid:9000";
const CHAT = { purpose: "chat", providerId: "lmstudio", model: "lmstudio/chat" } as const;

afterEach(() => _resetModelEndpointPoliciesForTests());

function props(template: string, file = "/models/Invented-9B-Q4_K_M.gguf"): Record<string, unknown> {
  return {
    default_generation_settings: { n_ctx: 32768 },
    total_slots: 2,
    model_path: file,
    modalities: { vision: true },
    chat_template: template,
    build_info: "b9999-invented",
  };
}

const swapModels = {
  data: [
    { id: "chat", owned_by: "llama-swap", status: { value: "loaded" }, meta: { llamaswap: { type: "selector", targets: ["chat-a", "chat-b"], aliases: ["chat-alias"] } } },
    { id: "chat-a", owned_by: "llama-swap", status: { value: "loaded" }, meta: { llamaswap: { type: "model" } } },
    { id: "chat-b", owned_by: "llama-swap", status: { value: "unloaded" }, meta: { llamaswap: { type: "peer", peerID: "other-node" } } },
    { id: "sleeper", owned_by: "llama-swap", status: { value: "unloaded" }, meta: { llamaswap: { type: "model" } } },
    { id: "awake", owned_by: "llama-swap", status: { value: "loaded" }, meta: { llamaswap: { type: "model" } } },
  ],
};

describe("readModelServerInfo", () => {
  it("reads a llama-swap selector through its LOADED targets only — never the props of an unloaded one", async () => {
    const { impl, calls } = fakeFetch({
      [`${BASE}/models`]: { body: swapModels },
      [`${ROOT}/upstream/chat-a/props`]: { body: props(GRADED_TEMPLATE) },
      [`${ROOT}/upstream/chat-b/props`]: { body: props(GRADED_TEMPLATE) },
    });
    const info = await readModelServerInfo({ endpoint: CHAT, baseUrl: BASE, model: "chat", fetchImpl: impl });

    expect(info.kind).toBe("llama-swap");
    expect(info.listed).toBe(true);
    expect(info.entryType).toBe("selector");
    expect(info.status).toBe("loaded");
    expect(info.targets).toEqual(["chat-a", "chat-b"]);
    expect(info.instances.map((instance) => instance.id)).toEqual(["chat-a"]);
    expect(info.notLoaded).toEqual(["chat-b"]);
    // Reading an unloaded instance's props would START it (and maybe evict another model).
    expect(calls.map((call) => call.url)).not.toContain(`${ROOT}/upstream/chat-b/props`);
    expect(calls.map((call) => call.url)).toEqual([`${BASE}/models`, `${ROOT}/upstream/chat-a/props`]);

    const instance = info.instances[0]!;
    expect(instance).toMatchObject({ nCtx: 32768, totalSlots: 2, modelFile: "Invented-9B-Q4_K_M.gguf", vision: true, build: "b9999-invented" });
    expect(instance.template?.toolCallSyntax).toBe("qwen-xml");
    expect(info.fingerprint).toBe(instance.fingerprint);
    expect(info.errors).toEqual([]);
  });

  it("resolves an alias to its entry", async () => {
    const { impl } = fakeFetch({ [`${BASE}/models`]: { body: swapModels }, [`${ROOT}/upstream/chat-a/props`]: { body: props(GRADED_TEMPLATE) } });
    const info = await readModelServerInfo({ endpoint: CHAT, baseUrl: BASE, model: "CHAT-ALIAS", fetchImpl: impl });
    expect(info.listed).toBe(true);
    expect(info.targets).toEqual(["chat-a", "chat-b"]);
  });

  it("skips a plain llama-swap model that is not loaded, and reads one that is", async () => {
    const sleeping = fakeFetch({ [`${BASE}/models`]: { body: swapModels }, [`${ROOT}/upstream/sleeper/props`]: { body: props(GRADED_TEMPLATE) } });
    const asleep = await readModelServerInfo({ endpoint: CHAT, baseUrl: BASE, model: "sleeper", fetchImpl: sleeping.impl });
    expect(asleep.instances).toEqual([]);
    expect(asleep.notLoaded).toEqual(["sleeper"]);
    expect(asleep.fingerprint).toBeUndefined();
    expect(sleeping.calls).toHaveLength(1);

    const running = fakeFetch({ [`${BASE}/models`]: { body: swapModels }, [`${ROOT}/upstream/awake/props`]: { body: props(BARE_THINKING_TEMPLATE) } });
    const awake = await readModelServerInfo({ endpoint: CHAT, baseUrl: `${BASE}/`, model: "awake", fetchImpl: running.impl });
    expect(awake.targets).toBeUndefined();
    expect(awake.instances.map((instance) => instance.id)).toEqual(["awake"]);
    expect(awake.instances[0]!.template?.thinkingToggle).toBe("thinking");
  });

  it("reads a bare llama-server's /props at the server root", async () => {
    const { impl, calls } = fakeFetch({
      [`${BASE}/models`]: { body: { data: [{ id: "solo.gguf", owned_by: "llamacpp", meta: { n_ctx: 8192 } }] } },
      [`${ROOT}/props`]: { body: props(NO_SYSTEM_TEMPLATE) },
    });
    const info = await readModelServerInfo({ endpoint: CHAT, baseUrl: BASE, model: "solo.gguf", fetchImpl: impl });
    expect(info.kind).toBe("llama-server");
    expect(info.listedContextLength).toBe(8192);
    expect(calls.map((call) => call.url)).toEqual([`${BASE}/models`, `${ROOT}/props`]);
    expect(info.instances[0]!.template?.systemRole).toBe("unsupported");
  });

  it("reads only the model list of a server that is not llama.cpp", async () => {
    const { impl, calls } = fakeFetch({
      [`${BASE}/models`]: { body: { data: [{ id: "some-model", owned_by: "organization_owner", context_length: 4096 }] } },
    });
    const info = await readModelServerInfo({ endpoint: CHAT, baseUrl: BASE, model: "some-model", apiKey: "sk-invented", fetchImpl: impl });
    expect(info.kind).toBe("openai-compatible");
    expect(info.listedContextLength).toBe(4096);
    expect(info.instances).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers["authorization"]).toBe("Bearer sk-invented");
  });

  it("reports an id the list does not name, without reading anything else", async () => {
    const { impl, calls } = fakeFetch({ [`${BASE}/models`]: { body: swapModels } });
    const info = await readModelServerInfo({ endpoint: CHAT, baseUrl: BASE, model: "missing", fetchImpl: impl });
    expect(info.listed).toBe(false);
    expect(info.kind).toBe("llama-swap");
    expect(calls).toHaveLength(1);
  });

  it("keeps the server address out of an unreachable error", async () => {
    const { impl } = fakeFetch({
      [`${BASE}/models`]: () => { throw new Error(`connect ECONNREFUSED ${BASE}/models`); },
    });
    const info = await readModelServerInfo({ endpoint: CHAT, baseUrl: BASE, model: "chat", fetchImpl: impl });
    expect(info.kind).toBe("unreachable");
    expect(info.errors).toHaveLength(1);
    expect(info.errors[0]).toContain("<url>");
    expect(info.errors[0]).not.toContain("model-host.invalid");
  });

  it("reports an HTTP error on the model list and a props failure per instance", async () => {
    const denied = fakeFetch({ [`${BASE}/models`]: { status: 401, body: { error: "unauthorized" } } });
    const refused = await readModelServerInfo({ endpoint: CHAT, baseUrl: BASE, model: "chat", fetchImpl: denied.impl });
    expect(refused.kind).toBe("unreachable");
    expect(refused.errors).toEqual(["model list answered HTTP 401"]);

    const broken = fakeFetch({ [`${BASE}/models`]: { body: swapModels }, [`${ROOT}/upstream/chat-a/props`]: { status: 503, body: "busy" } });
    const partial = await readModelServerInfo({ endpoint: CHAT, baseUrl: BASE, model: "chat", fetchImpl: broken.impl });
    expect(partial.instances).toEqual([{ id: "chat-a", error: "props answered HTTP 503" }]);
    expect(partial.errors).toEqual(["chat-a: props answered HTTP 503"]);
    expect(partial.fingerprint).toBeUndefined();
  });

  it("changes the fingerprint when a different model or template is served under the same id", async () => {
    const read = async (template: string, file?: string) => {
      const { impl } = fakeFetch({ [`${BASE}/models`]: { body: swapModels }, [`${ROOT}/upstream/chat-a/props`]: { body: props(template, file) } });
      return (await readModelServerInfo({ endpoint: CHAT, baseUrl: BASE, model: "chat", fetchImpl: impl })).fingerprint;
    };
    const first = await read(GRADED_TEMPLATE);
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    expect(await read(GRADED_TEMPLATE)).toBe(first);
    expect(await read(`${GRADED_TEMPLATE}\n`)).not.toBe(first);
    expect(await read(GRADED_TEMPLATE, "/models/Other-9B-Q8_0.gguf")).not.toBe(first);
  });

  it("asks the model-endpoint policies first, as an inquiry, and contacts no refused server", async () => {
    const seen: ModelEndpointTarget[] = [];
    registerModelEndpointPolicy("house-rule", {
      check: (target) => {
        seen.push(target);
        return { allowed: false, reason: "only the house server, not http://model-host.invalid:9000" };
      },
    });
    const { impl, calls } = fakeFetch({ [`${BASE}/models`]: { body: swapModels } });
    const info = await readModelServerInfo({ endpoint: CHAT, baseUrl: BASE, model: "chat", apiKey: "sk-invented", fetchImpl: impl });
    expect(calls).toEqual([]);
    expect(info.kind).toBe("refused");
    expect(info.listed).toBe(false);
    expect(info.errors).toEqual(['refused by the "house-rule" model-endpoint policy: only the house server, not <url>']);
    expect(seen).toEqual([{ purpose: "chat", providerId: "lmstudio", model: "lmstudio/chat", baseUrl: BASE, inquiry: true }]);
  });

  it("reads a server the policies allow", async () => {
    registerModelEndpointPolicy("house-rule", { check: () => ({ allowed: true }) });
    const { impl, calls } = fakeFetch({ [`${BASE}/models`]: { body: swapModels }, [`${ROOT}/upstream/chat-a/props`]: { body: props(GRADED_TEMPLATE) } });
    const info = await readModelServerInfo({ endpoint: CHAT, baseUrl: BASE, model: "chat", fetchImpl: impl });
    expect(info.kind).toBe("llama-swap");
    expect(calls.length).toBeGreaterThan(0);
  });

  it("follows no redirect: the key goes to the judged host only", async () => {
    const inits: RequestInit[] = [];
    const redirecting = (async (_input: string | URL | Request, init?: RequestInit) => {
      inits.push(init ?? {});
      return new Response(null, { status: 307, headers: { location: "http://elsewhere.invalid/v1/models" } });
    }) as typeof fetch;
    const info = await readModelServerInfo({ endpoint: CHAT, baseUrl: BASE, model: "chat", apiKey: "sk-invented", fetchImpl: redirecting });
    expect(inits).toHaveLength(1);
    expect(inits[0]!.redirect).toBe("manual");
    expect(info.kind).toBe("unreachable");
    expect(info.errors).toHaveLength(1);
    expect(info.errors[0]).toContain("redirect (HTTP 307)");
    expect(info.errors[0]).not.toContain("elsewhere.invalid");
  });
});

describe("instanceFromProps", () => {
  it("takes the file name from either path style and falls back to the top-level n_ctx", () => {
    const instance = instanceFromProps("x", { n_ctx: 4096, model_path: "C:\\models\\Invented.gguf", total_slots: 0 });
    expect(instance).toEqual({ id: "x", nCtx: 4096, modelFile: "Invented.gguf", fingerprint: expect.stringMatching(/^[0-9a-f]{16}$/) });
  });

  it("leaves out what the props do not say, and has no fingerprint without a file or template", () => {
    expect(instanceFromProps("y", { default_generation_settings: { n_ctx: -1 }, modalities: {} })).toEqual({ id: "y" });
  });
});

describe("parseChatTemplate", () => {
  it("reads a graded-effort template: toggle, listed levels, default, conflict, qwen-xml calls", () => {
    const facts = parseChatTemplate(GRADED_TEMPLATE);
    expect(facts).toMatchObject({
      toolCallSyntax: "qwen-xml",
      thinkingToggle: "enable_thinking",
      reasoningEffort: { accepted: ["xhigh", "high", "low", "off"], default: "high", conflictsWithToggle: true },
      reasoningTag: "think",
      systemRole: "supported",
      length: GRADED_TEMPLATE.length,
    });
    expect(facts.hash).toMatch(/^[0-9a-f]{16}$/);
  });

  it("reads a template that refuses the system role", () => {
    const facts = parseChatTemplate(NO_SYSTEM_TEMPLATE);
    expect(facts.systemRole).toBe("unsupported");
    expect(facts.thinkingToggle).toBeUndefined();
    expect(facts.reasoningEffort).toBeUndefined();
    expect(facts.toolCallSyntax).toBeUndefined();
    expect(facts.reasoningTag).toBe("thought");
  });

  it("reads a bare thinking switch and JSON tool calls", () => {
    const facts = parseChatTemplate(BARE_THINKING_TEMPLATE);
    expect(facts).toMatchObject({ toolCallSyntax: "json", thinkingToggle: "thinking", reasoningTag: "think", systemRole: "supported" });
    expect(facts.reasoningEffort).toBeUndefined();
  });

  it("sees the toggle/level conflict by its message alone, or by a raise that names both", () => {
    const byMessage = parseChatTemplate("{%- if reasoning_effort -%}{{ raise_exception('Conflicting thinking settings') }}{%- endif -%}");
    expect(byMessage.reasoningEffort?.conflictsWithToggle).toBe(true);
    const byRaise = parseChatTemplate("{%- if enable_thinking == false and reasoning_effort -%}{{ raise_exception('enable_thinking=false cannot take a reasoning_effort') }}{%- endif -%}");
    expect(byRaise.reasoningEffort?.conflictsWithToggle).toBe(true);
  });

  it("reads a default given through the default filter, and no conflict where there is none", () => {
    const facts = parseChatTemplate("{%- set level = reasoning_effort | default('medium') -%}Reasoning: {{ level }}");
    expect(facts.reasoningEffort).toEqual({ default: "medium", conflictsWithToggle: false });
    expect(facts.systemRole).toBe("unknown");
  });
});
