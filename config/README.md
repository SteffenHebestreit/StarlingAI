# StarlingAI — Infrastructure Config

This directory holds the **user-managed** configuration that defines how StarlingAI connects to providers, channels, tooling and external services. The agent swarm **cannot** modify files in this directory.

## Structure

| Folder | What it configures |
|---|---|
| `providers/` | Model backends — LM Studio, Ollama, Anthropic, OpenAI-compatible |
| `gateway/` | Gateway port / bind, auth, guardrails, sandbox policy, orchestration |
| `channels/` | Messaging — webchat, Telegram, Slack, Discord, WhatsApp, Email, Signal |
| `mail/` | Mail-service account credentials (`accounts.json`; see `accounts.example.json`) |
| `multimodal/` | File handling, STT, TTS, image generation service URLs |
| `integrations/` | n8n, webhooks, sites, approval channels, A2A federation |
| `tooling/` | Retrieval, computer-use adapters, **infrastructure** (Proxmox / Terraform / Ansible / SSH targets), pentest scope, MCP servers, skill library |

> Infrastructure targets are the `infrastructure` **key** inside `tooling/10-platform.jsonc` — there is no `config/infrastructure/` folder.

## Settings of one installation

Files named `*.local.jsonc` are ignored by git and merged after the shipped file they stand beside, so a change of your own survives every update. `workspace/zz-own.local.jsonc` is read last of all and is the place for whatever you change by hand; `workspace/agents/01-setup.local.jsonc` is written by setup, with the models your server has. The build merges keys, but takes a list from the later file as a whole. Never edit `starlingai.json`: the build writes it.

## Skill Library & Tool Pipeline

Two feature sections control the self-improving procedural-memory layer. Both can be edited in the dashboard under **Settings → Agents → Skill Library & Automation**, or in config:

```jsonc
{
  // Procedural memory: swarm-authored, self-improving SKILL.md procedures.
  "skillLibrary": {
    "enabled": true,            // retrieve + inject "Learned Procedures" at planning time
    "autoAuthor": true,         // distill skill drafts from successful multi-step turns
    "minStepsToAuthor": 3,      // min delegations in a turn before auto-authoring
    "maxInjected": 3,           // max skills injected into the planner prompt per turn
    "retireBelowSuccessRate": 0.34, // archive skills below this success rate…
    "retireMinUses": 5,         // …once they have at least this many recorded uses
    "autoPromoteToScene": true, // promote consistently reliable skills to workflow scenes
    "outcomeEvidence": "substantive" // "verified": only turns a QA verdict judged count (needs orchestration.qaDeliveryLoop)
  },
  // Batched, guarded tool execution.
  "toolPipeline": {
    "enabled": true,            // allow run_tool_pipeline for agents granted the tool
    "maxSteps": 8,              // max steps in one pipeline
    "maxTemplateOutputChars": 4000 // cap on a prior step's output substituted into later args
  }
}
```

Skills are workspace-scoped under `skills/<slug>/SKILL.md` in the workspace's state directory: `.starlingai/` of the shared root (gitignored), and `.starlingai/users/<segment>/` of the shared root for an account's own root, outside the directory its sandboxes are handed. Authoring is automatic via the distiller, and any agent granted `record_skill` can author explicitly; recall/curation tools (`search_skills`, `search_sessions`, `curate_memory`) and `run_tool_pipeline` are granted per-agent in `workspace/agents/`. Every pipeline step still passes the normal tier + approval checks **and** is restricted to the calling agent's own tool allowlist.

## Main-Assistant Routing

```jsonc
{
  "agents": {
    "mainAssistant": {
      "toolMode": "orchestration_only", // hybrid | orchestration_only | delegate_only
      "trustModelRouting": true,         // see below
      "defaultLanguage": "German"        // reply language of last resort, see below
    }
  }
}
```

- **`defaultLanguage`** (default `"German"`) — the last step of the reply-language rule (`agent/reply-language.ts`). A reply is written in the language the user asked for (in the message, or as a standing instruction earlier in the conversation or in their durable facts), otherwise in the language of their latest message; a message with no language of its own ("hi", "ok", an emoji) keeps the conversation's language. Only a conversation that has none yet falls back to this value, and the model is told it only on a turn whose message has no language of its own: named on every turn, it pulled English questions into German. Definitions, tool descriptions and agent prompts stay English either way.
- **`trustModelRouting`** (default `true`) — trusts the model's own decision to answer a turn directly; set `false` to force delegation whenever a turn is flagged freshness-sensitive. The flag is wired and tested at the runtime enforcement site (`agent/turn-setup.ts`), but the production intent classifier does not currently emit `freshnessSensitive=true` (its routing keyword tables were removed), so flipping this flag has no production effect until the classifier emits that signal — tracked in dev-plan `QPR-003`.
- Regardless of this flag, a turn **never ends empty**: if the model is nudged to delegate but still answers directly, its draft is released (after the security output scan + redactor) rather than being blocked.
- **`customInstructions`** and **`customInstructionSections`** — text for the orchestrator's prompt, under its "## Main Assistant Custom Instructions" heading: `customInstructions` (one string, at most 16000 characters), then every section that is on, a blank line between, sorted by id. `customInstructionSections` is an object of `{ "text": "…" }` keyed by id, so a later shard adds a section or gives an id a new text, `configRemovals` drops one (`agents.mainAssistant.customInstructionSections.<id>`), and an empty text turns one off. The ids, the limits and what a text may not hold (a Markdown heading line, the prompt's split markers) are in [forking.md](../docs/forking.md#5-add-workspace-content).

## Deployment Mode

```jsonc
{
  "deployment": {
    "mode": "single_process" // single_process | trusted_cluster | untrusted_multi_tenant
  }
}
```

- **`single_process`** (default) permits the existing local/in-memory coordination fallbacks for one operator or development.
- **`trusted_cluster`** requires reachable Redis and PostgreSQL at `/readyz`; the gateway reports `503` instead of silently coordinating through one process.
- **`untrusted_multi_tenant`** adds mandatory dashboard/API authentication to the clustered requirements.
- The unauthenticated `/readyz` response exposes dependency state, not connection strings, model IDs, or credentials.

## Context Injection

```jsonc
{ "agents": { "performance": { "leanContextInjection": true, "taskConditionalPrompt": true } } }
```

- **`leanContextInjection`** (default `true`) — the per-turn memory / user-model / skill / flow / trajectory blocks are **not** pushed into the system prompt. Instead a one-line digest tells the model to pull what it needs on demand via the `recall_context` tool. This keeps the prompt lean and skips the retrieval latency on turns that don't need that context. Validated against qwen3.6-35b (routing unchanged vs. always-on injection; the model calls `recall_context` before delegating). Set `false` to restore the always-on blocks.
- **`taskConditionalPrompt`** (default `false`) — when `true`, the always-on intent-routing rules (computer-use / server-ops / pentest-methodology / swarm-maintenance) are dropped from the static base prompt. The per-turn classifier already injects richer, more specific guidance for each of those intents only when it fires, so the always-on copies are redundant. Trims the base template; relies on the classifier catching the intent, so A/B with `pnpm agents:evaluate` before enabling.
- Every turn emits a `prompt_section_sizes` audit event (per-section char counts: base, memory, skill, user-model, flow, trajectory, digest) so you can measure exactly what dominates the prompt before and after enabling lean mode.

## How it works

The config loader reads `.json` and `.jsonc` files recursively in **lexicographic** path order, then deep-merges them. Prefix filenames with numbers (e.g. `10-`, `20-`) to control merge order. Objects merge key by key; a list or a string from a later file replaces the earlier one whole, which is why settings that several files add to (`customInstructionSections`, `enforcementHooks`) are objects keyed by id.

After loading `config/`, the loader merges in `workspace/` (agent-mutable zone) on top, then applies `workspace/runtime/runtime.overrides.json` as the final overlay.

Run `pnpm sai config build` to compile everything into the root `starlingai.json` artifact that Docker mounts. That build is the file's only writer: a gateway or script that loads `config/` + `workspace/` reads the shards themselves and never writes `starlingai.json` back, so the file changes only when you rebuild.

The repository root should stay limited to entrypoints, compose files, core docs, and compiled artifacts. Helper scripts belong under `scripts/` or `scripts/devtools/`, and generated reports belong under `artifacts/`.

## Gateway Reverse Proxy Note

When the dashboard calls the gateway from a different browser origin, add that dashboard origin under `gateway.corsAllowedOrigins` in `config/gateway/*.jsonc`. The origin from `gateway.publicUrl` is also accepted automatically.
