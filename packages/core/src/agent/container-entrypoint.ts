/**
 * Container Entrypoint — runs inside the agent-worker Docker image.
 *
 * Reads a ContainerTaskPayload from stdin, executes the sub-agent loop,
 * and writes a ContainerTaskResult JSON line to stdout.
 *
 * Intentionally standalone — no gateway, no WS, no config file needed.
 * All configuration is passed in the stdin payload.
 */

import type { LLMMessage } from "../providers/lmstudio.js";
import { trimSubAgentHistory } from "./sub-agent-history.js";
import { isWebReachingToolName } from "../tools/agent-routing.js";
import { getToolsAsLLMDefs, executeTool, normalizeToolCall, type ToolContext } from "../tools/registry.js";
import { failedCallText } from "../tools/result-shaping.js";
import { isToolAllowed } from "../guardrails/tool-tiers.js";
import { scanOutput } from "../guardrails/output.js";
import type { ContainerTaskPayload, ContainerTaskResult } from "./container-runner.js";
import { missingContainerTools, formatMissingContainerToolsFailure } from "./container-tool-support.js";
import { createChatProvider } from "../providers/index.js";

async function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => { data += chunk; });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

function writeResult(result: ContainerTaskResult): void {
  process.stdout.write(JSON.stringify(result) + "\n");
}

async function main(): Promise<void> {
  const processStartedAt = Date.now();
  let payload: ContainerTaskPayload;
  try {
    const raw = await readStdin();
    payload = JSON.parse(raw) as ContainerTaskPayload;
  } catch (e) {
    writeResult({ success: false, error: `Failed to parse stdin payload: ${String(e)}` });
    process.exit(1);
  }

  // Emit periodic heartbeats to stderr so the runner can detect stuck containers.
  // The runner strips these lines before logging — they are not user-visible.
  const heartbeatTimer = setInterval(() => {
    process.stderr.write(`HEARTBEAT:${Date.now()}\n`);
  }, 15_000);
  heartbeatTimer.unref(); // don't block process exit

  process.stderr.write(`READY:${Date.now() - processStartedAt}\n`);

  const {
    agentName,
    task,
    context,
    parentSessionId,
    userId,
    identity,
    workspacePath,
    agentConfig,
    resolvedModelConfig,
    providerBaseUrl,
    providerApiKey,
  } = payload;

  // THE WORKER REGISTERS NO TOOLS. This process imports tools/registry.js for
  // getToolsAsLLMDefs/executeTool, but a tool only enters the registry as the import side
  // effect of its own module, and this entrypoint imports none of them — so the registry is
  // empty. An agent that DECLARES tools would otherwise reach the loop below with zero of them
  // wired up: getToolsAsLLMDefs returns nothing, the model is handed no tools, and it can only
  // answer in prose, which reads downstream as a completed run and invites invented results.
  // Fail loud instead: if any declared tool is not registered in THIS process, end now with a
  // container-level failure that names the missing tools, before the provider is ever built or
  // called. An agent that declares no tools is unaffected and runs exactly as before.
  const registeredHere = new Set(getToolsAsLLMDefs().map((def) => def.name));
  const missingTools = missingContainerTools(agentConfig.tools, registeredHere);
  if ((agentConfig.tools?.length ?? 0) > 0 && missingTools.length > 0) {
    clearInterval(heartbeatTimer);
    writeResult({
      success: false,
      error: formatMissingContainerToolsFailure(agentName, missingTools, agentConfig.tools!.length),
    });
    return;
  }

  const provider = createChatProvider(resolvedModelConfig, {
    providerId: resolvedModelConfig.primary.split("/")[0] || "lmstudio",
    model: resolvedModelConfig.primary,
    baseUrl: providerBaseUrl,
    apiKey: providerApiKey,
    priority: "primary",
  });

  const today = new Date().toLocaleDateString("en-US", {
    weekday: "long", year: "numeric", month: "long", day: "numeric",
  });
  const systemPrompt = agentConfig.systemPrompt
    ? `${agentConfig.systemPrompt}\n\nToday's date: ${today}`
    : `You are a specialized AI sub-agent named "${agentName}". Complete the given task and return your result.\n\nToday's date: ${today}`;

  const tools = getToolsAsLLMDefs(agentConfig.tools);
  const subSessionId = `sub:${parentSessionId}:${agentName}:${Date.now()}`;

  const toolContext: ToolContext = {
    sessionId: subSessionId,
    workspacePath,
    // Whose work this is. Without it every per-user store and path inside this container
    // resolves to the shared bucket while the gateway that spawned it resolves to the user's.
    // The identity travels whole, so the bucket is the account's, as the gateway's is.
    userId,
    ...(identity ? { identity } : {}),
    approvalCallback: undefined,
    allowedTools: agentConfig.tools,
  };

  const userContent = context ? `Context:\n${context}\n\nTask: ${task}` : task;
  const history: LLMMessage[] = [{ role: "user", content: userContent }];

  const maxIterations = agentConfig.maxIterations ?? 5;
  let iterations = 0;

  try {
    while (iterations < maxIterations) {
      // INPUT bound — the same one the in-process runner applies (agent/sub-agent.ts calls
      // this before composing its request). It is not optional here: `agents.defaultContainerized`
      // defaults true and 22 workspace agents declare no container flag, so this loop is where
      // most delegated runs actually execute. Without the call, a 25,929-char read_file result
      // slides under MAX_TOOL_RESULT_CHARS untouched and is re-sent verbatim for every remaining
      // iteration (run 3959f3ac, 13 completions, 238,357 cumulative prompt tokens), and nothing
      // bounds the prompt against contextWindow — from which the completion budget is derived
      // (providers/lmstudio.ts computeOutputTokenBudget), so the output truncates before the
      // window even overflows. Mutates `history` in place; the messages below are rebuilt from
      // it every iteration, so the loop's own semantics are unchanged.
      trimSubAgentHistory(history, {
        systemPromptChars: systemPrompt.length,
        tools,
        contextWindow: resolvedModelConfig.contextWindow,
        pageTextTool: isWebReachingToolName,
      });

      const messages: LLMMessage[] = [
        { role: "system", content: systemPrompt },
        ...history,
      ];

      const response = await provider.complete(messages, tools);

      // NOTE: do NOT short-circuit on finishReason === "stop" — many quantized
      // models (LM Studio, Ollama) return finish_reason:"stop" even when they
      // include tool_calls in the same response. Only treat the turn as complete
      // when there are literally zero tool calls to process.
      if (response.tool_calls.length === 0) {
        const result = response.content ?? "(no response)";
        clearInterval(heartbeatTimer);
        writeResult({ success: true, result });
        return;
      }

      // Repair any mangled tool names before processing
      for (const tc of response.tool_calls) normalizeToolCall(tc);

      history.push({
        role: "assistant",
        content: response.content,
        tool_calls: response.tool_calls.map(tc => ({
          id: tc.id,
          type: "function" as const,
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
        })),
      });

      const toolResults: LLMMessage[] = [];

      for (const tc of response.tool_calls) {
        if (agentConfig.tools && !agentConfig.tools.includes(tc.name)) {
          toolResults.push({
            role: "tool",
            content: `Tool '${tc.name}' is not in this agent's allowed tool set.`,
            tool_call_id: tc.id,
          });
          continue;
        }

        if (!isToolAllowed(tc.name)) {
          toolResults.push({
            role: "tool",
            content: `Tool '${tc.name}' is blocked by security policy.`,
            tool_call_id: tc.id,
          });
          continue;
        }

        const result = await executeTool(tc.name, tc.arguments, toolContext);
        let resultContent = result.success ? result.output : failedCallText(result);
        // Redact any secrets the tool surfaced before they reach the LLM history.
        const secretScan = scanOutput(resultContent, { surface: "tool_output" });
        if (!secretScan.safe && secretScan.redacted) {
          resultContent = secretScan.redacted;
          process.stderr.write(`SECRET_REDACTED:${tc.name}:${(secretScan.detectedTypes ?? []).join(",")}\n`);
        }
        toolResults.push({
          role: "tool",
          content: resultContent,
          tool_call_id: tc.id,
        });
      }

      history.push(...toolResults);
      iterations++;
    }

    clearInterval(heartbeatTimer);
    writeResult({
      success: false,
      error: `Reached max iterations (${maxIterations}) without a final answer`,
    });
  } catch (e) {
    clearInterval(heartbeatTimer);
    writeResult({ success: false, error: String(e) });
    process.exit(1);
  }
}

main().catch((e) => {
  writeResult({ success: false, error: String(e) });
  process.exit(1);
});
