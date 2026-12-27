import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getSkill,
  listSkillHistory,
  listSkillSupportFiles,
  listSkills,
  markSkillPromoted,
  parseSkillFile,
  patchSkill,
  readSkillSupportFile,
  recordSkillHoldoutOutcome,
  recordSkillOutcome,
  recordSkillOutcomeAsync,
  removeSkillSupportFile,
  reviseSkillSuccessToFailureAsync,
  rollbackSkillHistory,
  setSkillPinned,
  setSkillStatus,
  skillSuccessRate,
  SkillCredentialError,
  writeSkillSupportFile,
  writeSkill,
} from "../skills/store.js";
import { formatSkillGuidance, searchSkills } from "../skills/service.js";

describe("skill library store", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function workspace(): string {
    const dir = mkdtempSync(join(tmpdir(), "starlingai-skills-"));
    dirs.push(dir);
    return dir;
  }

  it("round-trips a skill through SKILL.md + meta", () => {
    const ws = workspace();
    const created = writeSkill(ws, {
      name: "Source-Grounded Research Packet",
      description: "Produce a cited report grounded in verified sources.",
      whenToUse: "When the user asks for a cited report or paper.",
      procedure: "1. Delegate to researcher to gather evidence.\n2. Verify with source_verifier.\n3. Draft with paper_author.",
      tags: ["research", "citations"],
      agents: ["researcher", "source_verifier", "paper_author"],
      tools: ["web_search", "share_evidence"],
      origin: "agent",
    });

    expect(created.frontmatter.slug).toBe("source-grounded-research-packet");
    expect(created.frontmatter.version).toBe(1);
    expect(created.frontmatter.status).toBe("draft");

    const loaded = getSkill(ws, created.frontmatter.slug);
    expect(loaded).not.toBeNull();
    expect(loaded?.frontmatter.name).toBe("Source-Grounded Research Packet");
    expect(loaded?.frontmatter.agents).toEqual(["researcher", "source_verifier", "paper_author"]);
    expect(loaded?.body).toContain("source_verifier");
    expect(loaded?.meta.origin).toBe("agent");
    expect(loaded?.meta.curatorManaged).toBe(false);
    expect(loaded?.meta.pinned).toBe(false);
    expect(loaded?.meta.patches).toBe(0);
  });

  it("bumps version on content change but preserves outcome stats", () => {
    const ws = workspace();
    const slug = writeSkill(ws, {
      name: "Nightly Backup Runbook",
      description: "Run the nightly backup.",
      procedure: "Step 1. snapshot. Step 2. upload.",
    }).frontmatter.slug;

    recordSkillOutcome(ws, slug, "success");
    recordSkillOutcome(ws, slug, "success");

    const updated = writeSkill(ws, {
      name: "Nightly Backup Runbook",
      description: "Run the nightly backup with verification.",
      procedure: "Step 1. snapshot. Step 2. upload. Step 3. verify checksum.",
    });

    expect(updated.frontmatter.version).toBe(2);
    expect(updated.meta.uses).toBe(2);
    expect(updated.meta.successes).toBe(2);

    // Re-writing identical content does not bump the version.
    const same = writeSkill(ws, {
      name: "Nightly Backup Runbook",
      description: "Run the nightly backup with verification.",
      procedure: "Step 1. snapshot. Step 2. upload. Step 3. verify checksum.",
    });
    expect(same.frontmatter.version).toBe(2);
  });

  it("graduates a draft to active after its first success", () => {
    const ws = workspace();
    const slug = writeSkill(ws, {
      name: "Triage Ops Alert",
      description: "Diagnose a failing service.",
      procedure: "Check journalctl, then restart the unit if safe.",
    }).frontmatter.slug;

    expect(getSkill(ws, slug)?.frontmatter.status).toBe("draft");
    recordSkillOutcome(ws, slug, "success");
    expect(getSkill(ws, slug)?.frontmatter.status).toBe("active");
    expect(skillSuccessRate(getSkill(ws, slug)!.meta)).toBe(1);
  });

  it("records outcomes asynchronously and graduates a draft on first success", async () => {
    const ws = workspace();
    const slug = writeSkill(ws, {
      name: "Async Outcome Skill",
      description: "Verify async outcome recording.",
      procedure: "Do the steps that should be tracked asynchronously here.",
    }).frontmatter.slug;

    await recordSkillOutcomeAsync(ws, slug, "success");
    let loaded = getSkill(ws, slug)!;
    expect(loaded.meta.uses).toBe(1);
    expect(loaded.meta.successes).toBe(1);
    expect(loaded.frontmatter.status).toBe("active"); // graduated

    await recordSkillOutcomeAsync(ws, slug, "failure");
    loaded = getSkill(ws, slug)!;
    expect(loaded.meta.uses).toBe(2);
    expect(loaded.meta.failures).toBe(1);
    expect(skillSuccessRate(loaded.meta)).toBe(0.5);
  });

  it("turns a recorded success into a failure when the person's next message corrected the turn", async () => {
    const ws = workspace();
    const slug = writeSkill(ws, {
      name: "Corrected Outcome Skill",
      description: "Verify a success can be revised.",
      procedure: "Do the steps whose outcome the person later corrected.",
    }).frontmatter.slug;
    await recordSkillOutcomeAsync(ws, slug, "success");
    await recordSkillOutcomeAsync(ws, slug, "success");
    recordSkillHoldoutOutcome(ws, slug, "success");

    await reviseSkillSuccessToFailureAsync(ws, slug);
    let loaded = getSkill(ws, slug)!;
    expect(loaded.meta).toMatchObject({ uses: 2, successes: 1, failures: 1 });
    await reviseSkillSuccessToFailureAsync(ws, slug, true);
    loaded = getSkill(ws, slug)!;
    expect(loaded.meta).toMatchObject({ holdoutUses: 1, holdoutSuccesses: 0 });

    // Nothing left to revise: never below zero, never a failure out of nothing.
    await reviseSkillSuccessToFailureAsync(ws, slug);
    await reviseSkillSuccessToFailureAsync(ws, slug);
    await reviseSkillSuccessToFailureAsync(ws, slug, true);
    loaded = getSkill(ws, slug)!;
    expect(loaded.meta).toMatchObject({ uses: 2, successes: 0, failures: 2, holdoutUses: 1, holdoutSuccesses: 0 });
  });

  it("rejects credential-shaped content", () => {
    const ws = workspace();
    expect(() =>
      writeSkill(ws, {
        name: "Bad Skill",
        description: "Logs into the portal.",
        procedure: "Use password=hunter2 to log in to the admin panel and proceed.",
      }),
    ).toThrow(SkillCredentialError);
    expect(listSkills(ws)).toHaveLength(0);
  });

  it("patches SKILL.md in place and tracks patch metadata", () => {
    const ws = workspace();
    const slug = writeSkill(ws, {
      name: "Release Checklist",
      description: "Prepare a release safely.",
      procedure: "1. Build the package.\n2. Publish the package.",
      origin: "distilled",
    }).frontmatter.slug;

    const patched = patchSkill(ws, slug, {
      oldString: "2. Publish the package.",
      newString: "2. Run smoke tests.\n3. Publish the package.",
    });

    expect(patched.frontmatter.version).toBe(2);
    expect(patched.body).toContain("Run smoke tests");
    expect(patched.meta.patches).toBe(1);
    expect(patched.meta.lastPatchedAt).toBeTruthy();
  });

  it("patches in a line with dollar signs as it was given", () => {
    const ws = workspace();
    const slug = writeSkill(ws, {
      name: "Rename Files",
      description: "Rename files in a batch.",
      procedure: "1. List the files.\n2. Rename them.",
      origin: "distilled",
    }).frontmatter.slug;
    // Read as patterns, "$$" lost a dollar and "$'" put the rest of the skill into the line.
    const line = "1. In the Makefile: for f in $$FILES; do echo $$f; done # $& $'";

    expect(patchSkill(ws, slug, { oldString: "1. List the files.", newString: line }).body).toContain(`${line}\n2. Rename them.`);
  });

  it("records patch history and rolls back SKILL.md without reusing old version numbers", () => {
    const ws = workspace();
    const slug = writeSkill(ws, {
      name: "Release Rollback Checklist",
      description: "Prepare a release safely with rollback coverage.",
      procedure: "1. Build the package.\n2. Publish the package.",
      origin: "distilled",
    }).frontmatter.slug;

    patchSkill(ws, slug, {
      oldString: "2. Publish the package.",
      newString: "2. Run smoke tests.\n3. Publish the package.",
    });
    const history = listSkillHistory(ws, slug);
    expect(history[0]?.action).toBe("patch");
    expect(history[0]?.filePath).toBe("SKILL.md");

    const rolledBack = rollbackSkillHistory(ws, slug, history[0]?.id);
    expect(rolledBack.frontmatter.version).toBe(3);
    expect(rolledBack.body).toContain("2. Publish the package.");
    expect(rolledBack.body).not.toContain("Run smoke tests");
    expect(rolledBack.meta.patches).toBe(2);
    expect(listSkillHistory(ws, slug)[0]?.action).toBe("rollback");
  });

  it("writes and removes support files only under allowed skill subdirectories", () => {
    const ws = workspace();
    const slug = writeSkill(ws, {
      name: "Provider Debugging",
      description: "Diagnose provider failures.",
      procedure: "Check config, reproduce the request, and verify the provider response.",
    }).frontmatter.slug;

    writeSkillSupportFile(ws, slug, "references/provider-errors.md", "# Provider Errors\n\nUse provider logs as evidence.");
    expect(listSkillSupportFiles(ws, slug)).toEqual(["references/provider-errors.md"]);

    patchSkill(ws, slug, {
      filePath: "references/provider-errors.md",
      oldString: "provider logs",
      newString: "gateway and provider logs",
    });
    expect(getSkill(ws, slug)?.meta.patches).toBe(2);

    removeSkillSupportFile(ws, slug, "references/provider-errors.md");
    expect(listSkillSupportFiles(ws, slug)).toEqual([]);
    expect(() => writeSkillSupportFile(ws, slug, "../escape.md", "nope")).toThrow(/traversal|relative|escapes/i);
    expect(() => writeSkillSupportFile(ws, slug, "notes.md", "nope")).toThrow(/directory/i);
    expect(() => writeSkillSupportFile(ws, slug, "references/secret.md", "api_key=abc123")).toThrow(SkillCredentialError);
  });

  it("can roll back support-file creation and removal", () => {
    const ws = workspace();
    const slug = writeSkill(ws, {
      name: "Provider Rollback Debugging",
      description: "Diagnose provider failures with reusable support notes.",
      procedure: "Check config, reproduce the request, and verify provider response details.",
    }).frontmatter.slug;

    writeSkillSupportFile(ws, slug, "references/provider-errors.md", "Provider 429 means retry after backoff.");
    expect(readSkillSupportFile(ws, slug, "references/provider-errors.md")).toContain("429");
    rollbackSkillHistory(ws, slug);
    expect(listSkillSupportFiles(ws, slug)).toEqual([]);

    writeSkillSupportFile(ws, slug, "references/provider-errors.md", "Provider 429 means retry after backoff.");
    removeSkillSupportFile(ws, slug, "references/provider-errors.md");
    expect(listSkillSupportFiles(ws, slug)).toEqual([]);
    rollbackSkillHistory(ws, slug);
    expect(readSkillSupportFile(ws, slug, "references/provider-errors.md")).toContain("retry after backoff");
  });

  it("prevents pinned skills from being archived or deleted through lifecycle APIs", () => {
    const ws = workspace();
    const slug = writeSkill(ws, {
      name: "Precious Runbook",
      description: "A user-protected runbook.",
      procedure: "Keep these steps available and protected from lifecycle pruning.",
    }).frontmatter.slug;

    expect(setSkillPinned(ws, slug, true)).toBe(true);
    expect(setSkillStatus(ws, slug, "archived")).toBe(false);
    expect(getSkill(ws, slug)?.frontmatter.status).toBe("draft");
    expect(getSkill(ws, slug)?.meta.pinned).toBe(true);
  });

  it("parses an externally authored minimal SKILL.md", () => {
    const raw = ["---", "name: External Skill", "description: Does a useful thing", "---", "", "Body with the actual steps."].join("\n");
    const { frontmatter, body } = parseSkillFile(raw, "external-skill");
    expect(frontmatter.name).toBe("External Skill");
    expect(frontmatter.slug).toBe("external-skill");
    expect(frontmatter.version).toBe(1);
    expect(frontmatter.status).toBe("active");
    expect(frontmatter.whenToUse).toBe("Does a useful thing");
    expect(body).toContain("actual steps");
  });

  // Rewriting a skill kept the injected counts but dropped the held-out arm, so every rewrite
  // restarted the lift measurement, and a promoted skill lost the pointer its rollback needs.
  it("a rewrite keeps the held-out arm, the promotion pointer and the evidence the skill was learned from", () => {
    const ws = workspace();
    const learnedFrom = { basis: "qa_pass", steps: ["S2"], why: "Verified before drafting.", confidence: "high" as const };
    const slug = writeSkill(ws, {
      name: "Measured Procedure",
      description: "A skill with lift measurements.",
      procedure: "1. Gather. 2. Verify. 3. Draft.",
      origin: "distilled",
      learnedFrom,
    }).frontmatter.slug;
    recordSkillOutcome(ws, slug, "success");
    recordSkillHoldoutOutcome(ws, slug, "success");
    recordSkillHoldoutOutcome(ws, slug, "failure");
    markSkillPromoted(ws, slug);

    writeSkill(ws, {
      name: "Measured Procedure",
      description: "A skill with lift measurements.",
      procedure: "1. Gather. 2. Verify twice. 3. Draft.",
      learnedFrom: { ...learnedFrom, why: "A later write does not replace it." },
    });

    const meta = getSkill(ws, slug)!.meta;
    expect(meta).toMatchObject({ uses: 1, successes: 1, holdoutUses: 2, holdoutSuccesses: 1, promotedAtVersion: 1, learnedFrom });
    expect(meta.promotedToSceneAt).toEqual(expect.any(String));
  });
});

describe("skill library search + guidance", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function workspace(): string {
    const dir = mkdtempSync(join(tmpdir(), "starlingai-skills-"));
    dirs.push(dir);
    return dir;
  }

  it("matches a skill by keyword and excludes archived skills", async () => {
    const ws = workspace();
    writeSkill(ws, {
      name: "Source-Grounded Research Packet",
      description: "Produce a cited report grounded in verified sources.",
      whenToUse: "When the user asks for a cited research report.",
      procedure: "Delegate to researcher, verify citations, then draft the report.",
      tags: ["research", "citations"],
    });
    const archivedSlug = writeSkill(ws, {
      name: "Legacy Research Flow",
      description: "Old research approach.",
      procedure: "Outdated steps for research that no longer apply.",
    }).frontmatter.slug;
    setSkillStatus(ws, archivedSlug, "archived");

    const matches = await searchSkills(ws, "cited research report", { limit: 5 });
    expect(matches.length).toBeGreaterThan(0);
    expect(matches[0]?.skill.frontmatter.slug).toBe("source-grounded-research-packet");
    expect(matches.some((m) => m.skill.frontmatter.slug === archivedSlug)).toBe(false);
  });

  it("ranks a reliable skill above an unreliable one for an equal keyword match", async () => {
    const ws = workspace();
    const reliable = writeSkill(ws, {
      name: "Nightly Backup Runbook",
      description: "Run the nightly backup.",
      procedure: "Snapshot the database, then upload the archive to storage.",
    }).frontmatter.slug;
    const flaky = writeSkill(ws, {
      name: "Nightly Backup Routine",
      description: "Run the nightly backup.",
      procedure: "Snapshot the database, then upload the archive to storage.",
    }).frontmatter.slug;

    for (let i = 0; i < 5; i++) recordSkillOutcome(ws, reliable, "success");
    recordSkillOutcome(ws, flaky, "success");
    for (let i = 0; i < 4; i++) recordSkillOutcome(ws, flaky, "failure");

    const matches = await searchSkills(ws, "nightly backup", { limit: 5 });
    expect(matches[0]?.skill.frontmatter.slug).toBe(reliable);
  });

  it("surfaces an agent's own tagged skills on a weak task match (agent-scoped boost)", async () => {
    const ws = workspace();
    writeSkill(ws, {
      name: "Remote Disk Cleanup",
      description: "Free space on a remote host by clearing logs and caches.",
      whenToUse: "When a server is low on disk space.",
      procedure: "SSH in, run df -h, identify large files, then clear /var/log and apt caches.",
      agents: ["shell_agent"],
    });

    // A query unrelated to the skill content → keyword base ≈ 0.
    const query = "translate this document into French";
    const slug = "remote-disk-cleanup";

    // Without the agent hint, the unrelated skill is below threshold.
    const without = await searchSkills(ws, query, {});
    expect(without.some((m) => m.skill.frontmatter.slug === slug)).toBe(false);

    // With the owning agent, the boost + relaxed threshold surfaces it.
    const withAgent = await searchSkills(ws, query, { agent: "shell_agent" });
    expect(withAgent.some((m) => m.skill.frontmatter.slug === slug)).toBe(true);

    // A different (untagged) agent does not get the boost.
    const otherAgent = await searchSkills(ws, query, { agent: "researcher" });
    expect(otherAgent.some((m) => m.skill.frontmatter.slug === slug)).toBe(false);
  });

  it("formats a Learned Procedures guidance block", async () => {
    const ws = workspace();
    writeSkill(ws, {
      name: "Source-Grounded Research Packet",
      description: "Produce a cited report grounded in verified sources.",
      whenToUse: "When the user asks for a cited research report.",
      procedure: "Delegate to researcher, verify citations, then draft the report.",
      agents: ["researcher", "paper_author"],
    });

    const guidance = await formatSkillGuidance(ws, "write me a cited research report");
    expect(guidance).toContain("## Learned Procedures");
    expect(guidance).toContain("Source-Grounded Research Packet");
    expect(guidance).toContain("researcher");
  });

  it("matches and injects compact support-file snippets", async () => {
    const ws = workspace();
    const slug = writeSkill(ws, {
      name: "Provider Incident Runbook",
      description: "Diagnose provider incidents from reusable evidence.",
      whenToUse: "When a model provider behaves unexpectedly.",
      procedure: "Check the provider config and reproduce the failing request.",
    }).frontmatter.slug;
    writeSkillSupportFile(ws, slug, "references/qwen-rate-limits.md", "Qwen 429 responses usually require exponential backoff and model availability checks.");

    const matches = await searchSkills(ws, "qwen 429", { limit: 3 });
    expect(matches[0]?.skill.frontmatter.slug).toBe(slug);

    const guidance = await formatSkillGuidance(ws, "qwen 429 provider response", { maxChars: 1200 });
    expect(guidance).toContain("Support references/qwen-rate-limits.md");
    expect(guidance).toContain("exponential backoff");
  });
});
