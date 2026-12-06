/**
 * Measure how a model actually behaves on its server, and propose the profile that fits.
 *
 * A chat template DECLARES conventions (model-server-info.ts reads them); only a request shows
 * what the server does with them. Every per-model fact this repo has learnt the hard way came
 * from such a request: Qwen 3.8 ignoring `enable_thinking`, DeepSeek corrupting its answer on
 * `thinking: false`, Qwen4 answering `reasoning_effort: "medium"` with HTTP 400 and the toggle
 * plus a graded level with HTTP 500. The probe sends those requests for one model and reads the
 * answers: which off-switch gives zero reasoning, which levels the server accepts, whether tool
 * calls come back parsed (and with the qwen-xml opener), whether json_schema holds, whether it
 * sees a picture.
 *
 * It PROPOSES, it never applies. A proposal is a profile plus notes, and a diff against the
 * profile in force; adopting it is the operator's step (config, or the model page). One run per
 * condition shows acceptance and on/off, not the size of a graded effect: that needs repeats
 * (`repeats`), and a change to the swarm's thinking needs an eval besides.
 */
import { deflateSync } from "node:zlib";
import type { ModelProfile } from "../config/schemas/models.js";
import { judgedModelFetch, type ModelEndpointRedirectError, type ModelEndpointRefusedError, type ModelEndpointTarget } from "./endpoint-policy.js";
import { BUILTIN_MODEL_PROFILES, type ResolvedModelProfile } from "./model-profiles.js";
import type { ModelServerInfo } from "./model-server-info.js";

export type ProbePart = "thinking" | "tools" | "json" | "vision";
export const ALL_PROBE_PARTS: readonly ProbePart[] = ["thinking", "tools", "json", "vision"];

export interface ProbeCallResult {
  status: number;
  ms: number;
  finish?: string;
  reasoningChars: number;
  contentChars: number;
  content: string;
  toolCalls: string[];
  error?: string;
}

export type ThinkingCondition =
  | "no_control" | "toggle_off" | "toggle_on"
  | "effort_none" | "effort_low" | "effort_medium" | "effort_high" | "effort_xhigh"
  | "toggle_off_with_effort_low";

export interface ModelProbeReport {
  model: string;
  /** The toggle key the probe used (the template's, else enable_thinking). */
  toggleKey: string;
  thinking?: Partial<Record<ThinkingCondition, ProbeCallResult[]>>;
  tools?: Record<string, ProbeCallResult>;
  json?: ProbeCallResult & { validJson: boolean };
  vision?: ProbeCallResult & { sawTheColour: boolean };
}

/** Sends one chat completion body (model included) and returns the raw HTTP status + JSON. */
export type ProbeTransport = (body: Record<string, unknown>) => Promise<{ status: number; json: unknown; ms: number }>;

export interface ProbeModelInput {
  model: string;
  transport: ProbeTransport;
  parts?: readonly ProbePart[];
  /** Runs per thinking condition (default 1). */
  repeats?: number;
  /** What the server info knows (the toggle key, the tool-call syntax); optional. */
  serverInfo?: ModelServerInfo;
  onProgress?: (line: string) => void;
}

/** Small enough to finish inside the cap, hard enough that a thinking model deliberates a little. */
const THINKING_PROMPT = [{ role: "user", content: "Pens cost 2 euros for a pack of 3 or 1 euro each. What is the cheapest price for exactly 14 pens? Answer with the amount only." }];

/**
 * Make an HTTP transport for a chat completions endpoint. Errors never carry the URL.
 *
 * Every request is judged by the model-endpoint policies first and follows no redirect
 * (judgedModelFetch): a probe is a model call like any other. A refusal or a redirect ends the
 * probe (it throws) instead of reading as one failed condition, so no suggestion is built from
 * requests that never reached the model.
 */
export function httpProbeTransport(target: ModelEndpointTarget, apiKey: string | undefined, timeoutMs = 300_000, fetchImpl: typeof fetch = fetch): ProbeTransport {
  const url = `${target.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  return async (body) => {
    const started = Date.now();
    try {
      const response = await judgedModelFetch(target, url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      }, fetchImpl);
      const text = await response.text();
      let json: unknown;
      try { json = JSON.parse(text); } catch { json = { error: { message: text.slice(0, 300) } }; }
      return { status: response.status, json, ms: Date.now() - started };
    } catch (err) {
      if (endsTheProbe(err)) throw err;
      const message = (err instanceof Error ? err.message : String(err)).replace(/https?:\/\/\S+/g, "<url>");
      return { status: 0, json: { error: { message } }, ms: Date.now() - started };
    }
  };
}

/** A policy refusal or a redirect: by code, so an error from a second copy of the policy module counts too. */
function endsTheProbe(err: unknown): err is ModelEndpointRefusedError | ModelEndpointRedirectError {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "model_endpoint_refused" || code === "model_endpoint_redirect";
}

/** What stopped a probe, said without the server's address (the policy errors name its host). */
export function probeStopMessage(err: unknown): string {
  if (endsTheProbe(err)) {
    if (err.code === "model_endpoint_refused") {
      const refused = err as ModelEndpointRefusedError;
      return `refused by the "${refused.source}" model-endpoint policy: ${refused.reason}`;
    }
    return `the model server answered with a redirect (HTTP ${(err as ModelEndpointRedirectError).status}), which is not followed: the configured address must name the server itself`;
  }
  return err instanceof Error ? err.message : String(err);
}

function readResult(status: number, json: unknown, ms: number): ProbeCallResult {
  const body = json as {
    choices?: Array<{ finish_reason?: string; message?: { content?: string | null; reasoning_content?: string | null; tool_calls?: Array<{ function?: { name?: string } }> } }>;
    error?: { message?: string } | string;
  } | undefined;
  const choice = body?.choices?.[0];
  const message = choice?.message ?? {};
  const content = typeof message.content === "string" ? message.content : "";
  const inline = /<(think|thought)>([\s\S]*?)(?:<\/\1>|$)/.exec(content);
  const reasoningChars = (message.reasoning_content ?? "").length + (inline?.[2]?.length ?? 0);
  const errorText = typeof body?.error === "string" ? body.error : body?.error?.message;
  return {
    status,
    ms,
    ...(choice?.finish_reason ? { finish: choice.finish_reason } : {}),
    reasoningChars,
    contentChars: content.length,
    content: content.slice(0, 200),
    toolCalls: (message.tool_calls ?? []).map((call) => call.function?.name ?? "?"),
    ...(status >= 400 || status === 0 ? { error: String(errorText ?? `HTTP ${status}`).replace(/\s+/g, " ").trim().slice(0, 300) || `HTTP ${status}` } : {}),
  };
}

export async function probeModel(input: ProbeModelInput): Promise<ModelProbeReport> {
  const parts = new Set(input.parts ?? ALL_PROBE_PARTS);
  const repeats = Math.max(1, Math.min(10, input.repeats ?? 1));
  const say = input.onProgress ?? (() => undefined);
  const facts = input.serverInfo?.instances.find((instance) => instance.template)?.template;
  const toggleKey = facts?.thinkingToggle ?? "enable_thinking";
  const report: ModelProbeReport = { model: input.model, toggleKey };
  const call = async (body: Record<string, unknown>) => {
    const { status, json, ms } = await input.transport({ model: input.model, ...body });
    return readResult(status, json, ms);
  };

  if (parts.has("thinking")) {
    const conditions: Record<ThinkingCondition, Record<string, unknown>> = {
      no_control: {},
      toggle_off: { chat_template_kwargs: { [toggleKey]: false } },
      toggle_on: { chat_template_kwargs: { [toggleKey]: true } },
      effort_none: { reasoning_effort: "none" },
      effort_low: { reasoning_effort: "low" },
      effort_medium: { reasoning_effort: "medium" },
      effort_high: { reasoning_effort: "high" },
      effort_xhigh: { reasoning_effort: "xhigh" },
      toggle_off_with_effort_low: { chat_template_kwargs: { [toggleKey]: false }, reasoning_effort: "low" },
    };
    report.thinking = {};
    for (const [name, extra] of Object.entries(conditions) as Array<[ThinkingCondition, Record<string, unknown>]>) {
      const runs: ProbeCallResult[] = [];
      for (let run = 0; run < repeats; run += 1) {
        const result = await call({ messages: THINKING_PROMPT, temperature: 0, max_tokens: 2048, ...extra });
        runs.push(result);
        say(`thinking ${name} #${run + 1}: HTTP ${result.status}, ${result.reasoningChars} reasoning chars, ${result.ms} ms${result.error ? ` — ${result.error.slice(0, 120)}` : ""}`);
        if (result.status >= 400 || result.status === 0) break;
      }
      report.thinking[name] = runs;
    }
  }

  const off = thinkingOffBody(report, toggleKey);

  if (parts.has("tools")) {
    const tools = [
      { type: "function", function: { name: "get_weather", description: "Current weather for a city", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } } },
      { type: "function", function: { name: "delegate_to_agent", description: "Hand a task to a specialist agent", parameters: { type: "object", properties: { task: { type: "string" }, agentName: { type: "string" } }, required: ["task"] } } },
    ];
    const messages = [
      { role: "system", content: "You are an assistant with tools. Use a tool when one fits." },
      { role: "user", content: "What is the weather in Leipzig right now?" },
    ];
    const cases: Record<string, Record<string, unknown>> = {
      auto: { messages, tools, tool_choice: "auto" },
      required: { messages, tools, tool_choice: "required" },
    };
    if (facts?.toolCallSyntax === "qwen-xml") {
      cases["required_qwen_xml_opener"] = { messages: [...messages, { role: "assistant", content: "<tool_call>\n<function=" }], tools, tool_choice: "required" };
    }
    report.tools = {};
    for (const [name, body] of Object.entries(cases)) {
      const result = await call({ ...off, ...body, temperature: 0, max_tokens: 1024 });
      report.tools[name] = result;
      say(`tools ${name}: HTTP ${result.status}, calls [${result.toolCalls.join(", ")}]${result.error ? ` — ${result.error.slice(0, 120)}` : ""}`);
    }
  }

  if (parts.has("json")) {
    const schema = { type: "object", properties: { city: { type: "string" }, population: { type: "integer" } }, required: ["city", "population"], additionalProperties: false };
    const result = await call({
      ...off,
      messages: [{ role: "user", content: "Give the largest city of Saxony and its approximate population as JSON." }],
      response_format: { type: "json_schema", json_schema: { name: "city", schema, strict: true } },
      temperature: 0,
      max_tokens: 512,
    });
    let validJson = false;
    try {
      const parsed = JSON.parse(result.content) as Record<string, unknown>;
      validJson = typeof parsed["city"] === "string" && typeof parsed["population"] === "number";
    } catch { /* not JSON */ }
    report.json = { ...result, validJson };
    say(`json_schema: HTTP ${result.status}, ${validJson ? "valid" : "not valid"} JSON${result.error ? ` — ${result.error.slice(0, 120)}` : ""}`);
  }

  if (parts.has("vision")) {
    const dataUrl = `data:image/png;base64,${solidPng(48, 48, [220, 20, 20]).toString("base64")}`;
    const result = await call({
      ...off,
      messages: [{ role: "user", content: [
        { type: "text", text: "What single colour fills this image? Answer with one English word." },
        { type: "image_url", image_url: { url: dataUrl } },
      ] }],
      temperature: 0,
      max_tokens: 256,
    });
    const sawTheColour = /\bred\b/i.test(result.content);
    report.vision = { ...result, sawTheColour };
    say(`vision: HTTP ${result.status}, ${sawTheColour ? "saw the red square" : "did not name the colour"}${result.error ? ` — ${result.error.slice(0, 120)}` : ""}`);
  }

  return report;
}

const ok = (runs: ProbeCallResult[] | undefined): boolean => Boolean(runs && runs.length > 0 && runs.every((run) => run.status === 200));
const meanReasoning = (runs: ProbeCallResult[] | undefined): number =>
  runs && runs.length > 0 ? Math.round(runs.reduce((sum, run) => sum + run.reasoningChars, 0) / runs.length) : 0;
const silent = (runs: ProbeCallResult[] | undefined): boolean => ok(runs) && runs!.every((run) => run.reasoningChars === 0);

/**
 * Whether repeated runs tell the levels apart: at least three runs each, and the spread between
 * the level means wider than the widest range within one level. One run per level never does.
 */
export function levelsSeparate(levels: ProbeCallResult[][]): boolean {
  const usable = levels.filter((runs) => runs.length >= 3 && runs.every((run) => run.status === 200));
  if (usable.length < 2) return false;
  const means = usable.map((runs) => runs.reduce((sum, run) => sum + run.reasoningChars, 0) / runs.length);
  const widestRange = Math.max(...usable.map((runs) => {
    const chars = runs.map((run) => run.reasoningChars);
    return Math.max(...chars) - Math.min(...chars);
  }));
  return Math.max(...means) - Math.min(...means) > widestRange;
}

/** The request fields that measured as thinking off, for the probe's own non-thinking calls. */
function thinkingOffBody(report: ModelProbeReport, toggleKey: string): Record<string, unknown> {
  const thinking = report.thinking;
  if (!thinking) return { chat_template_kwargs: { [toggleKey]: false } };
  if (silent(thinking.effort_none)) return { reasoning_effort: "none" };
  if (silent(thinking.toggle_off)) return { chat_template_kwargs: { [toggleKey]: false } };
  return {};
}

export interface ProfileSuggestion {
  name: string;
  profile: ModelProfile;
  /** What the measurements showed, and what the suggestion deliberately leaves out. */
  notes: string[];
}

/**
 * The profile the measurements support. Conservative by construction: a graded level goes in only
 * when the server accepted it, the tool-call opener only when a prefilled call came back parsed,
 * and nothing the probe did not measure is proposed at all.
 */
export function suggestProfileFromProbe(report: ModelProbeReport, serverInfo?: ModelServerInfo, today = new Date()): ProfileSuggestion {
  const notes: string[] = [];
  const profile: ModelProfile = {
    description: `Measured by sai models probe on ${today.toISOString().slice(0, 10)}.`,
    match: [report.model],
  };
  const facts = serverInfo?.instances.find((instance) => instance.template)?.template;
  const thinking = report.thinking;

  if (thinking) {
    const defaultReasoning = meanReasoning(thinking.no_control);
    notes.push(`No control: ${defaultReasoning} reasoning chars (${defaultReasoning > 0 ? "thinks by default" : "does not think by default"}).`);
    const accepted = (["low", "medium", "high", "xhigh"] as const).filter((level) => ok(thinking[`effort_${level}`]));
    const refused = (["low", "medium", "high", "xhigh"] as const).filter((level) => thinking[`effort_${level}`] && !ok(thinking[`effort_${level}`]));
    const noneOff = silent(thinking.effort_none);
    const toggleOff = silent(thinking.toggle_off);
    if (refused.length > 0) notes.push(`Refused reasoning_effort: ${refused.join(", ")} (${refused.map((level) => thinking[`effort_${level}`]?.[0]?.status).join(", ")}).`);
    if (accepted.length > 0) notes.push(`Accepted reasoning_effort: ${accepted.map((level) => `${level} ${meanReasoning(thinking[`effort_${level}`])} chars`).join(", ")}. One run each shows acceptance, not the size of the effect: measure with repeats before relying on the order.`);
    if (thinking.toggle_off_with_effort_low && !ok(thinking.toggle_off_with_effort_low)) {
      notes.push(`The toggle set to false together with a graded level is refused (HTTP ${thinking.toggle_off_with_effort_low[0]?.status}): never send both.`);
    }

    // A server that ACCEPTS a graded level has not shown it HONOURS one: Qwen3.6 on llama.cpp took
    // every rung with HTTP 200 and reasoned the same amount at each (5 repeats, 2026-09-09). So the
    // effort mechanism is proposed only on evidence that the levels mean something: the template
    // declares them, the server refuses one (it validates, so it knows them), or repeated runs
    // separate the levels by more than they vary within one.
    const declared = Boolean(facts?.reasoningEffort?.accepted?.length);
    const validated = refused.length > 0;
    const separated = levelsSeparate(accepted.map((level) => thinking[`effort_${level}`] ?? []));
    const gradedMeansSomething = declared || validated || separated;

    // A model that reasons under no control at all needs none: an "off" that measures silent is
    // only silence, not a working switch.
    const thinksAtAll = [thinking.no_control, thinking.toggle_on, ...accepted.map((level) => thinking[`effort_${level}`])]
      .some((runs) => meanReasoning(runs) > 0);
    if (thinksAtAll && accepted.length > 0 && noneOff && !gradedMeansSomething) {
      notes.push("Graded levels were accepted, but nothing shows they are honoured (no declaration in the template, no level refused, no separation over repeats): proposing the toggle. Probe with --repeats 5 to test the levels.");
    }

    if (!thinksAtAll) {
      notes.push("It reasoned under no control: no thinking controls are proposed.");
      profile.thinking = { mechanism: "none" };
    } else if (accepted.length > 0 && noneOff && gradedMeansSomething) {
      const pick = (want: "low" | "medium" | "high" | "xhigh", fallbacks: Array<"low" | "medium" | "high" | "xhigh">): string | null => {
        if (accepted.includes(want)) return want;
        for (const fallback of fallbacks) if (accepted.includes(fallback)) return fallback;
        return null;
      };
      const levels = {
        none: "none",
        low: pick("low", []),
        medium: accepted.includes("medium") ? "medium" : null,
        high: pick("high", ["xhigh"]),
        xhigh: pick("xhigh", ["high"]),
      };
      profile.thinking = { mechanism: "effort", levels, toggleOff: "none", toggleOn: null };
      if (levels.medium === null) notes.push("medium maps to nothing: the server refuses it, so a medium pin keeps the model's default.");
    } else if (toggleOff || noneOff) {
      profile.thinking = {
        mechanism: "toggle",
        toggleKey: report.toggleKey,
        sendOff: toggleOff,
        offEffort: noneOff ? "none" : null,
        vetoLevels: ["medium", "high", "xhigh"],
      };
      if (!toggleOff) notes.push(`${report.toggleKey}:false did not stop the reasoning; only reasoning_effort "none" did.`);
    } else if (defaultReasoning > 0) {
      notes.push("No measured control turns thinking off; the profile leaves thinking alone.");
      profile.thinking = { mechanism: "none" };
    } else {
      profile.thinking = { mechanism: "none" };
    }
  }

  if (report.tools) {
    const parsed = (name: string) => (report.tools?.[name]?.toolCalls.length ?? 0) > 0;
    notes.push(`Tool calls: auto ${parsed("auto") ? "parsed" : "none"}, required ${parsed("required") ? "parsed" : "none"}${report.tools["required_qwen_xml_opener"] ? `, qwen-xml opener ${parsed("required_qwen_xml_opener") ? "parsed" : "none"}` : ""}.`);
    if (parsed("required_qwen_xml_opener")) profile.toolCalls = { prefill: "qwen-xml" };
  }
  if (report.json) notes.push(`json_schema: ${report.json.validJson ? "held" : `did not hold${report.json.error ? ` (${report.json.error.slice(0, 80)})` : ""}`}.`);
  if (report.vision) {
    notes.push(`Vision: ${report.vision.sawTheColour ? "saw the picture" : `no${report.vision.error ? ` (${report.vision.error.slice(0, 80)})` : ""}`}.`);
    if (report.vision.sawTheColour && thinking && meanReasoning(thinking.no_control) > 0) profile.vision = { disableThinking: true };
  }
  if (facts?.systemRole === "unsupported") {
    profile.messages = { systemMessages: "in-first-user" };
    notes.push("The chat template refuses a system message: instructions go into the first user message.");
  }
  if (facts?.reasoningEffort?.accepted) {
    notes.push(`The template lists reasoning_effort ${facts.reasoningEffort.accepted.join(" | ")}${facts.reasoningEffort.default ? `, default ${facts.reasoningEffort.default}` : ""}.`);
  }
  notes.push("Sampling is not measured: take it from the model card.");

  // Never a built-in's name: a configured profile of that name EDITS the built-in, and with this
  // match it would take the built-in away from every other id it covers.
  const base = report.model.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+|-+$/g, "").slice(0, 56) || "model";
  const name = BUILTIN_MODEL_PROFILES.some((builtin) => builtin.name === base) ? `${base}-probed` : base;
  return { name, profile, notes };
}

export interface ProfileFieldChange {
  path: string;
  current: unknown;
  suggested: unknown;
}

/** What adopting the suggestion would change, field by field, against the profile in force. */
export function diffSuggestion(current: ResolvedModelProfile, suggested: ModelProfile): ProfileFieldChange[] {
  const now: Record<string, unknown> = {};
  flatten(now, "thinking", current.thinking);
  if (current.sampling) flatten(now, "sampling", current.sampling);
  now["messages.systemMessages"] = current.systemMessages;
  if (current.toolCallPrefill) now["toolCalls.prefill"] = current.toolCallPrefill;
  now["vision.disableThinking"] = current.visionDisableThinking;

  const next: Record<string, unknown> = { ...now };
  const proposed: Record<string, unknown> = {};
  for (const key of ["thinking", "sampling", "messages", "toolCalls", "vision"] as const) {
    const value = (suggested as Record<string, unknown>)[key];
    if (value === undefined) continue;
    if (key === "thinking" && value && typeof (value as Record<string, unknown>)["mechanism"] === "string") {
      for (const path of Object.keys(next)) if (path.startsWith("thinking.")) delete next[path];
    }
    flatten(proposed, key, value);
  }
  for (const [path, value] of Object.entries(proposed)) {
    if (value === null) delete next[path];
    else next[path] = value;
  }
  const paths = [...new Set([...Object.keys(now), ...Object.keys(next)])].sort();
  return paths
    .filter((path) => JSON.stringify(now[path]) !== JSON.stringify(next[path]))
    .map((path) => ({ path, current: now[path], suggested: next[path] }));
}

function flatten(out: Record<string, unknown>, path: string, value: unknown): void {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value)) flatten(out, `${path}.${key}`, child);
    return;
  }
  if (value !== undefined) out[path] = value;
}

/** A solid-colour PNG, built here so the probe needs no picture on disk. */
export function solidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x += 1) row.set(rgb, 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const typed = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typed));
    return Buffer.concat([length, typed, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // truecolour
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}
