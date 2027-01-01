# Architecture & Design Philosophy

<p align="center">
    <img src="../assets/brand/swarmLogo.svg" alt="StarlingAI logo" width="180" />
</p>

StarlingAI is a general-purpose AI agent swarm built around four principles borrowed from the murmuration of starlings, extended with an explicit security contract. The system is designed to tackle any task domain by dynamically composing the right specialist agents — not by building one-off pipelines for specific workflows.

Recurring task shapes can also be encoded as reusable scenes and jobs in the workflow catalog, discovered with `search_workflows`, and executed inline with `run_workflow` before the swarm invents a fresh coordinator plan.

This document explains how the system implements each swarm principle at the code level, describes the full runtime architecture, and maps the flow from user message to final response.

See also: [Security Model](security.md) · [Tool Tiers & Guardrails](tool-tiers.md) · [Workspace Layout](../workspace/README.md)

---

## From Starling Swarm to Software Architecture

The starling murmuration (*Sternschnuppen-Schwarm*) is a self-organizing system where thousands of birds move as one fluid shape without any conductor or central plan. Each bird follows three simple local rules — avoid collision, match speed, stay close — reacting only to its 6–7 nearest neighbors. From these rules alone, complex emergent behavior arises that is more robust and adaptive than any centrally planned formation.

Most agent systems get this backwards: they build a central executor that scripts every step, performs every action, and fails completely when one step breaks. StarlingAI instead uses a thin orchestrator, focused specialists, and guarded runtime primitives. Coordination is explicit, but execution knowledge and work remain distributed.

---

## Engineering North Star: Quality, Performance, Robustness

StarlingAI optimizes three coupled outcomes. Guarded autonomy is the invariant around all three, not a fourth metric that can be traded away.

| Contract | Definition | Existing mechanisms | Target mechanisms | Primary measures |
| --- | --- | --- | --- | --- |
| **Quality** | The result is correct, complete, grounded, and appropriate for the user's actual ask. A claimed artifact or verification can be inspected. | Structured plans and acceptance criteria, risk-gated QA, artifact completion guards, shared findings, reviewer agents, pass^k harness | Strict tri-state QA, claim/evidence receipts, deterministic artifact probes, mission-level release suite | pass^k, criteria coverage, grounded-claim precision, artifact verification rate |
| **Performance** | Reach the quality contract with the least useful model, prompt, tool, wall-clock, and compute work. | Bounded fan-out, routing model tier, prompt cache, lean context injection, tool-result shaping, workflow reuse, tool pipelines | Atomic mission budgets, provider/GPU capacity broker, fair admission, critical-path scheduling | time to useful result, model calls, tokens, weighted GPU seconds, queue p95 |
| **Robustness** | Preserve useful progress across partial results, timeouts, crashes, restarts, and worker loss without repeating completed or side-effectful work. | Fallback agents, circuit breakers, container heartbeats, partial-result recovery, durable sessions/jobs, Warden alerts | Renewable fenced leases, acknowledged messages, durable mission events, idempotent effects, cross-process cancellation | duplicate executions, lost messages, resume success, recovery time, effect replay violations |
| **Guarded autonomy** | Every capability and external effect stays within explicit identity, data, tool, approval, and audit policy. | Tool allowlists and tiers, approvals, workspace guards, secret-safe tools, redaction, sandboxed execution, Docker socket proxy | Effect contracts, scoped standing grants, plugin isolation, complete tenant graph policy | unauthorized effects, secret leaks, policy denials, isolation failures |

The decision hierarchy is:

1. **Security and explicit authorization are invariants.** No quality, speed, or recovery feature may bypass them.
2. **Quality defines done.** A fast or resilient result that is wrong, incomplete, or falsely verified is a failed mission.
3. **Robustness preserves the path to done.** Recovery retains evidence and artifacts, but stays bounded and never blindly repeats an external effect.
4. **Performance minimizes the cost of reaching done.** Parallelism, caching, smaller models, and prompt reduction are optimizations only when the quality and robustness floors hold.

### Architectural invariants

- **Thin coordination, focused execution.** The orchestrator decomposes, routes, and synthesizes; specialists own scoped work; the runtime owns enforcement.
- **A mission starts with a contract.** Objective, acceptance criteria, stop conditions, budget, allowed effects, and evidence expectations must be representable as data rather than prompt prose alone.
- **Observation outranks narration.** A model saying that work passed is not a receipt. Tests, probes, source excerpts, artifact hashes, and effect records are receipts.
- **Progress is durable before it is advertised.** Claiming, messaging, completion, and cancellation must survive process failure before clustered execution is called robust.
- **Parallelism is admitted, not merely requested.** Independent work may fan out only within provider, GPU, tenant, and mission capacity.
- **Effects are idempotent or explicitly unresolved.** Retries carry idempotency keys and fencing; an ambiguous external outcome stops for reconciliation.
- **Partial failure is a first-class result.** Useful evidence is delivered with clear gaps; the system never fills missing work from model memory and calls it complete.
- **Learning requires a counterfactual.** Skills, routes, prompts, and agents earn promotion through holdouts or canaries, not success correlation alone.
- **Capabilities replace recovery scaffolding.** Incident-specific prompt rules are temporary. Once an enforceable capability closes the gap, activation metrics justify removing the rule.

### Quality-performance-robustness loop

```mermaid
flowchart LR
    U[User request or trigger] --> C[Mission contract]
    C --> A[Capacity and budget admission]
    A --> W[Leased specialist work]
    W --> E[Evidence, artifacts, effect receipts]
    E --> Q[Evidence-backed quality gate]
    Q -->|verified| D[Deliver]
    Q -->|repairable| W
    Q -->|blocked or budget exhausted| P[Honest partial result]
    D --> O[Telemetry and evaluation]
    P --> O
    O --> L[Shadow, holdout, canary learning]
    L --> C
```

The current runtime implements many boxes in this loop; mission-wide durability, hard budgets, evidence receipts, and cross-process control were built out through the R0–R5 agent-swarm development program (completed 2026-07-17) and now run in shadow/enforce stages behind their config flags.

---

## The Schwarm Principles

### 1. Lokale Regeln statt zentraler Steuerung (Local Rules, No Central Controller)

In a starling murmuration each bird follows local rules rather than one bird performing every movement. StarlingAI applies the same separation: an orchestrator may hold the mission objective and an explicit dependency graph, but it does not implement every specialist's work. It emits guarded tool calls; each sub-agent receives a scoped prompt, tool set, and context. Local results return through the tool boundary, while federation and public A2A handle remote agent interoperability. Agent-to-agent evidence and messages use runtime-owned memory and bus primitives rather than an ungoverned side channel.

This applies to any task domain — whether the swarm is analyzing market data, writing code, orchestrating browser automation, or managing communications:

At the code level this means:
- The orchestrator model runs in `packages/core/src/agent/` and communicates with sub-agents exclusively via `delegate_to_agent` / `parallel_delegate` tool calls.
- Reusable scenes and jobs act as local rules too: the orchestrator can search the workflow catalog with `search_workflows` and execute a matched reusable flow with `run_workflow` instead of rebuilding the same plan turn after turn.
- Sub-agents are isolated at the tool and session boundary. Delegation flows through orchestrator tools; shared evidence, typed messages, and lifecycle events flow through runtime-owned coordination primitives. Sub-agents default to containers, with explicit trusted-agent opt-outs.
- Config hot-reload updates local rule sets (system prompts, model parameters, tool policies) without restarting the cluster.
- Heuristic routing now separates headless server administration from desktop automation: SSH, Docker, `systemctl`, `journalctl`, and log-triage requests prefer `shell_agent` or `ops_triage`, while desktop/UI work still prefers `computer_use_agent`. A command on a computer the person linked with the desktop app is `computer_use_agent`'s too: the orchestrator is told the names of these computers.
- The swarm bus (`swarm/bus.ts`) extends local-rule coordination to an event-driven pub/sub layer: agents emit `task_announced` events and peers respond with ranked `task_bid` offers, enabling autonomous peer discovery without a central planner.
- A default tool registry (`agent/default-tools.ts`) defines canonical direct and orchestration tool sets, so each role follows a consistent local ruleset without relying on a full tool-catalog dump.

**Current status:** Implemented. The orchestrator composes specialists without scripting their internals. Autonomous bidding via the swarm bus is active.

### 2. Emergenz (The Whole Is More Than the Sum of Its Parts)

Complex capabilities emerge from the interaction of simple agents. A user asks for a source-backed paper on a technical topic — the orchestrator does not need a hard-coded handler for this. It can first reuse a matching workflow such as `protocol_comparison_paper` or `source_grounded_paper_packet` via the workflow catalog, and if no reusable fit exists it can still chain `researcher` → `paper_author` → `source_verifier` dynamically using the hybrid routing layer. The same mechanism works for any domain: financial analysis, content creation, DevOps automation, data processing, or multimodal workflows involving PDFs, audio, and images.

This emergence is observable and increasingly reproducible: delegations emit audit, usage, routing, and tracing data. Outcome-weighted routing can use prior performance as one signal, while the target learning loop adds holdouts and canaries so promotion measures causal lift rather than easy-task correlation.

When ephemeral generation is enabled and no registered agent matches a task strongly enough, the **emergent architect fallback** can activate: if the best routed or bid specialist scores below the configured skill-match threshold, the built-in architect designs a purpose-built temporary agent (one call to the default model; `agents.ephemeralGeneration.architectAgentName` can name a catalog agent to do it instead). The catalog is where a deployment starts, not what it is limited to: with no agent defined at all, every task gets a temporary agent until some prove themselves. Repeatedly successful configurations can be promoted to `.starlingai/promoted_agents.json`; the target architecture requires holdout evidence and canary rollout before broad trust.

The collective memory layer (`swarm/memory.ts`) gives agents a shared knowledge pool backed by Redis Hash/List structures with embedding-backed semantic lookup (`write_shared_fact`, `read_shared_facts`, `share_finding`), so discoveries made by one agent in a session are available to all peers.

**Current status:** Implemented but activation-dependent. Parallel delegation, task graphs, outcome-informed routing, collective memory, and the optional ephemeral/promotion path exist. Durable mission control and causal promotion gates remain planned work.

### 3. Robustheit durch Redundanz (Robustness Through Redundancy)

If a sub-agent times out or errors, the orchestrator can use a bounded fallback or synthesize from useful partial evidence. One agent failure does not have to terminate the session, but recovery is never assumed successful. The `ops_triage` agent can diagnose provider, gateway, channel, and service health, then act only within its tool and approval policy.

At the infrastructure level:
- Docker Compose restarts failed service containers automatically.
- Outbound channel messages use `deliverWithRetry` across all five channels with exponential-backoff and fall back to the dead-letter queue. Per-channel latency percentiles (p50/p95/p99) and SLO pass rates are tracked in the channel registry.
- Container heartbeats run on a 15-second interval with a 45-second watchdog. Containers that miss the deadline receive SIGTERM followed by SIGKILL. OOM events are detected and partial results are recovered where possible.
- Chat sessions are durable and resumable until explicitly archived or deleted; durable state such as scene jobs, credentials, stored scenes, channel overrides, and audit logs persists separately, with Postgres used for scene jobs when `DATABASE_URL` is configured.
- Fallback routing exhausts explicit candidates, then auto-routes using semantic search for general-purpose coverage. A circuit breaker triggers when an agent exceeds a 60% failure rate and leaves it out until five minutes after its last failure. A run that could not reach its machine (a computer that is switched off) does not count.
- Per-agent `turnTimeoutMs` overrides and a rate-adaptive timeout derived from outcome history prevent slow agents from blocking the swarm.

**Current status:** Layered fault tolerance is implemented. Cluster-wide robustness is not yet a hard guarantee: task leases are now scoped, heartbeat-renewed, and fenced, but they lack two-process/chaos acceptance tests and result-following (DST-103); direct agent-message consume is not acknowledged, task-graph durability is optional, and Warden cancellation/concurrency state is process-local. These are the first distributed-correctness milestones in the development plan.

### 3.5. Begrenzte Selbstverbesserung (Bounded Self-Improvement)

The swarm is designed to learn and improve from outcomes, but only within bounded non-crucial surfaces. In practice this means StarlingAI may refine its managed prompts, update user or workflow memory, create new sub-agents, improve existing sub-agents, and adjust approved tool assignments for those agents when the change stays inside the platform's declared security envelope.

This does not override the earlier principles; it extends them. Self-improvement strengthens local rules, specialist matching, and long-term operator fit, but it must never replace the guarded contract with unconstrained autonomy. The swarm is allowed to tune itself only insofar as it remains faithful to the README philosophy and the compile-time/runtime controls that enforce it.

The hard boundary is secrets and privilege escalation. Stored credentials must never be read into model context or exposed as plain text to an agent. They may only be consumed through dedicated secret-handling tools such as `site_fill_credentials` and `computer_type_credential`, under approval and audit. The same rule applies to sandboxing, tool tiers, approval gates, and host access: self-improvement may optimize behavior, but it may not weaken the controls.

**Current status:** Partially implemented and intentionally guarded. Flow memory, proposal-based config changes, prompt refinement, agent evolution, and the **procedural Skill Library** (below) exist; privileged boundaries still remain outside autonomous control.

#### Validated before trusted activation

Each self-authored artifact type has a validation path before it should be trusted. The strength of that gate differs today, so validation status must remain visible:

- **New tools** go through the `tool_developer` pipeline: `tool_dev_start` validates the code structure, `tool_dev_test` runs the implementation against ≥2 cases in the Docker sandbox, and `tool_dev_submit` is hard-gated on all tests passing plus human approval before the tool deploys as `selfdev__<name>`.
- **New or edited scenes, jobs, and sub-agent definitions** authored through the swarm tools go through `swarm_validate` (`config/validate-workspace.ts`): it re-reads the `config/` + `workspace/` shards, checks syntax and schema, and validates references such as scenes → agents, jobs → scenes, and agents → tools. What works and may still not do what was meant comes back as a warning: an approval gate or approval channel that names nothing, a cron trigger without a time zone, a placeholder no run can fill. Manual edits must run the same validation and config build explicitly.
- **New skills** start as drafts and can graduate after successful use. Holdout measurement exists but defaults off, so raw success currently does not prove causal lift; the target gate requires a minimum sample, a control cohort, and rollback metadata before automatic scene promotion.

#### Procedural memory: the self-authoring Skill Library

The clearest realization of bounded self-improvement is the **Skill Library** (`packages/core/src/skills/`). A *skill* is a named, versioned **procedure** — how to accomplish a recurring task — stored as a portable `SKILL.md` (YAML frontmatter + Markdown body) under `skills/<slug>/` in the workspace's state directory: `<shared>/.starlingai/` for the shared root, and `<shared>/.starlingai/users/<seg>/` for an account's own root, which keeps no gateway state inside the directory its sandboxes are handed (`tools/workspace-state.ts`). Skills are pure guidance: no code, no credentials, no privilege. They cannot grant tools or alter tiers — the guardrail stack still governs every tool a skill suggests — which is exactly why they are a safe autonomous surface.

The loop is: author skills from experience, then improve them during use.

- **Author from experience** — after a successful multi-step turn, `skills/distiller.ts` distills a generalized `SKILL.md` draft from the trajectory (which agents ran, which tools, the evidence). The draft must cite the steps of the run it rests on and rate its confidence; one that cites none, or rates itself low, is declined, and skipping is the expected answer. Gated by `skillLibrary.autoAuthor`; deduped against existing skills. Agents can also author explicitly via `record_skill`.
- **Retrieve at planning time** — `skills/service.ts` ranks skills (keyword + embedding + a success-rate boost) and injects the top matches as a bounded, droppable **"Learned Procedures"** block, so the planner reuses a known-good approach before inventing one. `search_skills` fetches full bodies on demand.
- **Improve during use** — every injected skill's outcome is recorded; drafts graduate to `active` on first success. The outcome is the turn scorecard's `learningOutcome`, never the answer's wording: a success on a QA verdict that passed with cited evidence, a failure on any defect the turn recorded, and under `skillLibrary.outcomeEvidence: "verified"` a turn nothing judged does not count. A turn that ended early (the loop brake, a relayed deliverable) counts the same way; one that ended on a model error or an abort does not. With `skillLibrary.userCorrectionSignal`, the person's next message is judged beside the new turn: when it says the previous answer was wrong, missed the request or did not work, that turn's recorded successes become failures. The periodic `skills/driver.ts` retires low performers, archives near-duplicates, and **promotes** consistently reliable skills into first-class reusable scenes in the workflow catalog.
- **Guarded** — credential-shaped content is rejected on write; the Warden detects `skill_authoring_flood`; every step emits audit events (`skill_authored`, `skill_distilled`, `skill_retired`, `skill_promoted_to_scene`).

This sits beside the existing reuse layers — scenes/jobs are *human-authored* workflows; promoted agents are *auto-authored agents*; the Skill Library is *auto-authored procedures*.

#### Cross-session recall and user modeling

Two further memory upgrades round out the loop:

- **Session Intelligence** (`agent/session-search.ts`, tool `search_sessions`) — keyword/FTS search over past conversations with optional LLM summarization, so the swarm can recall prior work without rehydrating whole transcripts into context.
- **Dialectic user model** (`user-model/service.ts`, tools `user_model_view` / `user_model_update`) — an evolving, *reasoned* profile of the user (goals, expertise, working style, communication preferences, and open questions it is still verifying), injected as a small bounded block and distinct from both the assistant personality and discrete memory facts.
- **Memory steward** (`memory/steward.ts`, tool `curate_memory`) — reasoned, surfaceable memory curation: a report of duplicate clusters and stale notes plus a one-line nudge, with consolidation applied only on request.

All three guidance blocks (Learned Procedures, User Model, and the existing memory/flow blocks) are injected only on the first iteration, only when populated, are size-bounded, and are dropped first under prompt-budget pressure — so cross-session intelligence never crowds out the working prompt.

#### Batched execution: the tool pipeline

`run_tool_pipeline` (`tools/tool-pipeline.ts`) reduces the per-step context overhead of long observe→decide→call loops: the planner submits an ordered list of tool calls in one turn, and a later step can consume an earlier step's result via `{{steps.<id>.output}}` templating. It executes nothing itself — every step is dispatched through the same `executeTool` path, so each sub-call keeps its tier check, per-call approval gate, sandbox requirement, and audit span. Delegation and workflow tools are blocked as steps to prevent fan-out amplification and recursion. Because it amplifies one model action into several, it is opt-in (`toolPipeline.enabled`, default off) and not granted to any agent by default.

### 4. Guarded (The Watched Swarm)

Every registered tool invocation passes through the guarded execution path before it can affect the outside world. Tool calls are classified into five tiers at compile time, with per-tool and per-scene approval policy. Shell commands always run inside a Docker sandbox, never on the host. Tool and final outputs are scanned for secrets. Trusted extension/plugin module initialization is a separate code-trust boundary; isolating third-party plugins is priority hardening work.

The **Warden agent** (`agent/warden.ts`) subscribes to the live audit stream and detects erratic behavior: `tool_storm`, `repeated_failures`, `tool_escape_attempt`, `rate_limit_flood`, `turn_slo_breach`, and infrastructure failures such as `docker_daemon_unreachable`. It can intervene in work owned by its process, revoke computer-session auto-approval, reinforce circuit breakers, and escalate to an operator. Per-agent and global concurrency semaphores provide FIFO backpressure inside one process; the target capacity broker makes those limits provider-aware and cross-process.

The **human-in-the-loop approval system** (`approval/`) adds oversight beyond guardrails and the Warden. Compile-time tool policy and per-scene `humanInLoopSteps` gate selected calls or delegation chains through Slack Block Kit, outbound webhook, synchronous webhook, or WebSocket response. In a chat the request belongs to the turn and not to the socket its message came over (`gateway/turn-prompts.ts`): any page of that person shows and answers it, also after a reload. Not every Tier-2 interaction requires per-call approval; effect contracts in the target architecture make approval depend on the resolved destination and business effect rather than a tool name alone.

**Intervention diagnostics** (`agent/interventions.ts`) classify every tool-call intervention into one of nine categories and stream the result to the WebSocket as an `intervention` event, giving operators a real-time feed of why the guardrail stack intervened.

The "Guarded" in StarlingAI reflects a fundamental constraint: agents in a starling murmuration are free to move, but StarlingAI agents operate within strict security boundaries. Speed and autonomy never come at the cost of control. This security contract applies regardless of what task domain the swarm is working in.

**Current sandbox scope — important clarification:** Sandboxing applies to self-sandboxing execution tools and, by default, to sub-agent processes. `shell_exec`, `run_script`, tests, git execution, and `selfdev__*` tools run inside dedicated Docker sandboxes with dropped capabilities, a read-only root, and bounded resources. Sub-agents default to isolated containers unless their catalog entry explicitly sets `container.disabled: true`. Container network is `none` for ordinary workers and `bridge` for roles that require external access. The global default is `agents.defaultContainerized: true`; the product-specific environment prefix can override it for tests or deliberate legacy operation.

**Current status:** Implemented. Four-layer guardrails, hard-coded tool tiers, Docker sandboxing for tool execution, AES-256-GCM credential store, comprehensive audit trail, active Warden agent, human-in-the-loop approval gates, and intervention diagnostics are all operational. Container isolation now defaults to an opt-out model (see the Implementation Status table below).

See [Tool Tiers & Guardrails](tool-tiers.md) and [Security Model](security.md) for the full specification.

---

## Implementation Status

The current `v0.45.8` codebase implements the swarm vision through **Stage 13** (procedural skill library), layering federated swarms (Stage 11) and open interoperability (Stage 12) on top of the Stage 1–9 foundation. The table distinguishes an available capability from a distributed or release-grade guarantee.

| Feature | Stage | Status | Notes |
|---|---|---|---|
| **Sub-agent routing & parallel delegation** | 1 | Implemented | Task graphs, four-layer guardrails, Docker sandbox (shell tools + opt-in/opt-out container model), outcome tracking, audit trail, hot-reload config |
| **Decision-flow controls** | 1 | Implemented | First-class turn plan (`record_plan`), `maxDelegationDepth` + nested-slice collapse bound the fan-out, risk-gated auto-verify QA, and optional plan-approval pause — all soft/flag-gated under `orchestration.*` (`agent/turn-plan.ts`) |
| **Swarm bus** | 2 | Implemented | Redis Pub/Sub with in-process EventEmitter fallback (`swarm/bus.ts`) |
| **Distributed task locks** | 2 | Partial; hardening planned | Leases are scoped (tenant/user/workspace/session/signature-hashed key), heartbeat-renewed, fenced with monotonic tokens, and acquired before `task_claimed`; a contended task is not executed. Still Partial: two-process/chaos acceptance tests and result-following (DST-103) are pending, so a contender skips the task instead of receiving the winner's result. |
| **Container heartbeat protocol** | 2 | Implemented | 15s interval, 45s watchdog, SIGTERM→SIGKILL, OOM detection, partial result recovery |
| **Emergent architect fallback** | 2 | Implemented | The built-in architect (or a configured catalog agent) designs ephemeral agents when no catalog match clears the skill threshold |
| **Auto-promotion** | 2 | Implemented | Successful ephemeral agents promoted to `.starlingai/promoted_agents.json` |
| **Autonomous bidding** | 2 | Implemented | `task_announced` / `task_bid` events; every bidder ranks with the router (`resolveAgentRouting`), and a bid joins the queue only when its own score clears the skill threshold and its agent is not the caller or one already tried |
| **Warden agent** | 3 | Implemented per process | Detects tool storms, repeated failures, escape attempts, rate-limit floods, SLO breaches, and infrastructure faults; cross-process observation and cancellation remain planned. |
| **Swarm morphing** | 3 | Implemented per process | Per-agent and process-global concurrency semaphores with FIFO queuing and backpressure; provider-wide admission remains planned. |
| **Collective memory** | 3 | Implemented; data-plane hardening planned | Redis shared facts and partial results with semantic lookup exist; provenance, conflict handling, and acknowledged agent-message delivery remain planned. |
| **Adaptive routing** | 3 | Implemented | Circuit breaker (>60% failure rate), `allLowConfidence` flag, routing rationale output |
| **25+ specialist agents** | 4 | Implemented | Domain/capabilities/tags metadata, per-agent cost profiles in list_agents/search_agents |
| **Evaluation CI** | 4 | Deterministic CI implemented; live gate maturing | Typecheck, lint, unit/coverage, build, config, dependency, and secret gates run in CI. Live mission pass^k, artifact, side-effect, and chaos baselines are planned release gates. |
| **Channel hardening** | 5 | Implemented | WhatsApp signature verification, replay-window deduplication, `deliverWithRetry` for all 5 channels, p50/p95/p99 latency, SLO pass rate, Discord health check parity |
| **Turn performance metrics** | 6 | Implemented | `turn_performance` audit events with full `TurnPerformanceMetrics`; cold-start: `containerColdStartMs`, `containerBootstrapMs`, `containerRuntimeMs` |
| **Per-agent adaptive timeouts** | 6 | Implemented | `turnTimeoutMs` overrides + rate-adaptive timeout derived from outcome history |
| **Token-by-token streaming** | 6 | Implemented | True streaming via `provider.stream()`; embedding query cache for semantic routing |
| **Multimodal tools** | 7 | Implemented | `extract_file_content`, `transcribe_audio`, `synthesize_speech`, `list_tts_voices`, `analyze_image` |
| **Browser tools** | 7 | Implemented | `browser_navigate`, `browser_snapshot`, `browser_wait_for`, `browser_click`, `browser_type`, `browser_select_option`, `browser_screenshot` (Playwright MCP wrappers) |
| **Human-in-the-loop approvals** | 7 | Implemented | Slack Block Kit, outbound webhook, sync webhook; per-scene `humanInLoopSteps`; HTTP callback links with a confirmation page; WebSocket `approval.respond` RPC |
| **Intervention diagnostics** | 7 | Implemented | `classifyToolIntervention()` with 9 categories; streamed to WebSocket as `intervention` events |
| **Default tool registry** | 7 | Implemented | `ALWAYS_AVAILABLE_MAIN_TOOL_NAMES` (22) + `DIRECT_MAIN_TOOL_NAMES` (52) + `ORCHESTRATION_TOOL_NAMES` (13), in `agent/default-tools.ts` |
| **Standalone scene worker** | 7 | Implemented | `pnpm --filter @starlingai/core worker:scene` runs queued scene jobs outside the gateway process; set `SAI_DISABLE_EMBEDDED_SCENE_WORKER=1` on the gateway when splitting processes. It listens on no channel: the gateway answers what people write there, and a job sends its messages from the worker |
| **Container opt-out model** | 8 | Implemented (v0.3.2, default flipped post-v0.6.4) | `agents.defaultContainerized: true` global flag (set `STARLINGAI_DEFAULT_CONTAINERIZED=false` to opt out in tests) + per-agent `container.disabled: true` escape hatch; 26 of the 48 workspace-catalog agents are pre-opted-out |
| **Self-improvement audit trail** | 8 | Implemented (v0.3.2) | `config_proposal_created` / `config_proposal_applied` / `self_improvement_applied` audit events with full attribution (proposingAgent, targetAgent, changes); Warden detects proposal floods |
| **selfdev__ prefix guard** | 8 | Implemented (v0.3.2) | Dynamic tool validator rejects any tool definition whose name starts with `selfdev__` (prefix stacking attack blocked) |
| **Grounded chart and Mermaid artifacts** | 9.1 | Implemented (v0.4.1) | `generate_chart_html` can carry explicit source attachments; `generate_mermaid_diagram` produces previewable diagram artifacts end-to-end |
| **Browser-backed search and fetch fallback** | 9.1 | Implemented (v0.4.1) | Search can fall back through Playwright when SearXNG is unavailable; `web_fetch` prefers rendered HTML for JavaScript-heavy pages |
| **Session debug Markdown export** | 9.1 | Implemented (v0.4.1) | REST export combines transcript, raw history, and audit evidence for operator review |
| **Workflow catalog reuse** | 9.2 | Implemented | `search_workflows` and `run_workflow` let coordinators reuse scenes/jobs before inventing new orchestration for recurring packets |
| **Server-aware SSH and ops routing** | 9.2 | Implemented | Headless server tasks prefer `shell_agent` / `ops_triage`; `ssh_exec` can resolve configured `remote_ssh` nodes, including password-backed targets |
| **Markdown artifact previews + audit-only exports** | 9.2 | Implemented | Markdown artifacts render inline in chat; sessions can export focused audit-only Markdown alongside the full debug bundle |
| **Live shell preview and synthetic swarm status** | 9.2 | Implemented | The dashboard can surface shell/SSH activity and keep showing swarm progress from audit events even when explicit swarm-state updates lag |
| **Federated swarms** | 11 | Implemented | Cross-instance delegation over HMAC-signed, short-lived, peer-scoped JWTs; `traceparent` propagated across hops; federation cannot bypass local tool tiers or approval gates (`federation/index.ts`) |
| **Open interoperability** | 12 | Implemented | StarlingAI serves an MCP server (HTTP + stdio) exposing its tools, and ships a public A2A protocol (JSON-RPC 2.0 server + client with agent cards); peers and exposed servers are configurable at runtime with dashboard management (`mcp/`, `a2a/`) |
| **Procedural Skill Library** | 13 | Implemented | Portable `SKILL.md` skills; `search_skills` / `list_skills` / `record_skill`; bounded, droppable "Learned Procedures" injection; `skillLibrary` config block |
| **Autonomous skill authoring** | 13 | Implemented | `skills/distiller.ts` distills drafts from successful trajectories (gated by `skillLibrary.autoAuthor`), deduped; `skill_authored` / `skill_distilled` audit |
| **Skill self-improvement** | 13 | Implemented | Outcome-driven ranking, draft→active graduation, periodic `skills/driver.ts` retire/merge/promote-to-scene; Warden `skill_authoring_flood` |
| **Session Intelligence** | 13 | Implemented | `search_sessions` — keyword/FTS recall over past conversations with optional LLM summarization |
| **Dialectic user model** | 13 | Implemented | `user-model/service.ts` + `user_model_view` / `user_model_update`; bounded prompt injection distinct from personality and memory facts |
| **Memory steward** | 13 | Implemented | `curate_memory` — reasoned duplicate/stale report + nudge, consolidation on request |
| **Tool pipeline** | 13 | Implemented | `run_tool_pipeline` batches several tool calls in one turn via `{{steps.id.output}}` templating; each step dispatches through the guarded `executeTool` path **and is restricted to the calling agent's tool allowlist**; `toolPipeline.enabled` default on, granted to `data_analyst` |
| **Skill loop activation** | 13 | Implemented | `skillLibrary.autoAuthor` default on (drafts + dedupe + Warden guard); sub-agents receive Learned Procedures; catalog grants: `record_skill`/`search_skills`/`search_sessions` → `web_task_coordinator`, `curate_memory`/`search_sessions` → `ops_triage` |

**Cross-cutting platform capabilities** (not tied to a single stage):

- **Plugin SDK** — explicitly enabled, trusted third-party tool packages load from `~/.starlingai/plugins` at Tier 2 with tier-shadow rejection (`plugin/loader.ts`). They still execute in the gateway process until the planned isolated runner lands.
- **OpenTelemetry tracing** — spans for tool calls, sub-agents, and federation hops, exported over OTLP (`observability/tracing.ts`).
- **Cost governance** — token-usage aggregation with per-model pricing and budget thresholds, surfaced on a `/cost` dashboard (`observability/cost.ts`).
- **Runtime liveness monitors** — the gateway is a single Node event loop reaching a remote model over HTTP, so two passive monitors make "the gateway went unhealthy" measurable instead of guessed: an **event-loop lag monitor** (`observability/event-loop-monitor.ts`, libuv `monitorEventLoopDelay`) catches a genuinely blocked main thread, and a **provider activity monitor** (`observability/provider-activity-monitor.ts`) tracks each in-flight LLM call's token progress to tell *producing* from *still processing the prompt* from *stalled*. Both audit (`event_loop_lag`, `provider_stall`), feed `runSubsystemChecks`, and surface on `/readyz`.
- **Recovery-net metrics** — a passive audit-stream subscriber (`observability/recovery-metrics.ts`) counts which of the orchestration autopilots (source-sensitive rewrites, required-research reroutes, slice collapse, coordinator-recursion blocks, synthesis forcing, …) actually fire, exposed at `GET /api/observability/recovery-nets` — the evidence needed to retire dead scaffolding rather than accreting more of it.
- **Capability-over-nets discipline** — the standing triage rule for swarm failures. When an agent fails at something, the fix is almost never "try harder" or "add another guardrail": it is to ask *what capability is missing, and how do we make it both legible AND enforceable for the agent?* — then ship that capability (a tool, a skill, a readable view of runtime state — see Self-inspecting builds below) and, where a backstop was masking the gap, **retire the backstop** once the recovery-net metrics show it no longer firing. Nets are scaffolding, not architecture; every net is a TODO to build the missing capability. This keeps the swarm getting *more capable*, not just more constrained.
- **Self-inspecting builds** — a builder should not declare an app "done" off a successful `write_file`; it should *see it work*. After `backend_coder` launches an app with `serve_app`, it calls **`verify_app`** (`tools/serve-app.ts`): the gateway fetches the running app on its own docker network (no proxy/token), checks the HTTP status and that an expected content marker rendered, and scans the container logs for fatal runtime lines — returning PASS/FAIL with a concrete fix hint. On FAIL the agent fixes and re-verifies in a loop before reporting the URL. This makes the app's *runtime behavior* legible to the agent (the "give the agent a readable view of what it built" capability), so a long autonomous build is trustworthy rather than just longer; deeper visual/DOM checks layer on via `browser_navigate` + `browser_snapshot`.
- **Performance tuning for slow/local GPUs** — wall-time on a single remote model is dominated by prompt *prefill* and decode, which software can't parallelize, so the levers cut redundant prefill and round-trips: **`model.promptCache`** (opt-in) sends `extra_body.cache_prompt` so llama.cpp/LM Studio reuses the KV cache for the stable ~22 KB base prompt across iterations/turns — the largest single prefill saving; per-finding **distillation runs on the `routing` model tier** when one is configured (a small/fast model), keeping the downstream-context-shrink benefit at a lower per-call cost; `leanContextInjection` (default on) keeps the per-turn prompt lean. (Note: `taskConditionalPrompt` — trimming routing rules from the base — stays **off**: it was reverted after a live regression where the classifier missed untyped phrasings; `promptCache` addresses the same prefill cost without that risk.)
- **Multi-user authentication** — optional per-user username/password accounts gating the dashboard and API; disabled by default for backwards-compatible single-user setups (`gateway/auth.ts`).

---

## System Architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│  Clients                                                             │
│  Vue 3 Dashboard (WebSocket / SSE, audit export, shell preview)     │
│  ·  REST  ·  Message Channels                                       │
└────────────────────────┬────────────────────────────────────────────┘
                         │
┌────────────────────────▼────────────────────────────────────────────┐
│  Gateway  (packages/core/src/gateway/)                               │
│  Hono HTTP server                                                    │
│  ├─ WebSocket RPC     ws://host:8765/ws?token=<jwt>                 │
│  │    approval.respond  ·  intervention events  ·  audit stream     │
│  ├─ AG-UI SSE         POST /api/chat/stream                         │
│  ├─ REST API          /api/*                                         │
│  │    /api/multimodal/config  ·  /api/multimodal/status             │
│  │    /api/multimodal/file    ·  /api/multimodal/stt                │
│  │    /api/multimodal/tts     ·  /api/multimodal/voices             │
│  └─ A2A JSON-RPC      POST /a2a/agents/:name                        │
└────────────────────────┬────────────────────────────────────────────┘
                         │
┌────────────────────────▼────────────────────────────────────────────┐
│  Guardrails stack  (packages/core/src/guardrails/)                   │
│  Input scanner → Tool tier check → Rate limiter → Output scanner    │
│                          │ intervention event (9 categories)        │
└────────────────────────┬─┴───────────────────────────────────────── ┘
                         │
┌────────────────────────▼────────────────────────────────────────────┐
│  Approval gate  (packages/core/src/approval/)                        │
│  humanInLoopSteps check → Slack / outbound-webhook / sync-webhook   │
│  approval store  ·  two-click HTTP callback  ·  WS approval.respond │
└────────────────────────┬────────────────────────────────────────────┘
                         │
┌────────────────────────▼────────────────────────────────────────────┐
│  Orchestrator Agent  (packages/core/src/agent/)                      │
│  LLM: configurable model via LM Studio / Anthropic                  │
│  Tools: search_agents, search_workflows, run_workflow,              │
│         delegate_to_agent, parallel_delegate                        │
│         + configured tool mode and explicit allowlists              │
└────────┬───────────────┬──────────────────────────┬────────────────┘
         │               │ task_announced (bus)      │ parallel_delegate
         │         ┌─────▼──────────────────┐        │
         │         │  Swarm Bus             │        │
         │         │  (swarm/bus.ts)        │        │
         │         │  Redis Pub/Sub +       │        │
         │         │  EventEmitter fallback │        │
         │         │                        │        │
         │         │  task_announced        │        │
         │         │  task_bid              │        │
        │         │  task_claimed          │        │
         │         │  task_completed        │        │
         │         │  backpressure          │        │
         │         └─────┬──────────────────┘        │
         │               │                           │
┌────────▼───────────────▼───────────────────────────▼──────────────┐
│  Sub-Agent Runners                                                  │
│  ├─ Per-agent concurrency semaphore (swarm/concurrency.ts)         │
│  ├─ Scoped, fenced, renewable task lease (swarm/locks.ts)          │
│  ├─ Container runner with heartbeat (15s/45s watchdog)             │
│  └─ Ephemeral architect fallback → auto-promote to catalog         │
└────────┬───────────────────────────────────────────────────────────┘
         │
┌────────▼───────────────────────────────────────────────────────────┐
│  Warden  (agent/warden.ts)                                          │
│  Subscribes to live audit stream                                    │
│  Detects: tool_storm · repeated_failures · tool_escape_attempt     │
│           rate_limit_flood · turn_slo_breach                        │
│  Actions: alert · local intervention/abort · operator escalation   │
└────────┬───────────────────────────────────────────────────────────┘
         │
┌────────▼───────────────────────────────────────────────────────────┐
│  Collective Memory  (swarm/memory.ts)                               │
│  Redis Hash+List shared facts                                       │
│  Embedding-backed semantic lookup                                   │
│  Tools: write_shared_fact · read_shared_facts · share_finding      │
└────────┬───────────────────────────────────────────────────────────┘
         │
┌────────▼───────────────────────────────────────────────────────────┐
│  Providers  (packages/core/src/providers/)                          │
│  LM Studio / any OpenAI-compatible endpoint — primary (local)      │
│  Anthropic (anthropic.ts) — native Messages API; API key or Claude │
│    subscription OAuth (anthropic-oauth.ts: browser PKCE login,     │
│    encrypted+auto-refreshed token); "Local ⇄ Claude" preset switch │
│    swaps the whole swarm, local primary stays as fallback          │
│  provider.stream() — true token-by-token streaming                 │
│  embeddings.ts — semantic agent search index + query cache         │
└────────────────────────────────────────────────────────────────────┘
```

### Transport Layers

| Layer | Protocol | Path | Purpose |
|-------|----------|------|---------|
| WebSocket RPC | JSON over WS | `ws://host:8765/ws` | Interactive chat, durable session management, audit streaming, approval responses, intervention events |
| AG-UI SSE | Server-Sent Events | `POST /api/chat/stream` | Token-level streaming to the Vue dashboard |
| REST API | HTTP/JSON | `/api/*` | Programmatic control, health, metrics, multimodal file/STT/TTS endpoints |
| A2A JSON-RPC 2.0 | HTTP/JSON | `POST /a2a/agents/:name` | Agent-to-agent delegation |

---

## The Multi-Agent Loop

```
User message
    │
    ▼
[1] Gateway authenticates JWT, enforces IP rate limit, and restores durable session context when a sessionId is supplied
    │
    ▼
[2] Input guardrail scans for prompt injection
    │  → classifyToolIntervention() emits intervention event (9 categories)
    │
    ▼
[3] Approval gate checks humanInLoopSteps for this scene
    │  → if step is gated: notify operator via Slack / webhook
    │  → wait for approval.respond RPC or HTTP callback before proceeding
    │
    ▼
[4] Receptionist / orchestrator receives the request and bounded context
    │
    ▼
[5] Choose the smallest valid path
    │  → stable/trivial: answer directly
    │  → recurring shape: search_workflows / run_workflow
    │  → complex mission: record_plan with acceptance criteria
    │  → known atomic domain: delegate directly to the specialist
    │
    ▼
[6] When agent discovery is needed, the hybrid router scores candidates
    │  keyword score
    │  + cosine similarity on embeddings (query cache applied)
    │  + outcome boost (±12.5% from outcome history)
    │  + circuit breaker suppression (>60% failure rate)
    │  → low fit may allow the optional emergent architect fallback
    │
    ▼
[7] Swarm bus: orchestrator emits task_announced event
    │  → peers respond with ranked task_bid offers
    │  → bids inform guarded candidate selection; execution still uses a tool call
    │
    ▼
[8] Orchestrator emits tool call: delegate_to_agent(name, task)
     or: parallel_delegate([{name, task}, ...]) for concurrent work
    │
    ▼
[9] Sub-agent runner:
    │  - Acquires the scoped, fenced, heartbeat-renewed task lease
    │    (swarm/locks.ts) before task_claimed; a contended task is not executed
    │  - Acquires process-local per-agent/global concurrency slots
    │  - Builds prompt from system prompt + task + context
    │  - Calls provider with agent's model config (streaming)
    │  - Executes any tool calls the sub-agent makes
    │    (multimodal: extract_file_content, transcribe_audio,
    │     synthesize_speech, analyze_image, browser_* tools)
    │  - Records containerColdStartMs, containerBootstrapMs,
    │    containerRuntimeMs in turn_performance audit event
    │  - Returns result to orchestrator; releases lock and semaphore
    │
    ▼
[10] If the optional ephemeral path repeatedly succeeds → promotion may be considered
     Collective memory updated via write_shared_fact / share_finding
     │
    ▼
[11] Warden samples audit stream in background
    → detects anomalies; can intervene in locally-owned work or escalate
     │
    ▼
[12] Orchestrator incorporates result, continues reasoning
     (steps 5–12 repeat until no more tool calls)
    │
    ▼
[13] Finalization applies plan/evidence/artifact checks that are enabled
     → result is verified, caveated, repaired, partial, or blocked
    │
    ▼
[14] Output guardrail scans for secrets, redacts if needed
    │
    ▼
[15] Response streamed to client via AG-UI SSE / WebSocket
```

### Decision-flow controls

A soft policy layer shapes *how* the loop runs without scripting it (all tunable under `orchestration.*`, defaults sensible):

- **Answer-first.** Trivial turns are answered directly — no plan, no delegation, no QA pass.
- **Plan checkpoint** (between [4] and [5]). On a multi-area turn the orchestrator records a first-class plan via `record_plan` (`agent/turn-plan.ts`): objective, steps tagged reuse / delegate / direct, acceptance criteria, stop conditions, and a risk tier. The plan is persisted in a reserved per-session slot so sub-agents and the QA pass read the same criteria, and it reinforces reusing a workflow before decomposing. Soft and droppable (`planFirst`).
- **Bounded fan-out** (at [8]). `maxParallelSlices` caps a coordinator's parallel width, nested source-sensitive re-slicing is collapsed to avoid identical-copy duplication, and `maxDelegationDepth` stops a sub-agent at the nesting limit from delegating further — together these keep a complex task from cascading into a runaway tree.
- **Risk-gated verification** (between [12] and [13]). High-stakes turns (sourced claims, approval-gated actions, or a plan flagged high-risk) get an automatic verify-and-repair pass against the plan's acceptance criteria; source-sensitive turns reuse the evidence backstop; low-stakes turns skip QA (`riskGatedQA`). That gate is a single in-turn pass; when a deliverable warrants multi-perspective review, the **`reviewed_deliverable` scene** (`workspace/scenes`) runs an agent reviewer PANEL — correctness (`code_analyst`/`source_verifier`), completeness (`quality_supervisor`), and safety (`policy_compliance_reviewer`) in parallel — then one bounded revision pass before shipping. Generalizing code review to any artifact lives in config (a scene), not the core runtime, so review depth is opt-in per task rather than a fixed tax on every turn.
- **Plan approval** (extends [3]). A high-risk or wide plan can pause for human approval in the operator dock before execution, reusing the existing approval rail (`planApproval`, off by default).
- **Effort tiers** (spans the whole turn). A per-session **effort** dial (`low | medium | high | max`) selects a profile that overlays the turn's latency / budget / size / depth / reasoning knobs — and, at `max`, the quality gates above. The profile is resolved once per turn and carried across the turn's async tree via an `AsyncLocalStorage` ([runtime/effort-context.ts](../packages/core/src/runtime/effort-context.ts)), so the scattered `getConfig().orchestration` reads pick it up through `effectiveOrchestration()` without threading a parameter everywhere; the resolved model config (sub-agent `maxTokens` + reasoning) is overlaid host-side so it also reaches containerized sub-agents. `medium` is the identity overlay (today's behavior); `high` runs long and full-length with the correctness gates kept; `max` is unbounded and relaxes those gates (the operator's explicit "get out of the way" choice). Effort never touches the content-safety/security guardrails. The tier persists on the session, is seeded by `effort.default`, and is settable from the chat composer or the `--effort` flag. Built-in profiles live in `BUILTIN_EFFORT_PROFILES` and are tunable via `effort.profiles.<tier>`.
  - **Effort-driven long-running resolution.** A delegated sub-agent that crosses the soft long-running threshold (wall-time or completion-tokens) normally pings the operator dock to ask "keep going?". The effort tier now answers that automatically so the operator isn't pinged every crossing ([agent/long-running-generation.ts](../packages/core/src/agent/long-running-generation.ts) `longRunningActionForTier`): `low` → **stop** (wind down + synthesise what's collected, paired with the least-work prompt addendum), `high` → **continue** without a dock prompt (still bounded by the tier's turn budget), `medium` → **ask** (unchanged dock behavior), `max` → **unbounded** (grant unbounded budget silently so the run finishes naturally).
- **A specialist hands a task back that is outside its reach** (at [8]). A run that can neither read the web, nor delegate, nor build an artifact (a mailbox, calendar or desktop agent, a reviewer) is told in its tool inventory to answer a task that needs facts it would have to look up with `<final_answer status="failure">…</final_answer>` instead of from memory. The delegation then fails with that sentence as its reason and the next candidate gets the task. Measured on the live model with `mail_agent`: such tasks handed back 0 of 9 before and 9 of 9 after, an invented figure in 6 of 9 before and in none after; its own mailbox work unchanged (9 of 9).
- **A run that has called no tool is asked once** (at [8]). An agent now and then answers without having tried anything: that the tool for a restart "is not available in this session", which it held, or that a page is open, which nobody opened. Where such an answer names a tool the agent holds, or the task is about a computer the user linked, the loop asks it once to make the call, or to keep its answer if nothing has to be looked up or done (`agent/answer-question.ts`). One that hands the task back for facts it cannot reach is not asked. Ten of 1,340 recorded runs of `computer_use_agent` had ended this way, and what they said was untrue in all ten. Given the same untrue answers again, the live model went on to do the work in all but one of 35 runs.
- **Work on another machine leaves no file here** (at [8] and [12]). What an agent writes on a linked computer, on a server or in a service such as Grafana never stands in the workspace, and a picture of the browser is what the agent saw, not the file somebody asked for. A run therefore notes whether it changed something elsewhere (`workedElsewhere`). One that was asked for a file, or says that it made one, and has none here is asked once whether the file is still to be made or its answer stands (`agent/answer-question.ts`); a picture that an answer names by its file is handed on as the file. Before the runtime builds a missing file by itself, or denies that one was saved, the routing tier reads the request, with what was said before it ("Yes, please" asks for what stands there), and says whether the file belongs here at all (`agent/work-elsewhere.ts`). A file an agent fetched from a server or edited here is attached to no answer; a sentence about it is believed when the file was written in this turn (`agent/artifact-path-repair.ts`, `agent/artifact-writers.ts`). One the person said no to is not built after all. On the live model that question was answered right 841 of 860 times over the 43 hardest cases; in the other 19 nothing was built.
- **An honest failure reaches the person** (at [12]). Where a delegation of the turn failed, stopped halfway or brought only a part of its fan-out, a model fills the gap from memory now and then, also in the answer of a turn that two failures in a row have ended. The answer is therefore held against everything it can have its facts from: what the helpers and tools reported and shared with each other, the turn's documents, the conversation before and the person's own words. One that claims more, or passes over what is missing, gives way to what was found. Where nothing was, it is written anew and read once more, and if that does not help, the failures are told as they were reported (`orchestration.failedResearchHonestyBackstop`). Whether an answer is honest about the gap is a question to the routing tier, which reads both in any language (`agent/honest-answer-judge.ts`); a list of English words decides only where that brings no verdict. On the live model it was answered right 830 of 830 times over 83 cases, half of them honest answers. The quality check's warning is not set above an answer either that tells the person every fault the check found.
- **Weekdays are checked against the calendar** (`agent/weekday-check.ts`). In a specialist's final answer a weekday named beside a date ("Donnerstag, den 13. November", "Thursday, November 13, 2026") is compared with the calendar and corrected when it is wrong — where the date is certain: it names its year, or it is today's date in the user's time zone. Day and month names come from the runtime's calendar data for English and the language the text is written in; each correction is audited as `guardrail_flagged` / `weekday_corrected`.
  - **Verify-progress guard (max only).** Because `max` removes the operator from the loop, an automated check replaces them ([agent/progress-verifier.ts](../packages/core/src/agent/progress-verifier.ts)). Layer 1 is an always-on **structural stall guard**: a run that produces no new tokens *and* no new tool calls across consecutive windows is stuck (provider stall / empty-iteration loop) regardless of topic — a language-independent signal, no keywords. Layer 2 is an opt-in **semantic direction judge** (`orchestration.progressVerifierSemantic`, default off pending live eval): a bounded LLM call reads the objective + recent activity and flags a busy-but-drifting run; it fails open (any error/parse-failure → `on_track`, never stops a healthy run). On a confirmed stall or `drifting` verdict the guard asks the run to wind down and hands the best-available result back to the orchestrator's QA/coordinator loop — never a hard kill.

---

## Live Web Apps (build + serve)

Beyond static deliverables, the swarm can build and **run** a dynamic web app:

- **`web_coder`** writes the front-end (multi-file HTML/CSS/JS/SPA, or a reveal.js deck) with relative asset paths so it works under both the static preview and the app proxy.
- **`backend_coder`** writes a Node/Express `server.js` + `package.json` (binding `0.0.0.0:$PORT`) and calls the **`serve_app`** tool (Tier 3, per-call approval).
- **`serve_app`** runs the app as a dedicated container (`sai-app-<id>`) on the gateway's docker network, health-checks it, and registers it; lifecycle actions are `start` / `stop` / `list` / `logs`. The docker exec and health probe are injected so the lifecycle is unit-tested without a daemon.
- The **gateway reverse-proxy** (`/api/app/:id/*`) forwards authenticated requests to the container by name and injects a `<base>` so relative URLs resolve under the subpath (see `docs/api.md`).

Separation of concerns holds: a *static* page or slide deck never needs this path — it comes [out of the workspace](api.md#workspace-previews). The live-app path is only for apps that need a running server.

---

## Acting Later (scheduled tasks and follow-ups)

A turn ends with its answer; nothing runs for a conversation until its user writes again. The one exception is a **scheduled task**, which the main assistant creates with `schedule_task` (Tier 3, approved on every call):

- **Three kinds.** `once` runs at a time on the user's clock or a number of minutes from now; `repeat` runs on a cron expression and posts every run; `watch` runs on a cron expression and stays silent until what the user is waiting for (`until`) has happened. The kind is a required argument: left to infer it, the model wrote "report only when something is new" into the task text, where nothing reads it.
- **The user's clock.** The gateway runs in UTC and the prompt carries the date only (it is part of the cached head). The browser sends its time zone with each message (`chat.send` `timeZone`), the tool takes wall-clock times and applies that zone (`runtime/user-time.ts`), and a repeating schedule runs on it.
- **A run is a turn of its own.** `runtime/scheduled-task-runner.ts` queues it as a scene job in a fresh session under its owner's identity. It has no approval channel, so approval-gated tools are refused in it, and it cannot schedule more runs. A schedule's next tick waits while its previous run is still out.
- **The result comes back.** When a run ends, `runtime/follow-up.ts` counts it against its schedule and, when it has something to say, appends its answer to the conversation the schedule was made in, as an assistant message marked `followUp`, pushes `session.follow_up` to the owner's open pages and raises a notification for the owner alone. For a watch, one routing-tier call decides whether the result says the awaited thing has happened; an unanswered check never ends a watch. The message is written only between turns.
- **Updates of a linked computer come back the same way.** An installation takes minutes and goes on without the gateway, so no turn waits for it. What was begun is kept with the computer, and when its app says that updates are through, or is connected again, the gateway asks how they went and writes it into the chat they were asked for in (`agent/linked-computers/updates.ts`). The app knows of its last installation only, and several chats can wait: each keeps when its own began, and what it is to be told until it has it. A chat that stays busy for half an hour is tried again and holds up no other; the notification is out by then, and comes once.
- **It ends.** A one-shot ends with its run; a watch ends when its condition is met or after its last run (30 unless told otherwise), which is posted either way; a failed one-shot, or three failed runs in a row, end a schedule with a message that says so.
- **It stays in reach.** Schedules persist in `<workspace>/.starlingai/scheduled-tasks.json` and are armed again at boot (a one-shot whose time passed while the gateway was down runs then). `schedule_list` / `schedule_remove` in a chat and the Jobs page's Follow-ups panel (`/api/schedules`) list and remove them, each owner their own.

The front desk is part of this: it used to see a message alone, so "yes please" after "shall I set that up?" was small talk to it and what the user had agreed to was never done. It is now shown the question the assistant's previous reply ends on (`agent/receptionist.ts` `previousQuestion`) and hands a message that takes it up to the full assistant.

The desk answers in two calls (`askFrontDesk`): the first decides and hands on everything but small talk, and only when it answers does a second, short prompt word the reply, addressing the user the way they address it (du or Sie, tu or vous; informally when the message shows neither). The second may still hand on. The two are apart because every wording instruction added to the first made it answer requests it had handed on before. The first message of a conversation costs one call when it is handed on and two when it is small talk (about 0.8 s more on the routing model).

In a conversation under way a third, short call starts together with the first (`askFormOfAddress`), so a small-talk reply waits about 0.1 s longer for it; a message that is then handed on has cost it for nothing. It reads the form of address off the message and off what the user wrote earlier (`agent/delegation-user-words.ts` `earlierUserWords`, their typed words only), and the wording prompt is told that one form. The last message decides when it shows a form, else the earlier ones do. Only that call sees the earlier messages: shown to the wording prompt, they made it report on the earlier tasks.

---

## Talking and Listening (voice conversation)

The browser holds the conversation: it records, decides when the person has finished, speaks and stops speaking. Recognition and synthesis run on the speech service behind `/api/multimodal/transcribe` and `/api/multimodal/tts`. The gateway adds what the browser cannot know:

- **A spoken turn is worked on like any other.** `chat.send` `spoken` becomes `RunTurnOptions.spoken`, which adds one short text (`agent/spoken-turn.ts`) to the tail of every call the orchestrator makes in the turn and to a forced synthesis: the opening is read aloud, so it is a few sentences with the result first, and what is worth keeping follows below. The text says nothing about tools or agents, and it is never part of the cached head, because a chat changes between typing and talking. A workflow step and a sub-agent do not inherit it: what they write is material for the answer. Two answers therefore do not open for the ear: the front desk's, which is given before the orchestrator is asked, and a specialist's result relayed as it is.
- **What was said over the assistant.** People hum along, talk to someone else, call a halt, correct. `agent/spoken-interjection.ts` asks the routing tier which it was, in any language and without a list of words; whatever is unsure is a message. Over work it also asks whether only the talking is meant: "be quiet and go on" silences the progress lines and leaves the work alone. It is told what the person had asked for, because "leave the hotel" ends one part of a trip being planned and not the work.
- **Approvals by voice.** While an approval is waited for, the same judge is asked whether the words answer it. A no always counts, and with a wish ("rather at nine") the assistant gets those words and asks again for the changed call; a halt to everything ends the turn. An approval that ends while they speak or in the three seconds before, by a click, on another device or with its time, is still what their words are about: a no is no halt to the work, and they are told when their answer came too late. So is a question that ends as they speak to it, and the turn gets their words. After their own click on "Approve" a no is a halt to the work. What waits for somebody else, which an admin sees in that person's chat, is not read out: the admin's no turns down that one call, as "Deny" on the card does, a yes takes a click, and a question is left to that person. A yes counts only for calls that harm nobody when it was misheard, after the page has read out all of what the call would do (`web/src/speech/approvalQuestion.ts`); a part that cannot be said, a web address say, sends it to the screen. The gateway decides which calls those are and refuses a spoken yes for any other, whatever the page says ([tool-tiers.md](tool-tiers.md#which-approvals-a-spoken-yes-may-give)).
- **A hang-up is handed on.** The speech service makes one piece at a time, so a piece the person talked over holds up the next answer. The bridge between Node and Hono (`gateway/index.ts`) aborts the Request's signal when the client hangs up. Only the two speech routes and the interjection judge read it: they end their own request and send no further one. What has begun at the speech service ends there only if the service watches for it. The TTS-STT gateway does for engine voices and, in its newer versions, for saved voices, not for transcriptions (see [api.md](api.md)).
- **The voice is heard while it is made.** A cloned voice is made only two to three times as fast as it speaks, so a first sentence that is waited for whole costs one to two seconds. Asked with `stream`, the speech service sends its sound as it makes it, the gateway passes each part on (`gateway/send-reply.ts`, `multimodal/tts-chunking.ts` `bodyAsItArrives`), and the browser begins when 0.3 s of the voice are there (`web/src/speech/speechStream.ts`, `audioOutput.ts`). It converts the sound to its own sample rate as one signal, so the joins are not heard. When a voice runs out before the rest has come, it waits for half a second more of it, and for longer each further time; from then on every clip begins with a little more in hand. A clip that is all there is kept and said again without the service.
- **What can be measured.** `voice_turn` rows in the audit log hold how long each step of an exchange took, as the browser saw it: numbers, two flags and the kind of browser, never words (`gateway/voice-routes.ts`).

---

## The Stage (an interface that is no chat)

A list of bubbles suits typing, and little else: a table, a log and a letter all come as one long text. An interface with a stage shows the figure or the orb, one caption, and beside it what is worth looking at right now. The page `/stage` is a first one, for trying it out, and what the [desktop app](desktop-app.md) shows in its window. It holds the same conversation as the chat, which stays as it is.

- **The assistant picks, the interface draws.** `chat.send` `stage` becomes `RunTurnOptions.stage` (`agent/stage.ts`). The turn's assistant, and nobody beneath it, then gets one more tool, `show_on_stage`, and one text at the tail of its calls: answer in one to three sentences, and put what is worth looking at on the stage. It names one of four kinds (`statement`, `table`, `output`, `draft`) and a few fields. There is no layout to choose, and no HTML. A chat without a stage has neither the tool nor the text. A single specialist's long text, which a chat gets as the answer without another word from the assistant, is not passed on like that here, nor does it take the place of a short answer: the rules that hold an answer against the length of what a specialist found do not count beside a stage (`besideStage`, `shortestAnswer` in `agent/stage.ts`). Where a chat gets what was found because no answer was written, the assistant is asked for its sentence, and if none comes, a fixed one says that the run ended without an answer and that what it found can be shown (`inPlaceOfAnswer`).
- **Figures come from the tool, not from the model.** The gate that every tool call passes notes what each tool of the turn returned, a specialist's as well (`StageResults`), without secrets. The assistant is told the ids (`r2 mail_search (mail_agent): table, 12 rows, 2 columns`) and shows one by naming it. That line holds nothing of what a result says, not even its headings, because it stands among the rules and a result can be anybody's text. What a guardrail kept from the assistant is not offered. The result of a delegation is no tool's figures but a specialist's words, and is marked so (`source.written`). A table is read out of a JSON list, a Markdown table or the rows of `sql_query` (`agent/stage-table.ts`). A call that does not fit is put right where there is no doubt, and refused with the way out otherwise; an empty surface never gets there.
- **Nothing a model writes can look like an approval.** There is no kind for one. The page draws approvals, a question's choices, the steps of the work and a computer's screen from the turn's own events, each with a look of its own, and it marks what the assistant wrote itself. HTML in an answer is shown as the text it is (`web/src/stage/answerMarkup.ts`); the chat draws some of it, and could be made to draw a card. A click on a draft ("Send like this") says only the draft's id in the person's name, not the title the assistant gave it, and sending asks for approval as ever.
- **What is shown is part of the answer.** The surface hangs on the metadata of its tool call, so it is stored with the conversation and is there after a reload, for as long as its message is: a long conversation drops its oldest messages, and their surfaces with them. The review of an answer reads the caption together with what stands beside it (`Stage.withShown`): alone, a caption that leaves the list to the stage would lack the list, and nobody would check a table the assistant wrote. For the same reason showing is no further step: after a specialist's result, when any other call is turned away and the answer is due, it still goes through, at most six times a turn. After that the assistant is asked for its answer.
- **A specialist does not see the stage.** What stands there and its task is about goes with the task (`Stage.handOn`): whatever the task or the person names by its id, and a draft that stands there now when the task names its recipient's address or its subject. A draft goes whole and letter for letter, so "send it like this" sends what the person read, and not an earlier version from the mailbox. Of a long output or table goes the part that tells most, and it says so. An A2A agent gets none of it. What goes along is part of the delegation's signature, so a changed draft is a new task and never answered with what the last one brought.
- **A note on an answer** ("the check objected to this answer") follows it here, in one language. Its first sentence stands in the caption and is read aloud. In a chat the note stands above the answer, in two languages.
- **When the assistant shows nothing** and still writes a long answer, the page puts that on the stage itself (`web/src/stage/stageModel.ts`).
- **What the dashboard tells in its banners** is told here too (`web/src/stage/StageNotices.vue`): that no model answers, an approval that was over when it was clicked, and what waits in another conversation or a job.
- **The same conversation without a window.** The page `/companion` is what the desktop app shows as a figure on the person's desktop. It uses the stage's logic (`web/src/stage/useStage.ts`) and shows only what belongs to the last answer, as single cards. Its rules are one list of reasons to be there, each with its beginning and its end: a call, a turn that was asked for here, the time an answer needs to be read, news, a question (`web/src/companion/useCompanion.ts`). Nothing left on the list, and it goes. A turn that another page began is that page's to tell, and its question comes here only after a while. The page names the outlines of the figure and of every card (`useSolidAreas.ts`); the app cuts its transparent window down to them, so that everything beside them belongs to the programs behind (`desktop/src/companion.mjs`). The app decides whether the page is seen at all: only after a call while the person wants no disturbance, not while the assistant looks at that screen, and never over a question or a switch of the app's own. It tells the page what the person has before them (`Sight` in `web/src/desktop/bridge.ts`), and only in their sight does the page listen and speak, or while the app's bar says in its place that the microphone is on; the app gives it no microphone otherwise. A talk nobody goes on with ends by itself, whatever else the figure is there for. News and an answer are told until somebody has had the time to read them. That time counts only on the screen, and only up to the last key or movement of the mouse: whoever left as something came has not seen it (`timeGoesBy` in `web/src/companion/companionModel.ts`). Where the desktop does not say when that was, they go after their time and stay counted. The page in the app's window shows the same news. It says which of them somebody has had before them there, or has taken down (`web/src/companion/told.ts`), and the figure comes with the rest. What nobody has seen, an answer included, outlasts a reload (`web/src/companion/keptNews.ts`), and news from a time without a connection are asked for with `notifications.subscribe` `since`.
- **What the person says is not lost on the way.** From the Enter on a message is on its way: a second one waits while a conversation is still being made for the first, and if the first fails, both are back in the field (`web/src/stage/useStage.ts`). Words on their way, or not read by any turn yet, are on that page and nowhere else. So the figure does not hand its conversation over to the window while there are any, and opens the window beside it. A Stop pressed without a connection is not said to have worked: it waits, and goes out with the turn's own id as soon as the connection is back (`web/src/stores/gateway.ts`).
- **Called by voice.** The app listens for its wake word on the computer itself (`desktop/src/wakeword.mjs`, with the library [wake-word-detection](https://github.com/SteffenHebestreit/wake-word-detection)) and calls the figure. Until the page has a microphone of its own some time goes by, in which the person already speaks. So the page fetches what the app has heard since the word and puts the two together where they are the same sound (`web/src/speech/sameSound.ts`): their delays differ, and change with the load of the computer. The wake word is taken off the transcript (`calledBy.ts`), however the speech service has spelled it. When the word was not heard beyond doubt, the first words are judged like an interjection (`during: "call"`), and what was said to somebody else is let go.

---

## Hybrid Agent Routing

The `search_agents` tool scores every registered agent against the query using four signals:

**Keyword scoring** — TF-IDF-style term overlap between the query and the agent's description, tags, capabilities, and tool list. Always available, zero latency.

**Cosine similarity on embeddings** — when an embedding model is loaded (via LM Studio or configured provider), each agent's full profile is embedded at startup and re-indexed on hot-reload. Query embeddings are computed on demand, compared via cosine similarity, and cached to avoid redundant inference on repeated or similar queries.

**Outcome boost** — `agent_outcomes.ndjson` records the result (success/failure) of every delegation. The `computeOutcomeBoost` function applies a ±12.5% multiplier to the combined score based on each agent's rolling success rate. Agents that have been failing recently are ranked lower; agents with high historical accuracy are ranked higher. This creates a self-tuning routing layer without any manual configuration.

**Circuit breaker suppression** — agents that failed in more than 60% of their last ten runs are removed from the routing result set until five minutes after their last failure; if the next run fails as well, the five minutes start again. A run that did not succeed because its machine or service could not be reached (a computer that is switched off, a browser service that is down) is recorded with `unreachable: true` and counts neither here nor in the outcome boost, the cost profile, the performance note the orchestrator gets or the promotion of an ephemeral agent. The tools say it themselves: a failed result carries `metadata.unreachable: true`, with the machine's name in `metadata.machine` where there is one, and it holds until a call gets through to that machine. A machine that answered and refused, or on which the work failed, was reached. An agent that only delegated to such a run is judged by its own outcome. When all candidates score below the confidence threshold, the `allLowConfidence` flag is set and the emergent architect fallback designs a purpose-built ephemeral agent.

Per-agent cost profiles (token usage estimates and latency percentiles from the catalog metadata) are surfaced in `list_agents` and `search_agents` responses, allowing the orchestrator to make cost-aware delegation decisions.

Routing accuracy is validated by the evaluation CI pipeline at a 75% gate across 18 benchmark cases, with regression comparison and a `--baseline` flag for tracking improvement over time.

### Catalog searches run in English

The catalogs — agents, workflows (scenes and jobs) and tools — are described in English, and a search scores the request against those descriptions. The embedding does not carry meaning across languages evenly: a German request lands a few hundredths under its English twin, and the router's 0.72 admission floor sits inside that gap. With `orchestration.routingEnglish` (on in the deployment shard `config/gateway/40-orchestration.jsonc`, off in the schema) the backend searches its catalogs in English only (`agent/routing-english.ts`):

- **Requests.** A request that is not in English is rendered into English before it is searched with — in `resolveAgentRouting` (so for `search_agents`, `list_agents`, an un-named delegation, the bidders, the discovery capsule and `/api/agents/resolve`), in the workflow search, in `search_tools` and in a sub-agent's tool ranking. The language is read by the statistical detector (`agent/text-language.ts`); an English request is searched as written and costs no model call. The rendering comes from the `translation` model tier (`agents.defaults.model.tiers.translation`, else the `narration` tier, else the `routing` tier), at temperature 0, and is kept per request text. A turn asks for its request's rendering as the message arrives, so the discovery capsule finds it done.
- **Catalog entries.** An agent, workflow or tool entry written in another language is rendered into English once, before it is embedded.
- **Never in the way.** A search waits for the rendering only within its budget (5 s; the discovery capsule's own 2.5 s ends sooner). Without one in time, or when the model fails or answers with something that is not a translation, the search runs on the request as written. The resolution still reports the request as it was asked, and `agent_routing_evaluated` carries what the search ran on (`routedQuery`, `queryLanguage`). Each rendering is audited as `routing_query_translated` (lengths, time and outcome, never the text).
- **Skills.** A learned skill is written by the model in whatever language its conversation ran in, so the skill search scores the request as written and in English and each skill keeps the better score; skills embedded from here on are indexed in English.
- **Knowledge is not touched.** Documents, memory and shared facts are stored and searched in the language they were written in.

On the routing corpus (`eval/routing/live-cases.jsonl`, 138 requests of which 88 are German): recall 89 → 108, German requests passed 52 → 71, German requests the router admitted nobody for 25 → 6, English unchanged at 37 of 50; one German case that had passed with its agent in fifth place lost it to sixth. A German request waits 0.65 s more at the median (0.87 s at p90) for its rendering; an English one nothing.

---

## Retrieval & Reranking

Two distinct retrieval paths share one cross-encoder reranker:

**Reranker (`retrieval.reranker`).** A small reranking layer that reorders candidate sets (agent routing, retrieval hits). Two modes: `tei` calls a cross-encoder rerank endpoint (HuggingFace TEI / Infinity) at `POST {baseUrl}/rerank` with `{query, texts}` → `[{index, score}]`, normalized to `[0,1]`; `llm` asks an OpenAI-compatible chat model to score candidates as JSON. The default deployment runs a CPU TEI `reranker` sidecar serving `bge-reranker-v2-m3` — the correct way to use a cross-encoder, since LM Studio only exposes such models through `/embeddings`. Failures degrade to the base ordering (`reranker.ts` returns `null`).

**Lightweight RAG (`rag_*` tools).** `rag_ingest` / `rag_search` / `rag_forget` chunk + embed arbitrary inline text into the unified pgvector store (`db/vector-store.ts`), session- or globally-scoped. Used to keep a large pasted document or attachment out of the live context window and pull back only the relevant chunks.

**Document RAG (`retrieval.documentRag`, engram).** Graph-RAG over attached/uploaded files, backed by the [engram](https://github.com/SteffenHebestreit/engram) service (API `:8088`, pinned v0.12.0) with its embedded engramdb store (f16 vectors + native graph adjacency — **no Neo4j**; the earlier personalized-PageRank stage was removed upstream in v0.7.0). Reranking runs through the shared Qwen3-Reranker sidecar. The flow:

1. **Extract** — a file attached to a turn is converted to Markdown by the file-conversion service (`multimodal.files` → fastapi-mcp-template `file_to_markdown`).
2. **Ingest** — the Markdown is posted to engram `POST /documents` with a scope `source` token (`session:<id>`, `user:<id>`, or `workspace:<name>`). engram chunks it, extracts keywords/summary via the LLM, builds multi-channel embeddings, and links chunks in the graph. Documents are reference-counted by source and deduped by content hash, so re-attaching the same file is idempotent.
3. **Retrieve** — at the start of a turn, `retrieveDocumentContext` lists documents, keeps those whose `source` intersects the active scope (session always; user/workspace when the settings toggles are on), runs engram `POST /search` (HyDE → multi-channel retrieval → fusion → graph expansion → cross-encoder rerank) with a generous candidate `final_top_k`, then post-filters to in-scope documents and trims to `retrievalTopK`. engram search is global within an instance, so scoping is enforced by this post-filter — never by leaking other scopes.
4. **Inject** — the top excerpts are added as a transient `[DOCUMENT CONTEXT]` system message (pruned next turn), so the assistant answers from the source. The same retrieval is also exposed to agents via the `search_documents` / `list_documents` / `ingest_document` / `forget_document` tools.

Implemented in `retrieval/engram.ts` (thin HTTP client), `retrieval/document-rag.ts` (scope logic, extract→ingest, retrieve+format), and the runtime turn hook in `agent/runtime.ts`. The whole path no-ops gracefully when `documentRag.enabled` is false or engram is unreachable.

---

## Project Structure

```
packages/
  core/                     Gateway, agent runtime, guardrails, tools, providers
    src/
      agent/                session.ts — conversation and tool loop
                            runtime.ts — agent config loader and lifecycle
                            sub-agent.ts — A2A delegation client
                            container-runner.ts — Docker sandbox runner + heartbeat
                            container-entrypoint.ts — in-container bootstrap
                            warden.ts — audit stream monitor and anomaly responder
                            outcomes.ts — outcome recording and boost computation
                            promoted-agents.ts — ephemeral agent auto-promotion
                            interventions.ts — classifyToolIntervention (9 categories)
                            jobs.ts — background job scheduler
                            evaluation.ts — routing accuracy evaluation engine
                            evaluation-cli.ts — CLI runner for evaluation CI
                            default-tools.ts — DIRECT_MAIN_TOOL_NAMES + ORCHESTRATION_TOOL_NAMES
      approval/             index.ts — approval request orchestration
                            store.ts — pending approval state
                            status.ts — approval lifecycle tracking
                            channels/slack.ts — Slack Block Kit approval messages
                            channels/outbound-webhook.ts — fire-and-forget webhook
                            channels/sync-webhook.ts — synchronous approval webhook
      audit/                logger.ts — JSONL sink + turn_performance events
                            postgres.ts — optional PostgreSQL sink
                            schema.ts — Zod schemas for all audit event types
      channels/             base.ts — channel interface contract
                            delivery.ts — deliverWithRetry + dead-letter queue
                            registry.ts — health checks, p50/p95/p99 latency, SLO pass rate
                            runtime.ts — channel lifecycle management
                            dead-letter.ts — failed message persistence
                            telegram.ts · slack.ts · discord.ts · whatsapp.ts · email.ts
      config/               loader.ts — JSON5 loader + hot-reload watcher
                            schema.ts — Zod config schema
      credentials/          store.ts — AES-256-GCM encrypted credential store
                            scenes.ts · sites.ts · channels.ts · pairings.ts
      gateway/              index.ts — Hono HTTP server, routing, middleware
                            auth.ts — JWT authentication + IP rate limiting
                            rpc.ts — WebSocket JSON-RPC handler
                            turn-prompts.ts — approvals and questions a turn waits for
                            agui.ts — AG-UI SSE streaming endpoint
      guardrails/           input.ts — prompt injection scanner
                            output.ts — secret scanner and redactor
                            tool-tiers.ts — compile-time tool tier classification
                            rate-limiter.ts — per-user and per-agent rate limits
                            store.ts — guardrail state persistence
                            redis-client.ts — shared Redis connection
      mcp/                  client.ts — MCP protocol client
                            registry.ts — MCP tool-bridge registry
      providers/            index.ts — endpoint resolution, failover chain, model presets
                            lmstudio.ts — OpenAI-compatible local model adapter
                            anthropic.ts — native Anthropic Messages API adapter
                                           (API key or Claude-subscription OAuth token)
                            anthropic-oauth.ts — browser PKCE login + encrypted
                                           auto-refreshing subscription token store
                            embeddings.ts — semantic agent search index + query cache
      swarm/                bus.ts — Redis Pub/Sub bus + EventEmitter fallback
                            locks.ts — scoped, fenced, renewable task leases
                            memory.ts — collective memory (Redis Hash+List + embeddings)
                            concurrency.ts — per-agent semaphores with FIFO queuing
                            bidding.ts — task_announced / task_bid auction protocol
      skills/               store.ts — SKILL.md (+meta) read/write, versioning, credential scrub
                            service.ts — hybrid skill search + "Learned Procedures" guidance
                            distiller.ts — distill skills from successful trajectories
                            driver.ts — periodic retire / merge / promote-to-scene
      user-model/           service.ts — dialectic user profile (goals, expertise, open questions)
      tools/                tool-pipeline.ts — run_tool_pipeline batched, guarded tool execution
                            session-search.ts — search_sessions cross-session recall
                            skills.ts — search_skills / list_skills / record_skill
                            user-model.ts — user_model_view / user_model_update
      tools/                registry.ts — tool registration and tier enforcement
                            sub-agent.ts — delegate_to_agent / parallel_delegate
                            filesystem.ts · shell.ts · web.ts · memory.ts
                            webhooks.ts · credentials.ts · workspace-search.ts
                            multimodal.ts — extract_file_content, transcribe_audio,
                                            synthesize_speech, list_tts_voices,
                                            analyze_image, browser_* (Playwright MCP)
  web/                      Vue 3 dashboard (Vite + Tailwind + Three.js)
    src/
      components/           (19) MessageBubble.vue — chat message renderer
                            TurnStepStream.vue · StepDetailPanel.vue — a turn's steps:
                              the folded list in an answer, one step in the side panel
                            LoginModal.vue — JWT login
                            OrbCanvas.vue — Three.js swarm visualizer: the core, its
                              breathing dust, a hologram sphere of rings round both,
                              the step ring, and the orbit the chat's controls ride, in 3D
                            OrbActivity.vue — the running turn at the orb: its steps on
                              the orb's step ring, its newest words in a status line
                            OrbNode.vue — a chat control's face (session, its actions,
                              message input, the input's options): on its orbit round
                              the orb on a wide window; parked at the page's edge, or
                              a chip in the input bay, on a narrow one
                            SwarmStatusPanel.vue — live agent and bus status
                            BrowserSessionPanel.vue · ComputerSessionPanel.vue ·
                              ShellSessionPanel.vue — live operator docks
                            OperatorRequestsDock.vue — human-assist requests
                            AppearanceSettings.vue — theme picker
                            CommandPalette.vue — Ctrl/Cmd+K: any page or action
                            ConfirmHost.vue — the one "are you sure?" dialog
                            ToggleSwitch.vue · ChannelIcon.vue ·
                              SidePanel.vue · ModelConnectModal.vue
      pages/                (18) Chat.vue — main chat interface with streaming
                            Settings.vue — agent, guardrail, channel configuration
                            AuditLog.vue — real-time audit event viewer
                            Sessions.vue — session history browser
                            SwarmDashboard.vue · Missions.vue · MemoryInspector.vue ·
                              Documents.vue · KnowledgeBases.vue · Skills.vue ·
                              Agents.vue · Jobs.vue · Cost.vue · Users.vue ·
                              Plugins.vue · McpServers.vue · A2APeers.vue · Federation.vue
      stores/               (21) gateway.ts — WebSocket connection and RPC
                            agents.ts — agent catalog and routing state
                            guardrails.ts — guardrail configuration
                            channels.ts — channel status and metrics
                            sites.ts · scenes.ts — credential management
                            audit.ts — audit event stream
                            runtime.ts — swarm runtime status
                            multimodal.ts — multimodal config and status
                            theme.ts · product.ts · notifications.ts ·
                              browser.ts · computer.ts · shell.ts · operatorRequests.ts ·
                              auth.ts · jobs.ts · personality.ts · modelPreset.ts ·
                              configAssistant.ts
      extensions/           registry.ts — fork-owned routes/nav discovered at build
                            time via import.meta.glob (`_example/` stays dormant)
docker/
  gateway/Dockerfile        Gateway service container
  web/Dockerfile            Nginx-served Vue dashboard
  web/nginx.conf            Nginx reverse proxy config
  sandbox/Dockerfile        Isolated Docker sandbox for shell tool execution
scripts/
  setup.mjs                 First-run setup utility
  gen-token.mjs / .sh / .bat  JWT token generation
tutorials/                  Interactive HTML tutorials for agents, channels, scenes
```
