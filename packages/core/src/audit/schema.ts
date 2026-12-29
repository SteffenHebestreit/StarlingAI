/**
 * Audit events emitted by core extensions, always namespaced
 * `<extension>.<event>` (e.g. "mfa.patient_data_accessed"). The dot keeps the
 * fork-owned namespace disjoint from the core union forever — extensions
 * declare their events in their manifest instead of editing this file.
 */
export type ExtensionAuditEventType = `${string}.${string}`;

export type AuditEventType = CoreAuditEventType | ExtensionAuditEventType;

export type CoreAuditEventType =
  | "extension_loaded"
  | "extension_load_failed"
  | "session_created"
  | "session_ended"
  | "turn_failed"
  | "serve_app_started"
  | "serve_app_running"
  | "serve_app_stopped"
  | "verify_app"
  | "message_received"
  | "message_sent"
  | "document_rag_ingest"
  | "tool_call_requested"
  | "tool_call_approved"
  | "tool_call_blocked"
  /** An extension's authorizeToolCall refused a call, before any approval prompt (tools/registry.ts). */
  | "tool_call_refused"
  | "tool_call_completed"
  | "tool_call_failed"
  | "tool_call_recovered"
  /** Lean tool catalog (B37): load_tool pulled a withheld tool into the live turn. */
  | "tool_loaded_into_turn"
  | "tool_output_blocked"
  | "effect_receipt"
  | "effect_approval_would_block"
  | "effect_retry_after_unknown"
  /** Did the person ask for this step (guardrails/consent-check.ts): the verdict and the words it rests on. */
  | "consent_check"
  /** A note for the person's profile checked against their own words (guardrails/consent-check.ts). */
  | "memory_support_check"
  | "contract_narrowing_clamped"
  | "delegation_contract_attached"
  | "tool_output_framing_neutralized"
  | "guardrail_blocked"
  | "guardrail_flagged"
  /** A caller-supplied scene/job parameter refused by the input scanner before the run was queued
   *  (guardrails/workflow-params.ts). Carries the parameter's name and patterns, never its value. */
  | "workflow_param_blocked"
  /** The Laya decision layer answered, or was asked alongside, one decision point (decisions/decide.ts). */
  | "decision_point"
  /** A decision point's incumbent read by its logits, beside or instead of its parsed call (decisions/incumbent-readout.ts). */
  | "decision_readout"
  /** laya-browser beside the browser agent: its step and the model's, or one it took itself (decisions/browser-step.ts). */
  | "browser_step"
  | "output_redacted"
  | "auth_success"
  | "auth_failure"
  | "rate_limited"
  | "provider_health_check"
  | "provider_failover"
  | "provider_recovered"
  | "model_preset_switched"
  | "anthropic_oauth_connected"
  | "anthropic_oauth_disconnected"
  | "anthropic_models_refreshed"
  // The dashboard's Models page: a profile saved to or taken off the runtime overlay, a probe started
  | "model_profile_saved"
  | "model_profile_reverted"
  | "model_probe_started"
  | "agent_message_sent"
  | "channel_delivery_failed"
  // A channel message refused because its sender may not be served under multi-user auth (an
  // account's username, an auth provider's user id): no session, no reply
  | "channel_sender_refused"
  | "agent_routing_evaluated"
  | "credential_accessed"
  | "credential_fill"
  | "session_reset"
  | "session_rewound"
  /** A sub-agent run refused before it started: the role floor for full-scope agents or an
   *  extension's authorizeAgentRun hook (agent/full-scope-agent-floor.ts). */
  | "agent_run_refused"
  | "sub_agent_started"
  | "sub_agent_completed"
  | "sub_agent_soft_deadline"
  | "sub_agent_history_trimmed"
  | "sub_agent_history_digested"
  | "sub_agent_tool_call"
  | "sub_agent_tool_blocked"
  | "sub_agent_max_iterations"
  | "sub_agent_reasoning"
  | "sub_agent_staged_build_detected"
  | "sub_agent_unbacked_action_claim"
  | "sub_agent_head"
  | "sub_agent_head_rewarm"
  | "plan_executed"
  | "plan_round_folded"
  | "turn_progress_message"
  | "agent_reasoning"
  | "parallel_delegate_started"
  | "parallel_delegate_deduplicated"
  | "delegated_deliverable_relayed"
  | "turn_performance"
  /** How long each step of one spoken exchange took, as the browser measured it (gateway/voice-routes.ts).
   *  Numbers, two flags, the kind of browser and the turn's id, never what was said. */
  | "voice_turn"
  | "event_loop_lag"
  | "provider_stall"
  | "provider_model_call"
  | "scene_job_completed"
  | "scene_job_failed"
  | "scene_job_cancelled"
  | "scheduled_run_settled"
  | "ephemeral_agent_rejected"
  | "ephemeral_tools_autofilled"
  | "artifact_completion_claim_unbacked_bannered"
  | "ephemeral_model_override_rejected"
  | "approval_requested"
  | "approval_resolved"
  | "approval_routed_requested"
  | "approval_routed_resolved"
  | "warden_alert"
  | "architect_fallback_started"
  | "architect_fallback_completed"
  | "architect_fallback_failed"
  | "architect_fallback_rejected"
  | "prompt_budget_exceeded"
  | "prompt_section_sizes"
  | "tool_restriction_refused"
  | "routing_triage_decided"
  /** The intent readout asked after a turn, beside what the turn did (agent/intent-shadow.ts,
   *  orchestration.intentReadout). Letters, probabilities, agent names and lengths only. */
  | "intent_readout_shadow"
  | "discovery_prefetch"
  | "history_compacted"
  | "session_memory_consolidated"
  | "memory_consolidation_sweep"
  | "memory_fact_superseded"
  | "task_budget_exceeded"
  | "turn_guidance_applied"
  | "turn_slo_breach"
  | "computer_action"
  | "page_check_unavailable"
  | "computer_screenshot_analyzed"
  | "computer_credential_prompt_detected"
  | "computer_session_started"
  | "computer_session_stopped"
  | "computer_session_emergency_stopped"
  | "computer_session_start"
  | "computer_session_attach"
  | "computer_session_stop"
  | "computer_session_emergency_stop"
  | "computer_heartbeat_lost"
  | "computer_linked"
  | "computer_unlinked"
  | "computer_stopped_locally"
  // Browser session — noVNC live preview + human handoff
  | "browser_session_register"
  | "browser_watchdog_recovery"
  | "browser_session_assist_requested"
  | "browser_session_assist_resolved"
  | "browser_session_assist_timeout"
  | "browser_session_stop"
  // Long-running generation — pause/resume on big sub-agent runs
  | "long_running_generation_requested"
  | "long_running_generation_resolved"
  | "long_running_generation_timeout"
  | "long_running_generation_stopped"
  | "long_running_generation_auto_stopped"
  | "long_running_generation_auto_resolved"
  // Progress verifier — oversight for max-effort silent-unbounded runs
  | "progress_verifier_intervened"
  | "sub_agent_table_compute_nudged"
  // A coordinator passed its last delegation's answer on as it stands, or asked to with none to pass
  // on (agent/sub-agent-relay.ts)
  | "sub_agent_delegation_relayed"
  | "sub_agent_relay_refused"
  // A run's final answer the output cap cut was continued (agent/answer-continuation.ts)
  | "sub_agent_answer_continued"
  // Max-effort turn oversight — orchestrator-level re-plan / never-empty floor
  | "turn_oversight_redirected"
  | "turn_oversight_floor"
  // Per-delegation language normalization (work internally in English)
  | "delegation_task_normalized_to_english"
  // Turn watchdog delivered best-available content instead of an empty error
  | "turn_timeout_recovered"
  // Mid-turn user steering — fold user guidance into a running turn
  | "turn_steering_enqueued"
  | "turn_steering_injected"
  // A message steered in after the answer was written ended its polish (QA, rewrite) and was read in the same turn
  | "turn_steering_polish_cut"
  | "sub_agent_steering_injected"
  // A piece of a paused fan-out read the note its caller sent it (the resuming call's `tell`)
  | "sub_agent_caller_note_injected"
  // A fan-out paused its wait for a steering message, and a later call resumed it (agent/steering-checkpoint.ts)
  | "steering_checkpoint"
  | "steering_checkpoint_resumed"
  // A delegated run wound down because its caller asked it to wrap up after the user's message
  | "sub_agent_wound_down_by_caller"
  // Structured user input — a tool's question and how it ended (agent/user-input-broker.ts)
  | "user_input_requested"
  | "user_input_resolved"
  | "assistant_text_with_tool_calls_suppressed"
  | "tool_loop_detected"
  // Config proposals & self-improvement
  | "config_proposal_created"
  | "config_proposal_applied"
  | "config_proposal_rejected"
  // Swarm self-authoring: a durable agent/scene/job shard written + applied live
  | "swarm_shard_authored"
  | "swarm_shard_author_rejected"
  | "self_improvement_applied"
  // Tool development & self-improvement
  | "tool_dev_session_started"
  | "tool_dev_session_completed"
  | "tool_dev_session_terminated"
  | "tool_deployed"
  | "tool_promotion_nominated"
  | "tool_promoted"
  | "tool_promotion_rejected"
  | "capability_gap_detected"
  | "capability_gap_proposal"
  | "gap_confirmed_closed"
  | "self_improvement_dev_started"
  | "self_improvement_completed"
  | "self_improvement_deploy_failed"
  | "skill_authored"
  | "skill_distilled"
  | "skill_distill_declined"
  | "user_correction_detected"
  | "enforcement_hook_fired"
  | "best_of_two_decided"
  | "harness_lab_run_completed"
  | "harness_lab_proposal_created"
  | "skill_patched"
  | "skill_rolled_back"
  | "skill_outcome_recorded"
  | "skill_retired"
  | "skill_eval_contamination_skipped"
  | "skill_promoted_to_scene"
  | "skill_promotion_rolled_back"
  | "user_model_updated"
  | "memory_curation_nudge"
  | "tool_pipeline_executed"
  | "ephemeral_cleanup"
  | "a2a_messages_delivered"
  | "task_checkpoint_created"
  | "task_checkpoint_paused"
  | "task_checkpoint_resumed"
  | "task_checkpoint_completed"
  | "delegate_agent_pinned"
  | "delegation_routing_filtered_artifact_incapable"
  | "delegation_bidding_filtered_artifact_incapable"
  | "delegation_routing_filtered_research_incapable"
  | "delegation_bidding_filtered_research_incapable"
  | "delegation_routing_filtered_capability_incapable"
  // A request to make a file of a named format: a candidate that can write it was put ahead of the
  // router's pick, which cannot.
  | "delegation_routing_format_producer_first"
  | "delegation_routing_filtered_no_user_file"
  | "delegation_bidding_filtered_capability_incapable"
  | "delegation_bidding_filtered_meta_factory"
  | "delegation_bidding_filtered_unqualified"
  | "routing_query_translated"
  | "routing_catalog_translated"
  | "delegation_explicit_redirected_research_incapable"
  | "delegation_research_candidate_selected"
  | "delegation_render_research_redirect_skipped"
  // On a flagged turn, a step whose first agent only reads the open browser tab runs the other
  // agents it names first; the tab readers wait behind them until a browser has been driven.
  | "delegation_tab_reader_demoted"
  | "delegation_tab_reader_held"
  // An agent that only reads the open browser tab saw nothing but the browser's empty page: failed.
  | "delegation_tab_reader_saw_blank_tab"
  | "delegation_routing_embedding_degraded"
  | "delegation_routing_shortened_recovered"
  | "delegation_routing_under_threshold_run"
  | "delegation_depth_ceiling_enforced"
  | "delegation_halted_operator_stop"
  | "delegation_halted_partial_evidence"
  // orchestration.loopAwareDelegation (b): a run of an agent that already looped this turn was
  // handed the looped calls in its context (agent/delegation-loop-notes.ts).
  | "delegation_prior_loop_noted"
  | "delegation_coordinator_recursion_blocked"
  | "delegation_routing_rounds_exhausted"
  | "delegation_result_reused"
  // Task-lease coordination backend (Redis) unreachable in clustered mode — the
  // delegation was refused rather than misreported as contention (DST-102).
  | "delegation_lease_backend_unavailable"
  // Mission budget envelope could not fit a child's reserve (BUD-203). In shadow
  // mode this is observational; in enforce mode the delegation was refused.
  | "mission_budget_refused"
  // Provider endpoint capacity saturated at admission (CAP-204). Shadow =
  // observational; enforce = the delegation was refused after the wait budget.
  | "provider_admission_blocked"
  // Distributed session cancel (CTL-205): a cancel command was issued / the
  // owning process applied it (aborting the session's active turn).
  | "mission_cancelled_by_operator"
  | "mission_cancel_unconfirmed"
  | "session_cancel_requested"
  | "session_cancel_applied"
  // Task-graph ledger entry cap reached — oldest completed-node records were
  // explicitly evicted (GRF-206 replaces silent blob truncation with this).
  | "task_graph_node_evicted"
  | "task_graph_interrupted_detected"
  // Two claims about the same canonical subject carry different values —
  // both marked disputed; EVD-302 routes material conflicts to verification.
  | "evidence_migration_parity"
  | "evidence_conflict_detected"
  // EVD-302 outcomes: a dispute resolved decisively (authority/recency
  // supersession, losers retained in the log) or found MATERIAL — verification
  // work for the orchestrator, never a silent collapse.
  | "evidence_conflict_resolved"
  | "evidence_verification_needed"
  // QA-305: replayable map from the shipped answer to the ledger claims it
  // rests on (claim ids + validation states; disputedAsserted flags risk).
  | "answer_evidence_map"
  | "flow_plan_recorded"
  | "flow_verification_passed"
  | "flow_verification_repaired"
  // An artifact this turn produced failed its deterministic integrity check. Distinct
  // from flow_verification_repaired, which asserts a repair actually happened — the
  // detection and the fix must not share one event name or the trail claims a repair
  // that never ran.
  | "artifact_verification_failed"
  | "artifact_verification_unrepaired"
  // A file path the model mis-copied into its final answer (a dropped or doubled
  // character) was put back to the path the tool recorded. One event per distinct
  // repair, so the rate of rewritten answers can be measured.
  | "artifact_path_repaired"
  | "flow_high_stakes_unverified"
  | "plan_approval_requested"
  | "plan_approval_resolved"
  | "unverified_source_sensitive_answer_caveated"
  // Reuse-don't-re-research: nudged the orchestrator to refine from session evidence
  | "session_evidence_reuse_nudged"
  // Deliverable self-consistency gate (plan-less internal-consistency check before delivery)
  | "deliverable_consistency_passed"
  | "deliverable_consistency_repaired"
  // The consistency verdict came back empty or unparseable: no verdict, never a pass.
  | "deliverable_consistency_unverified"
  // The consistency verdict FAILED and no repair came back: shipped as it was, never a pass.
  | "deliverable_consistency_failed"
  | "warden:tool_dev_stuck"
  | "warden:tool_dev_runaway"
  // Infrastructure health
  | "docker_daemon_unreachable"
  // Observability
  | "turn_scorecard"
  | "coverage_shortfall_resynthesis"
  | "sub_agent_assistant_text_with_tool_calls_suppressed"
  | "sub_agent_tool_loop_detected"
  // The loop brake withdrew a call (agents.performance.loopBrake): {action, tool, repeats, answered, sinceWrite,
  // page?: true when it was a page loaded again by its address}.
  | "sub_agent_tool_loop_enforced"
  | "sub_agent_synthesis_forced"
  | "hallucinated_truncation_bypass"
  | "trajectory_cache_hit"
  | "trajectory_cache_used"
  | "trajectory_cache_invalidated"
  // Federation (Stage 11) — cross-instance delegation
  | "federation_auth_failed"
  | "federation_capabilities_served"
  | "federation_delegate_started"
  | "federation_delegate_completed"
  | "federation_delegate_failed"
  | "federation_delegate_denied"
  | "federation_request_received"
  | "federation_request_completed"
  | "federation_request_failed"
  | "federation_search_served"
  | "federation_search_started"
  | "federation_search_completed"
  | "federation_peer_discovered"
  | "federation_peer_unreachable"
  // Self-improvement abuse detection (closes GAP-4)
  | "tier_escalation_attempt"
  | "self_improve_loop"
  // Multi-user auth (Wave A) + RBAC (Wave B)
  | "auth_user_created"
  | "auth_user_deleted"
  | "auth_user_password_reset"
  | "rbac_denied"
  // Account ids: sign-ins refused because of the account they would be, and the admin's account changes
  | "auth_account_refused"
  | "auth_oidc_account_refused"
  | "auth_oidc_unverified_email"
  | "auth_oidc_invalid_username"
  | "auth_oidc_username_conflict"
  | "auth_oidc_username_change_requested"
  | "auth_account_renamed"
  | "auth_account_retired"
  | "auth_account_username_released"
  | "auth_account_legacy_declined"
  // The account migration applied a plan (runtime/account-migration.ts)
  | "account_migration_applied"
  // Plugin SDK
  | "plugin_loaded"
  | "plugin_unloaded"
  | "plugin_tool_rejected"
  | "plugin_trust_verified"
  | "plugin_load_refused_untrusted"
  | "plugin_compat_risk"
  | "plugin_worker_started"
  | "plugin_worker_crashed"
  // Cost governance
  | "cost_budget_threshold"
  | "cost_budget_blocked"
  // Upload malware scanning
  | "upload_infected"
  | "upload_scan_failed"
  | "upload_oversize_rejected"
  // Tool embedding warm-up (Stage 12 / Open Interop)
  | "tool_embeddings_warmed"
  // MCP client (consumed servers) — runtime registry
  | "mcp_server_added"
  | "mcp_server_updated"
  | "mcp_server_removed"
  | "mcp_server_reconnected"
  | "mcp_server_connect_failed"
  // MCP server (we expose ourselves as an MCP endpoint)
  | "mcp_server_request"
  | "mcp_server_tool_called"
  | "mcp_server_tool_rejected"
  | "mcp_server_session_opened"
  | "mcp_server_session_closed"
  // A2A — public Agent-to-Agent protocol
  | "a2a_request_received"
  | "a2a_request_failed"
  /** The public A2A agent card published the whole sub-agent roster (exposeAgents empty). */
  | "a2a_full_roster_exposed"
  | "a2a_task_completed"
  /** The legacy A2A route ignored an `autoApprove` from a role below gateway.overrides.autoApproveMinRole. */
  | "a2a_auto_approve_refused"
  | "a2a_peer_added"
  | "a2a_peer_removed"
  | "a2a_peer_unreachable";

export interface AuditEvent {
  id: string;
  timestamp: string; // ISO 8601
  type: AuditEventType;
  sessionId?: string;
  userId?: string;
  channel?: string;
  data: Record<string, unknown>;
  severity: "info" | "warn" | "error";
}
