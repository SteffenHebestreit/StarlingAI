import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AgentSession, createSession, getSessionTranscript, resetSessionsForTests, archiveIdleSessions } from "../agent/session.js";
import * as configLoader from "../config/loader.js";
import { safeUserSegment } from "../runtime/user-scope.js";

afterEach(() => {
  vi.useRealTimers();
  resetSessionsForTests();
});

describe("AgentSession collapsed history", () => {
  it("keeps tool results on the active user turn", () => {
    const session = new AgentSession({
      channel: "test",
      workspacePath: "/workspace",
      systemPrompt: "You are a test agent.",
    });

    session.addMessage({ role: "user", content: "schau mal ob es projecte zum bewerben gibt" });
    session.addMessage({
      role: "assistant",
      content: "",
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: {
            name: "search_agents",
            arguments: JSON.stringify({ query: "projecte bewerben freelance jobs suchen" }),
          },
        },
      ],
    });
    session.addMessage({
      role: "tool",
      tool_call_id: "call_1",
      content: "**job_finder**\n  Finds freelance projects.\n  Confidence: medium",
    });

    const collapsed = session.getCollapsedHistory();

    expect(collapsed).toHaveLength(1);
    expect(collapsed[0]).toMatchObject({ role: "user" });
    expect(collapsed[0]?.content).toContain("schau mal ob es projecte zum bewerben gibt");
    expect(collapsed[0]?.content).toContain("[Tool: search_agents(query: projecte bewerben freelance jobs suchen)");
    expect(collapsed[0]?.content).toContain("**job_finder**");
  });

  it("shows the assistant whole what it wrote onto a stage itself, with a call or a plan's step", () => {
    // With 80 characters of each argument it made up the rest of its own draft where it changed it or had it sent.
    const session = new AgentSession({ channel: "test", workspacePath: "/workspace", systemPrompt: "You are a test agent." });
    const letter = `Hallo Ada,\n\n${"ein Satz folgt dem anderen. ".repeat(20)}Der Schlüssel liegt unter dem dritten Stein.`;
    const draft = { id: "st1", kind: "draft", title: "An Ada", to: "ada@example.org", subject: "Schlüssel", text: letter };
    const call = (id: string, name: string, args: object, content: string, metadata: Record<string, unknown>) => {
      session.addMessage({ role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
      session.addMessage({ role: "tool", tool_call_id: id, content, metadata });
    };
    session.addMessage({ role: "user", content: "Schreib Ada, wo der Schlüssel liegt." });
    call("a", "show_on_stage", { kind: "draft", title: "An Ada", text: letter }, "Shown as st1.", { stageSurface: draft });
    call("b", "record_plan", { objective: "Wege zeigen" }, "Plan recorded.", { stageSurfaces: [{ id: "st2", kind: "table", title: "Wege", columns: ["Weg", "Dauer"], rows: [["am Fluss", "eine Stunde"]] }] });
    call("c", "show_on_stage", { kind: "output", source: "r1" }, "Shown as st3.", { stageSurface: { id: "st3", kind: "output", title: "Mail", text: "Von draußen", source: { tool: "mail_read" } } });
    call("d", "write_file", { path: "a.txt", text: letter }, "Written.", {});
    // Something else under that name must not keep the conversation from being read.
    for (const [at, odd] of [{}, { id: "st4" }, { id: "st4", title: "Wege", rows: "none" }, { id: "st4", title: "Wege", rows: ["none"] }, null].entries()) call(`e${at}`, "show_on_stage", {}, "Shown.", { stageSurface: odd });

    const seen = session.getCollapsedHistory().map((message) => message.content).join("\n");

    expect(seen).toContain(`[Tool: show_on_stage(kind: draft, title: An Ada) → Shown as st1.]\n[st1, as you wrote it: draft "An Ada"]\nTo: ada@example.org\nSubject: Schlüssel\n${letter}\n`);
    expect(seen).toContain("[Tool: record_plan(objective: Wege zeigen) → Plan recorded.]\n[st2, as you wrote it: table \"Wege\", 1 rows]\nWeg | Dauer\nam Fluss | eine Stunde");
    // What a tool returned stands with that tool's own result, and any other call is as short as before.
    expect(seen).not.toContain("Von draußen");
    expect(seen).toContain("[Tool: write_file(path: a.txt, text: Hallo Ada,");
    expect(seen.split("dritten Stein")).toHaveLength(2);
  });

  it("compacts overflowing history: pins the original request and folds the rest into a digest", () => {
    const session = new AgentSession({
      channel: "test",
      workspacePath: "/workspace",
      systemPrompt: "You are a test agent.",
    });
    // Tiny window so trimming kicks in quickly.
    session.setContextWindow(2048); // budget ≈ 1536 tokens ≈ 6144 chars

    session.addMessage({ role: "user", content: "ORIGINAL TASK: build the quarterly revenue report with cited sources." });
    // Pile on enough filler turns to blow past the budget and force compaction.
    for (let i = 0; i < 24; i++) {
      session.addMessage({ role: "assistant", content: `Working on step ${i}. ` + "x".repeat(300) });
      session.addMessage({ role: "user", content: `Follow-up ${i}: ` + "y".repeat(300) });
    }

    // The original request is never dropped.
    const history = session.getHistory();
    expect(history[0]?.role).toBe("user");
    expect(history[0]?.content).toContain("ORIGINAL TASK: build the quarterly revenue report");

    // History was actually trimmed (not all 49 messages retained).
    expect(history.length).toBeLessThan(49);

    // The dropped turns survive as a leading digest message — user-role, so the provider's fold of
    // the leading system run stops at the real head and a re-trim does not move it (2026-10-05).
    const collapsed = session.getCollapsedHistory();
    expect(collapsed[0]?.role).toBe("user");
    expect(collapsed[0]?.content).toContain("EARLIER CONVERSATION");
    expect(collapsed.some((message) => message.role === "system")).toBe(false);
    // ...and the pinned original request follows it as its own message.
    expect(collapsed[1]?.content).toContain("ORIGINAL TASK");
  });

  it("never merges tool results into the earlier-conversation summary", () => {
    // The summary is user-role (2026-10-05), and the collapse folds a tool round into the user
    // message before it. With no pinned request between them, that message was the summary.
    const summary = "[EARLIER CONVERSATION — condensed]\n• user: build the report";
    const at = new Date().toISOString();
    const session = new AgentSession({
      channel: "test",
      workspacePath: "/workspace",
      systemPrompt: "You are a test agent.",
      earlierSummary: summary,
      history: [
        {
          role: "assistant",
          content: "",
          timestamp: at,
          tool_calls: [{ id: "call_read", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "a.txt" }) } }],
        },
        { role: "tool", tool_call_id: "call_read", content: "file body", timestamp: at },
      ],
    });

    const collapsed = session.getCollapsedHistory();

    expect(collapsed[0]).toEqual({ role: "user", content: summary });
    expect(collapsed[1]?.role).toBe("user");
    expect(collapsed[1]?.content).toContain("[Tool: read_file(path: a.txt) → file body]");
  });

  it("drops stale transient synthesis system messages before the next user turn", () => {
    const session = new AgentSession({
      channel: "test",
      workspacePath: "/workspace",
      systemPrompt: "You are a test agent.",
    });

    session.addMessage({ role: "user", content: "wie lange brauche ich von worbis nach dresden" });
    session.addMessage({
      role: "assistant",
      content: "",
      tool_calls: [
        {
          id: "call_nav",
          type: "function",
          function: {
            name: "delegate_to_agent",
            arguments: JSON.stringify({ agentName: "distance_specialist", task: "Resolve Worbis to Dresden" }),
          },
        },
      ],
    });
    session.addMessage({
      role: "tool",
      tool_call_id: "call_nav",
      content: "Delegated result from distance_specialist\nObserved evidence:\nMultiple matches were found.",
    });
    session.addMessage({
      role: "system",
      content: "[SYNTHESIS REQUIRED] The orchestration results above contain grounded evidence blocks.",
    });
    session.addMessage({
      role: "system",
      content: "[WARDEN STOP — FORCED SYNTHESIS] Two or more consecutive delegation attempts have failed.",
    });
    session.addMessage({
      role: "system",
      content: "[CONTINUE ORCHESTRATION] The latest delegated evidence identifies a concrete follow-up action.",
    });
    session.addMessage({
      role: "system",
      content: "[USER RESPONSE REQUIRED] The latest delegated evidence requires clarification from the user.",
    });
    session.addMessage({
      role: "system",
      content: "[DELEGATION FAILED] The latest delegated action failed or did not return useful evidence.",
    });
    session.addMessage({
      role: "system",
      content: "[USER INTERACTION OWNERSHIP] Ask the user for clarification.",
    });
    session.addMessage({
      role: "assistant",
      content: "Bitte präzisieren Sie den Start- und Zielort.",
    });
    session.addMessage({ role: "user", content: "worbis bei leinefelde und dresden in sachsen" });

    session.pruneTransientTurnSystemMessages();

    const collapsed = session.getCollapsedHistory();
    const collapsedText = collapsed.map((message) => String(message.content ?? "")).join("\n");

    expect(collapsedText).not.toContain("[SYNTHESIS REQUIRED]");
    expect(collapsedText).not.toContain("[WARDEN STOP — FORCED SYNTHESIS]");
    expect(collapsedText).not.toContain("[CONTINUE ORCHESTRATION]");
    expect(collapsedText).not.toContain("[USER RESPONSE REQUIRED]");
    expect(collapsedText).not.toContain("[DELEGATION FAILED]");
    expect(collapsedText).not.toContain("[USER INTERACTION OWNERSHIP]");
    expect(collapsedText).toContain("Bitte präzisieren Sie den Start- und Zielort.");
    expect(collapsedText).toContain("worbis bei leinefelde und dresden in sachsen");
  });

  it("includes swarm orchestration guidance in the default system prompt", () => {
    const session = new AgentSession({
      channel: "test",
      workspacePath: "/workspace",
    });

    const prompt = session.getSystemPrompt();
    const usesDirectMode = prompt.includes("Use direct tools first");
    const usesDelegateMode = prompt.includes("Use specialist agents as the default execution path");

    expect(prompt).toContain("## Swarm Rules");
    expect(usesDirectMode || usesDelegateMode).toBe(true);
    expect(prompt).toContain("ask one concise clarifying question instead of guessing");
    expect(prompt).toContain("validate it with up-to-date evidence whenever feasible");
    expect(prompt).toContain("parallel_delegate");
    expect(prompt).toContain("Maximum 1 create_ephemeral_agent call per turn");
    expect(prompt).toContain("## Orchestration Strategy");
    expect(prompt).toContain("For workflows with explicit dependencies, use run_task_graph");
    expect(prompt).toContain("After delegation(s) complete, synthesize results into one concise final answer immediately.");
    expect(prompt).toContain("## Agent Discovery");
    expect(
      prompt.includes("Prefer search_agents for discovery and routing")
      || prompt.includes("No specialist agents are configured."),
    ).toBe(true);
    expect(prompt).not.toContain("## Available Sub-Agents");

    if (usesDelegateMode) {
      expect(prompt).toContain("Complex work should flow through cooperating specialists that exchange facts via shared session memory");
      expect(
        prompt.includes("Use delegate_to_agent for every non-trivial action")
        || prompt.includes("Use orchestration tools to route every non-trivial action to specialists"),
      ).toBe(true);
      expect(prompt).toContain("prefer browser_agent directly");
      expect(prompt).toContain("call get_site_credentials first");
      expect(prompt).toContain("Do not ask the user to paste credentials that may already be stored");
    }
  });

  it("refreshes stale embedded date lines in persisted system prompts", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-26T12:00:00.000Z"));

    const session = new AgentSession({
      channel: "test",
      workspacePath: "/workspace",
      systemPrompt: "Custom system prompt.\n\nToday's date: Friday, March 21, 2025",
    });

    const prompt = session.getSystemPrompt();

    expect(prompt).toContain("Today's date: Thursday, March 26, 2026");
    expect(prompt).not.toContain("2025");
  });

  it("refreshes managed default prompts for persisted sessions", async () => {
    // Pin taskConditionalPrompt:false via an isolated config so the
    // intent-routing-rule assertions below don't depend on the repo's ambient
    // starlingai.json (which sets the flag on, dropping those rules).
    const tempDir = mkdtempSync(join(tmpdir(), "starlingai-managed-prompt-"));
    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      agents: { performance: { taskConditionalPrompt: false } },
    }, null, 2), "utf8");
    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();

    try {
      const { AgentSession: FreshAgentSession } = await import("../agent/session.js");
      const session = new FreshAgentSession({
        channel: "test",
        workspacePath: "/workspace",
        systemPrompt: "You are StarlingAI, a pragmatic AI assistant whose primary role is planning, orchestration, and synthesis across specialized sub-agents.\n\nToday's date: Friday, March 21, 2025",
      });

      const prompt = session.getSystemPrompt();

      expect(prompt).toContain("You are the main assistant inside StarlingAI");
      // Intent-routing rules render when taskConditionalPrompt is off:
      expect(prompt).toContain("computer-use tasks, not pentest tasks");
      // No program for the user's own computer is shipped, so the prompt names none.
      expect(prompt).toContain("It can be reached when they linked it with the StarlingAI desktop app");
      expect(prompt).not.toContain("remote_node");
      expect(prompt).toContain("Requests asking how the pentest swarm works");
      expect(prompt).toContain("Tool Use Discipline");
      expect(prompt).toContain("swarm_maintainer");
      expect(prompt).toContain("prefer delegate_to_agent(task: \"...\") without agentName first");
      expect(prompt).toContain("sourced chart, table, or HTML visualization");
      expect(prompt).toContain("You are responsible for all user-facing clarification questions, approval requests, and go/no-go checkpoints");
      expect(prompt).toContain("provide a concise user-facing progress update before triggering the next wave of actions");
      expect(prompt).toContain("Do not waste turns on small talk");
      expect(prompt).toContain("Do not introduce yourself, your role, or the platform unless the user explicitly asks");
    } finally {
      delete process.env["SAI_CONFIG_PATH"];
      vi.resetModules();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("includes configured main assistant custom instructions in the managed default prompt", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "starlingai-main-assistant-prompt-"));
    const configPath = join(tempDir, "starlingai.json");

    writeFileSync(configPath, JSON.stringify({
      agents: {
        mainAssistant: {
          customInstructions: "Keep the chat style crisp and ask before any irreversible workspace changes.",
        },
      },
    }, null, 2), "utf8");

    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();

    try {
      const { AgentSession: FreshAgentSession } = await import("../agent/session.js");
      const session = new FreshAgentSession({
        channel: "test",
        workspacePath: "/workspace",
      });

      const prompt = session.getSystemPrompt();

      expect(prompt).toContain("## Main Assistant Custom Instructions");
      expect(prompt).toContain("Keep the chat style crisp and ask before any irreversible workspace changes.");
    } finally {
      delete process.env["SAI_CONFIG_PATH"];
      vi.resetModules();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("injects the persistent main assistant personality into the managed default prompt", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "starlingai-main-assistant-personality-"));
    const workspacePath = mkdtempSync(join(tmpdir(), "starlingai-main-assistant-workspace-"));
    const personalityPath = join(tempDir, "main-assistant-personality.json");

    writeFileSync(personalityPath, JSON.stringify({
      identity: "An exacting but funny engineering partner.",
      tone: ["Measured.", "Slightly sharper than default."],
      style: ["Lead with the decisive constraint."],
      quirks: ["Drops a dry one-liner when it fits."],
      growthNotes: ["The user likes stronger opinions when architecture is involved."],
      revision: 4,
      updatedAt: "2026-04-01T12:00:00.000Z",
      updatedBy: "user",
      reason: "Preference tuning",
    }, null, 2), "utf8");

    process.env["SAI_USER_MEMORY_PATH"] = tempDir;
    vi.resetModules();

    try {
      const { AgentSession: FreshAgentSession } = await import("../agent/session.js");
      const session = new FreshAgentSession({
        channel: "test",
        workspacePath,
      });

      const prompt = session.getSystemPrompt();

      expect(prompt).toContain("## Main Assistant Personality");
      expect(prompt).toContain("An exacting but funny engineering partner.");
      expect(prompt).toContain("Lead with the decisive constraint.");
      expect(prompt).toContain("assistant_personality_update");
    } finally {
      delete process.env["SAI_USER_MEMORY_PATH"];
      vi.resetModules();
      rmSync(tempDir, { recursive: true, force: true });
      rmSync(workspacePath, { recursive: true, force: true });
    }
  });

  it("supports paged transcript retrieval for stored sessions", () => {
    const session = createSession({
      channel: "webchat",
      workspacePath: "/workspace",
      systemPrompt: "You are a test agent.",
    });

    session.addMessage({ role: "user", content: "first" });
    session.addMessage({ role: "assistant", content: "reply one" });
    session.addMessage({ role: "user", content: "second" });
    session.addMessage({ role: "assistant", content: "reply two" });
    session.addMessage({ role: "user", content: "third" });

    const latestPage = getSessionTranscript(session.id, { limit: 2 });
    expect(latestPage?.totalMessages).toBe(5);
    expect(latestPage?.transcript).toHaveLength(2);
    expect(latestPage?.transcript.map((message) => message.content)).toEqual(["reply two", "third"]);
    expect(latestPage?.nextBeforeMessageId).toBe(latestPage?.transcript[0]?.id);

    const olderPage = getSessionTranscript(session.id, {
      limit: 2,
      beforeMessageId: latestPage?.nextBeforeMessageId,
    });
    expect(olderPage?.transcript.map((message) => message.content)).toEqual(["reply one", "second"]);
    expect(olderPage?.nextBeforeMessageId).toBe(olderPage?.transcript[0]?.id);

    const oldestPage = getSessionTranscript(session.id, {
      limit: 2,
      beforeMessageId: olderPage?.nextBeforeMessageId,
    });
    expect(oldestPage?.transcript.map((message) => message.content)).toEqual(["first"]);
    expect(oldestPage?.nextBeforeMessageId).toBeUndefined();
  });

  it("preserves tool metadata in transcript entries for artifact hydration", () => {
    const session = new AgentSession({
      channel: "webchat",
      workspacePath: "/workspace",
      systemPrompt: "You are a test agent.",
    });

    session.addMessage({ role: "user", content: "Create the report." });
    session.addMessage({
      role: "assistant",
      content: "",
      tool_calls: [
        {
          id: "call_report",
          type: "function",
          function: {
            name: "generate_document",
            arguments: JSON.stringify({ title: "Report", format: "html" }),
          },
        },
      ],
    });
    session.addMessage({
      role: "tool",
      tool_call_id: "call_report",
      content: "Document saved to reports/report.html as html.",
      metadata: {
        outputPath: "reports/report.html",
        filename: "report.html",
        contentType: "text/html; charset=utf-8",
        previewMode: "html",
      },
    });

    const transcript = session.toTranscript();
    expect(transcript).toHaveLength(2);
    expect(transcript[1]?.toolCalls?.[0]).toMatchObject({
      name: "generate_document",
      metadata: {
        outputPath: "reports/report.html",
        filename: "report.html",
        contentType: "text/html; charset=utf-8",
        previewMode: "html",
      },
    });
  });

  it("uses user display content and attachment metadata in transcript entries", () => {
    const session = new AgentSession({
      channel: "webchat",
      workspacePath: "/workspace",
      systemPrompt: "You are a test agent.",
    });

    session.addMessage({
      role: "user",
      content: "Image analysis (dashboard.png):\n\nLarge OCR text hidden from the visible transcript.",
      metadata: {
        displayContent: "📎 dashboard.png\nWhat is broken here?",
        attachments: [{
          filename: "dashboard.png",
          contentType: "image/png",
          previewMode: "image",
          size: 1234,
        }],
      },
    });

    const transcript = session.toTranscript();
    expect(transcript).toHaveLength(1);
    expect(transcript[0]?.content).toBe("📎 dashboard.png\nWhat is broken here?");
    expect(transcript[0]?.attachments).toEqual([{
      filename: "dashboard.png",
      contentType: "image/png",
      previewMode: "image",
      size: 1234,
    }]);
  });

  it("preserves assistant swarm state in transcript entries for reconnect hydration", () => {
    const session = new AgentSession({
      channel: "webchat",
      workspacePath: "/workspace",
      systemPrompt: "You are a test agent.",
    });

    session.addMessage({ role: "user", content: "Write the report." });
    session.addMessage({
      role: "assistant",
      content: "",
      tool_calls: [
        {
          id: "call_delegate",
          type: "function",
          function: {
            name: "delegate_to_agent",
            arguments: JSON.stringify({ agentName: "paper_author", task: "Write the report" }),
          },
        },
      ],
    });
    session.addMessage({
      role: "tool",
      tool_call_id: "call_delegate",
      content: "Delegated result from paper_author — TASK COMPLETED.",
    });
    session.addMessage({
      role: "assistant",
      content: "Here is the finished report.",
      metadata: {
        swarmState: {
          objective: "Write the report",
          startedAt: "2026-04-09T15:28:32.887Z",
          updatedAt: "2026-04-09T15:32:43.490Z",
          tasks: {
            task_1: {
              id: "task_1",
              title: "Write the report",
              status: "completed",
              dependsOn: [],
              selectedAgent: "paper_author",
              attempts: [{
                agentName: "paper_author",
                status: "completed",
                startedAt: "2026-04-09T15:32:04.393Z",
                finishedAt: "2026-04-09T15:32:43.490Z",
                toolCount: 3,
                iterations: 3,
                toolNames: ["read_shared_facts", "read_file", "generate_document"],
              }],
            },
          },
        },
      },
    });

    const transcript = session.toTranscript();

    expect(transcript).toHaveLength(2);
    expect(transcript[1]?.swarmState).toMatchObject({
      objective: "Write the report",
      tasks: {
        task_1: {
          selectedAgent: "paper_author",
          status: "completed",
          attempts: [{
            agentName: "paper_author",
            toolCount: 3,
            iterations: 3,
          }],
        },
      },
    });
  });

  it("merges tool-call assistant turns with the final answer across transient control messages", () => {
    const session = new AgentSession({
      channel: "webchat",
      workspacePath: "/workspace",
      systemPrompt: "You are a test agent.",
    });

    session.addMessage({ role: "user", content: "Research the latest MCU options." });
    session.addMessage({
      role: "assistant",
      content: "",
      tool_calls: [
        {
          id: "call_delegate",
          type: "function",
          function: {
            name: "delegate_to_agent",
            arguments: JSON.stringify({ agentName: "web_task_coordinator", task: "Research current MCU options" }),
          },
        },
      ],
    });
    session.addMessage({
      role: "tool",
      tool_call_id: "call_delegate",
      content: "Delegated result from web_task_coordinator — TASK COMPLETED.\nObserved evidence:\n- ESP32-P4\n- STM32U5",
      metadata: {
        agentName: "web_task_coordinator",
        delegationOutcome: "success",
      },
    });
    session.addMessage({
      role: "system",
      content: "[SYNTHESIS REQUIRED] The orchestration results above contain grounded evidence blocks.",
    });
    session.addMessage({
      role: "system",
      content: "[USER INTERACTION OWNERSHIP] Ask the user yourself in one concise message and stop delegating until they respond.",
    });
    session.addMessage({
      role: "assistant",
      content: "ESP32-P4 and STM32U5 are the strongest current options.",
    });

    const transcript = session.toTranscript();

    expect(transcript).toHaveLength(2);
    expect(transcript[1]?.content).toBe("ESP32-P4 and STM32U5 are the strongest current options.");
    expect(transcript[1]?.toolCalls?.[0]).toMatchObject({
      name: "delegate_to_agent",
      args: {
        agentName: "web_task_coordinator",
        task: "Research current MCU options",
      },
    });
  });

  it("does not persist prompt-collapse tool summaries into stored user messages", () => {
    const session = new AgentSession({
      channel: "webchat",
      workspacePath: "/workspace",
      systemPrompt: "You are a test agent.",
    });

    session.addMessage({ role: "user", content: "Find current pentest guidance." });
    session.addMessage({
      role: "assistant",
      content: "I'll search for current methodologies.",
      tool_calls: [
        {
          id: "call_search",
          type: "function",
          function: {
            name: "web_search",
            arguments: JSON.stringify({ query: "PTES 2026", maxResults: 5 }),
          },
        },
      ],
    });
    session.addMessage({
      role: "tool",
      tool_call_id: "call_search",
      content: "**Web Search Results for:** PTES 2026",
    });

    const collapsed = session.getCollapsedHistory();
    expect(collapsed[0]?.content).toContain("Find current pentest guidance.");
    expect(collapsed[0]?.content).toContain("[Tool: web_search");

    expect(session.getHistory()[0]?.content).toBe("Find current pentest guidance.");
    expect(session.toTranscript()[0]?.content).toBe("Find current pentest guidance.");
  });

  it("preserves long delegated evidence in collapsed history for synthesis", () => {
    const session = new AgentSession({
      channel: "webchat",
      workspacePath: "/workspace",
      systemPrompt: "You are a test agent.",
    });

    const evidenceTail = "GPU: AMD Radeon(TM) 8060S Graphics | VRAM: 55.8 GB | Model: text-embedding-qwen3-embedding-0.6b";
    const longEvidence = [
      "Delegated result from computer_use_agent - TASK COMPLETED SUCCESSFULLY.",
      "IMPORTANT: Relay ALL specific details from the evidence below.",
      "Observed evidence:",
      "1. qwen3.6-35b-a3b - READY - 22.87 GB",
      "2. zai-org/glm-4.7-flash - READY - 18.13 GB",
      "3. qwen/qwen3.5-4b - READY - 3.92 GB",
      "4. text-embedding-qwen3-embedding-0.6b - READY - 639.15 MB",
      "FILLER ".repeat(180),
      evidenceTail,
    ].join("\n");

    session.addMessage({ role: "user", content: "Liste mir die geladenen Modelle auf." });
    session.addMessage({
      role: "assistant",
      content: "",
      tool_calls: [
        {
          id: "call_delegate",
          type: "function",
          function: {
            name: "delegate_to_agent",
            arguments: JSON.stringify({ agentName: "computer_use_agent", task: "List models" }),
          },
        },
      ],
    });
    session.addMessage({
      role: "tool",
      tool_call_id: "call_delegate",
      content: longEvidence,
    });

    const collapsed = session.getCollapsedHistory();

    expect(collapsed).toHaveLength(1);
    expect(collapsed[0]?.content).toContain("delegate_to_agent(agentName: computer_use_agent, task: List models)");
    expect(collapsed[0]?.content).toContain("qwen3.6-35b-a3b - READY - 22.87 GB");
    expect(collapsed[0]?.content).toContain(evidenceTail);
  });

  it("sanitizes previously corrupted user transcript content that leaked tool chatter", () => {
    const session = new AgentSession({
      channel: "webchat",
      workspacePath: "/workspace",
      systemPrompt: "You are a test agent.",
    });

    session.addMessage({
      role: "user",
      content: [
        "we should look up how to properly do a detailed pentest",
        "",
        "I'll search for current penetration testing methodologies and frameworks, then review and improve our pentest-agent capabilities.",
        "",
        "[Tool: web_search(maxResults: 10, query: PTES penetration testing execution standard 2025 NIST SP 800-115 update) -> results]",
      ].join("\n"),
    });

    const transcript = session.toTranscript();
    expect(transcript[0]?.content).toBe("we should look up how to properly do a detailed pentest");
    expect(session.toSummary().preview).toBe("we should look up how to properly do a detailed pentest");
  });
});

describe("AgentSession effort/time-limit settings", () => {
  it("round-trips settings through set/get and the persisted record", () => {
    const session = new AgentSession({ channel: "test", workspacePath: "/workspace", systemPrompt: "x" });
    expect(session.getSettings()).toEqual({});

    session.setSettings({ effort: "high", turnTimeoutSecOverride: 1800 });
    expect(session.getSettings()).toEqual({ effort: "high", turnTimeoutSecOverride: 1800 });

    const restored = AgentSession.fromRecord(session.toRecord());
    expect(restored.getSettings()).toEqual({ effort: "high", turnTimeoutSecOverride: 1800 });
  });

  it("omits settings from the record when empty", () => {
    const session = new AgentSession({ channel: "test", workspacePath: "/workspace", systemPrompt: "x" });
    expect(session.toRecord().settings).toBeUndefined();
  });

  it("setSettings with undefined clears a key (reset to default)", () => {
    const session = new AgentSession({ channel: "test", workspacePath: "/workspace", systemPrompt: "x" });
    session.setSettings({ effort: "max" });
    session.setSettings({ effort: undefined });
    expect(session.getSettings().effort).toBeUndefined();
  });

  it("createSession seeds the effort tier from the configured default", () => {
    const session = createSession({ channel: "test", workspacePath: "/workspace" });
    // The built-in config default is "medium"; createSession seeds it so the
    // composer always has a concrete tier to display.
    expect(session.getSettings().effort).toBe("medium");
  });
});

describe("AgentSession workspace root under multi-user auth", () => {
  // Found in review (2026-10-08): the constructor partitions the root it is given, and a restored
  // session gave it the root it had persisted, already the user's. After one gateway restart the
  // root was <shared>/users/<seg>/users/<seg>, so the receptionist's capsule, the durable-facts
  // capsule and memory_store all used a directory with none of the user's records in it.
  const shared = resolve("/srv/workspace");
  const segment = safeUserSegment("alice");
  const aliceRoot = resolve(shared, "users", segment);

  beforeEach(() => {
    const real = configLoader.getConfig();
    vi.spyOn(configLoader, "getConfig").mockReturnValue({ ...real, auth: { ...real.auth, enabled: true } } as typeof real);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it("keeps the user's root when the session is restored, however often", () => {
    const session = new AgentSession({ channel: "webchat", userId: "alice", workspacePath: shared, systemPrompt: "x" });
    expect(session.getWorkspacePath()).toBe(aliceRoot);

    const restored = AgentSession.fromRecord(session.toRecord());
    expect(restored.getWorkspacePath()).toBe(aliceRoot);
    expect(AgentSession.fromRecord(restored.toRecord()).getWorkspacePath()).toBe(aliceRoot);
  });

  it("keeps the caller's root for a workflow run started from it", () => {
    // tools/workflow-catalog.ts passes the caller's root, already partitioned, with the caller's id.
    const run = createSession({ sessionId: "workflow:s1:demo:1", channel: "workflow", userId: "alice", workspacePath: aliceRoot });
    expect(run.getWorkspacePath()).toBe(aliceRoot);
  });

  it("brings an account's session persisted with the extra levels back to the account's root", () => {
    const account = `alice-${"6".repeat(16)}`;
    const accountRoot = resolve(shared, "users", account);
    const session = new AgentSession({ channel: "webchat", userId: "alice", account, workspacePath: shared, systemPrompt: "x" });
    expect(session.getWorkspacePath()).toBe(accountRoot);
    const record = { ...session.toRecord(), workspacePath: resolve(accountRoot, "users", account, "users", account) };
    expect(AgentSession.fromRecord(record).getWorkspacePath()).toBe(accountRoot);
  });

  // A session from before account ids names its user and no account. Any root other than the one it
  // was stored with would be derived from the name, so it keeps that one (AgentSession.fromRecord).
  it("keeps the stored root of a session from before account ids, extra levels and all", () => {
    const session = new AgentSession({ channel: "webchat", userId: "alice", workspacePath: shared, systemPrompt: "x" });
    const nested = resolve(aliceRoot, "users", segment, "users", segment);
    expect(AgentSession.fromRecord({ ...session.toRecord(), workspacePath: nested }).getWorkspacePath()).toBe(nested);
  });
});

describe("archived-session pruning", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetSessionsForTests();
  });

  it("prunes archived sessions older than the TTL but keeps recent + active ones", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-18T00:00:00Z"));
    const { createSession: mk, archiveSession, getSessionRecord, pruneArchivedSessions } = await import("../agent/session.js");

    const old = mk({ channel: "t", workspacePath: "/workspace" });
    archiveSession(old.id); // archivedAt = now (fake)

    vi.setSystemTime(new Date("2026-06-18T02:00:00Z")); // +2h
    const recentArchived = mk({ channel: "t", workspacePath: "/workspace" });
    archiveSession(recentArchived.id); // archivedAt = +2h
    const active = mk({ channel: "t", workspacePath: "/workspace" }); // never archived

    // TTL = 1h: the first session (archived 2h ago) is stale; the others are not.
    const pruned = pruneArchivedSessions(60 * 60 * 1000);

    expect(pruned).toBe(1);
    expect(getSessionRecord(old.id)).toBeUndefined();          // pruned
    expect(getSessionRecord(recentArchived.id)).toBeDefined(); // too recent — kept
    expect(getSessionRecord(active.id)).toBeDefined();         // active — never pruned
  });

  it("a non-positive TTL disables pruning", async () => {
    const { createSession: mk, archiveSession, pruneArchivedSessions } = await import("../agent/session.js");
    const s = mk({ channel: "t", workspacePath: "/workspace" });
    archiveSession(s.id);
    expect(pruneArchivedSessions(0)).toBe(0);
  });

  it("keeps IDLE-archived user chats on the long idle-retention, not the short ephemera TTL", async () => {
    // Regression: idle-archived conversations were reclaimed on the 1h TTL, so a chat
    // merely idle for a day was permanently deleted an hour later. Idle archives now use
    // a separate retention (default 0 = keep forever); ephemeral/manual archives still
    // age out on ttlMs.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-18T00:00:00Z"));
    const { createSession: mk, archiveSession, getSessionRecord, pruneArchivedSessions, resetSessionsForTests: reset } = await import("../agent/session.js");
    reset();

    const idleChat = mk({ channel: "webchat", workspacePath: "/workspace" });
    archiveSession(idleChat.id, "idle");           // a real conversation that went idle
    const ephemeral = mk({ channel: "scene", workspacePath: "/workspace" });
    archiveSession(ephemeral.id);                  // default "manual" — worker ephemera

    vi.setSystemTime(new Date("2026-06-20T00:00:00Z")); // +48h

    // Short ttl reclaims the ephemeral archive; the idle chat survives (idleRetention 0).
    pruneArchivedSessions(60 * 60 * 1000, 0);
    expect(getSessionRecord(ephemeral.id)).toBeUndefined(); // ephemeral pruned on ttl
    expect(getSessionRecord(idleChat.id)).toBeDefined();    // idle chat kept (retention 0)

    // A positive idle-retention (24h) finally reclaims the 48h-idle chat.
    pruneArchivedSessions(60 * 60 * 1000, 24 * 60 * 60 * 1000);
    expect(getSessionRecord(idleChat.id)).toBeUndefined();
  });
});
describe("archiveIdleSessions — reclaim abandoned active sessions", () => {
  afterEach(() => { resetSessionsForTests(); });

  it("archives sessions idle past the window, leaves fresh ones, and is disable-able", () => {
    resetSessionsForTests();
    const idle = createSession({
      channel: "webchat", workspacePath: "/workspace", systemPrompt: "t",
      updatedAt: new Date(Date.now() - 10 * 3_600_000), // 10h ago
    });
    const fresh = createSession({ channel: "webchat", workspacePath: "/workspace", systemPrompt: "t" });
    expect(idle.isArchived()).toBe(false);

    const archived = archiveIdleSessions(3_600_000); // 1h idle window
    expect(archived).toBe(1);
    expect(idle.isArchived()).toBe(true);   // idle → archived (pruner can now reclaim it)
    expect(fresh.isArchived()).toBe(false); // recent activity → left alone

    // Already-archived sessions aren't re-counted, and a non-positive window is a no-op.
    expect(archiveIdleSessions(3_600_000)).toBe(0);
    expect(archiveIdleSessions(0)).toBe(0);
  });
});
