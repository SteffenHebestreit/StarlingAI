/**
 * Upstream-HTTP + MCP-response utilities, extracted verbatim from the gateway god-file
 * (gateway/index.ts createGateway()). Pure, closure-free helpers shared by the model-endpoint
 * health probes and the multimodal (image/STT/TTS/file-conversion) proxy routes: timed fetch,
 * bearer-header assembly, upstream error/JSON extraction, Python-literal + MCP tool-result
 * parsing, and the disabled-service responses. No gateway/session/config state — every input is
 * an explicit argument, so these are independently testable and reusable.
 */
import { getMcpConnections } from "../mcp/registry.js";
import JSON5 from "json5";

export function upstreamUrl(baseUrl: string, routePath: string): string {
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return new URL(routePath.replace(/^\//, ""), normalizedBase).toString();
}

export function upstreamHeaders(apiKey?: string, init: Record<string, string> | Headers = {}): Headers {
  const headers = new Headers(init);
  if (apiKey && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${apiKey}`);
  }
  return headers;
}

/** A URL's path, for a message the user may read: the service's internal host stays out of it. */
function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

/**
 * A timed request to a configured service (speech, vision, file conversion, the endpoint probes). It follows no
 * redirect unless the caller asks: the body goes only to the host the model-endpoint policies judged
 * (providers/endpoint-policy.ts), and a 3xx comes back as a response the caller reads as a failure.
 *
 * `init.signal` ends the request too, from its start until its body has been read: a caller that nobody waits for
 * any more passes one (the speech routes pass the browser's hang-up). The timeout covers the time to the headers.
 */
export async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
    return await fetch(url, { redirect: "manual", ...init, signal });
  } catch (error) {
    if (init.signal?.aborted) throw new Error(`Request to ${pathOf(url)} was cancelled: nobody waits for the answer any more`);
    // The timer's abort read "This operation was aborted", with the internal URL in front of it.
    if (controller.signal.aborted) {
      throw new Error(`Request to ${pathOf(url)} timed out after ${Math.round(timeoutMs / 1000)} s`);
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Request to ${url} failed: ${detail}`);
  } finally {
    clearTimeout(timer);
  }
}

export async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function summarizeUpstreamText(value: string): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (!collapsed) return "empty response";
  return collapsed.length > 240 ? `${collapsed.slice(0, 237)}...` : collapsed;
}

/**
 * The message an upstream error carries, in the shapes services send: a string; OpenAI's
 * `{error: {message}}`; FastAPI's validation list `{detail: [{loc, msg}]}`. Only the bare string
 * was read, so the speech service's real reason came back as "Transcription failed".
 */
export function upstreamErrorText(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (Array.isArray(value)) {
    const parts = value.map((entry) => {
      if (typeof entry === "string") return entry;
      if (entry && typeof entry === "object") {
        const item = entry as { msg?: unknown; message?: unknown; loc?: unknown };
        const text = typeof item.msg === "string" ? item.msg : typeof item.message === "string" ? item.message : "";
        const where = Array.isArray(item.loc) ? item.loc.filter((part) => part !== "body").join(".") : "";
        return text ? (where ? `${where}: ${text}` : text) : "";
      }
      return "";
    }).filter(Boolean);
    return parts.length > 0 ? parts.join("; ") : undefined;
  }
  if (value && typeof value === "object") {
    const item = value as { message?: unknown; detail?: unknown };
    return upstreamErrorText(item.message ?? item.detail);
  }
  return undefined;
}

export async function extractUpstreamError(response: Response, fallback: string): Promise<string> {
  const contentType = response.headers.get("content-type") ?? "";

  try {
    if (contentType.includes("application/json")) {
      const body = await response.json() as Record<string, unknown>;
      const detail = upstreamErrorText(body["detail"] ?? body["error"] ?? body["message"]);
      return detail ?? fallback;
    }

    const text = await response.text();
    if (text.trim()) {
      return `${fallback}: ${summarizeUpstreamText(text)}`;
    }
  } catch {
    // Ignore parse failures and fall back to the generic message.
  }

  return fallback;
}

export async function parseUpstreamJsonResponse(response: Response, fallback: string): Promise<Record<string, unknown>> {
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    const text = await response.text();
    throw new Error(`${fallback}: ${summarizeUpstreamText(text)}`);
  }

  try {
    return await response.json() as Record<string, unknown>;
  } catch (error) {
    throw new Error(error instanceof Error ? `${fallback}: ${error.message}` : fallback);
  }
}

export function normalizePythonLiteralText(value: string): string {
  let output = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;

  for (let index = 0; index < value.length;) {
    const char = value[index];

    if (quote) {
      output += char;
      if (escaping) {
        escaping = false;
      } else if (char === "\\") {
        escaping = true;
      } else if (char === quote) {
        quote = null;
      }
      index += 1;
      continue;
    }

    if (char === "'" || char === '"') {
      quote = char;
      output += char;
      index += 1;
      continue;
    }

    const before = index === 0 ? "" : (value[index - 1] ?? "");
    const afterTrue = value[index + 4] ?? "";
    const afterFalse = value[index + 5] ?? "";
    const afterNone = value[index + 4] ?? "";
    const boundaryBefore = before === "" || /[^A-Za-z0-9_]/.test(before);

    if (boundaryBefore && value.startsWith("True", index) && (afterTrue === "" || /[^A-Za-z0-9_]/.test(afterTrue))) {
      output += "true";
      index += 4;
      continue;
    }

    if (boundaryBefore && value.startsWith("False", index) && (afterFalse === "" || /[^A-Za-z0-9_]/.test(afterFalse))) {
      output += "false";
      index += 5;
      continue;
    }

    if (boundaryBefore && value.startsWith("None", index) && (afterNone === "" || /[^A-Za-z0-9_]/.test(afterNone))) {
      output += "null";
      index += 4;
      continue;
    }

    output += char;
    index += 1;
  }

  return output;
}

export function parseMcpToolTextResponse(text: string, fallback: string): Record<string, unknown> {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error(fallback);
  }

  try {
    return JSON5.parse(normalizePythonLiteralText(trimmed)) as Record<string, unknown>;
  } catch (error) {
    throw new Error(error instanceof Error ? `${fallback}: ${error.message}` : fallback);
  }
}

export async function callMultimodalToolViaMcp(input: {
  serverName: string;
  toolName: string;
  filename: string;
  contentType: string;
  fileBytes: ArrayBuffer;
  timeoutMs: number;
}): Promise<Record<string, unknown>> {
  const connection = getMcpConnections().get(input.serverName);
  if (!connection) {
    throw new Error(`Configured MCP server not connected: ${input.serverName}`);
  }

  const result = await withTimeout(
    connection.client.callTool({
      name: input.toolName,
      arguments: {
        filename: input.filename,
        content_type: input.contentType,
        base64_content: Buffer.from(input.fileBytes).toString("base64"),
      },
    }),
    input.timeoutMs,
    `MCP tool ${input.serverName}/${input.toolName}`,
  );

  const text = (result.content as Array<{ type: string; text?: string }> | undefined)
    ?.map(item => (item.type === "text" ? (item.text ?? "") : JSON.stringify(item)))
    .join("\n")
    .trim() ?? "";

  if ((result as { isError?: boolean }).isError) {
    throw new Error(text || `MCP tool ${input.serverName}/${input.toolName} failed`);
  }

  return parseMcpToolTextResponse(text, `MCP tool ${input.serverName}/${input.toolName} returned an unparsable response`);
}

export async function checkEndpointHealth(input: {
  baseUrl: string;
  apiKey?: string;
  timeoutMs: number;
  path: string;
  method?: "GET" | "POST" | "OPTIONS";
  body?: FormData | string;
  headers?: Record<string, string>;
  successStatuses?: number[];
}): Promise<{ ok: boolean; status?: number; error?: string }> {
  const successStatuses = input.successStatuses ?? [200];

  try {
    const response = await fetchWithTimeout(
      upstreamUrl(input.baseUrl, input.path),
      {
        method: input.method ?? "GET",
        headers: upstreamHeaders(input.apiKey, input.headers),
        body: input.body,
      },
      Math.min(input.timeoutMs, 5000),
    );

    if (successStatuses.includes(response.status)) {
      return { ok: true, status: response.status };
    }

    return {
      ok: false,
      status: response.status,
      error: await extractUpstreamError(response, `Upstream returned HTTP ${response.status}`),
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The model list of an OpenAI-compatible TTS server, which sits beside its speech route.
 *
 * Speech goes to `{baseUrl}/v1/audio/speech`, so the list is `{baseUrl}/v1/models`. The status
 * check and the voice catalog read `{baseUrl}/models`, which such a server does not serve: the
 * dashboard reported TTS offline (404) while every speech request succeeded (2026-10-11, an
 * OpenAI-compatible speech frontend). `/models` stays the fallback, for a server that keeps its
 * list at the root.
 */
export async function fetchOpenAiTtsModels(config: { baseUrl: string; apiKey?: string; timeoutMs: number }): Promise<Response> {
  const fetchList = (path: string) =>
    fetchWithTimeout(upstreamUrl(config.baseUrl, path), { headers: upstreamHeaders(config.apiKey) }, config.timeoutMs);
  const v1 = await fetchList("/v1/models");
  if (v1.status !== 404 && v1.status !== 405) return v1;
  await v1.body?.cancel();
  return fetchList("/models");
}

/** The status check over the same two paths, in the same order. */
export async function checkOpenAiTtsHealth(config: { baseUrl: string; apiKey?: string; timeoutMs: number }): Promise<{ ok: boolean; status?: number; error?: string }> {
  const v1 = await checkEndpointHealth({ ...config, path: "/v1/models" });
  if (v1.ok || (v1.status !== 404 && v1.status !== 405)) return v1;
  return checkEndpointHealth({ ...config, path: "/models" });
}

export function multimodalServiceConfigured(baseUrl: string | undefined): boolean {
  return typeof baseUrl === "string" && baseUrl.trim().length > 0;
}

// The fastapi-mcp-template wraps tool results as { success, result: {...} },
// so the actual { markdown, filename } payload lives under `.result`. Other
// backends return it at the top level. Normalize both so the upload endpoint
// (and the web composer, which reads result.markdown) see markdown directly.
// (Without this, attaching a file failed with "File conversion returned no
// markdown" because body.markdown was undefined.)
export function unwrapConversionResult(body: Record<string, unknown>): Record<string, unknown> {
  const inner = body["result"];
  if (inner && typeof inner === "object" && !Array.isArray(inner)) {
    return inner as Record<string, unknown>;
  }
  return body;
}

export function disabledServiceStatus(message: string): { ok: false; disabled: true; error: string } {
  return { ok: false, disabled: true, error: message };
}

export function disabledServiceResponse(message: string): Response {
  return Response.json({ error: message, disabled: true }, { status: 503 });
}
