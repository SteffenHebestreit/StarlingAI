/**
 * The main assistant's custom instructions as the managed system prompt renders them
 * (agent/session.ts defaultSystemPrompt): agents.mainAssistant.customInstructions, then every
 * section of agents.mainAssistant.customInstructionSections that is on, a blank line between, all
 * under the one "## Main Assistant Custom Instructions" heading. With no section on, the block is
 * customInstructions alone, so the prompt is byte for byte what it was before sections existed.
 *
 * Sections are sorted by their ids, by plain string comparison (code point order for the ASCII ids
 * the schema allows), never by a locale or by the order the shards set them in: the prompt is the
 * head of every orchestrator call and the key of its KV cache, so one config must give the same
 * bytes on every machine.
 *
 * They reach what customInstructions reaches: the orchestrator's managed prompt, the warm-keeper's
 * heads built from it, and a forced synthesis unless orchestration.leanSynthesisPrompt is on. Not
 * sub-agents, temporary agents, the receptionist, the lean synthesis prompt, or a session created
 * with a system prompt of its own.
 */
import type { Config } from "../config/schema.js";

export interface CustomInstructionSection {
  id: string;
  /** Trimmed, never empty. */
  text: string;
}

type MainAssistant = Config["agents"]["mainAssistant"];

/** What these read of a config. A test double of the loader may leave the sections out. */
export interface MainAssistantInstructions {
  agents: { mainAssistant: Partial<Pick<MainAssistant, "customInstructions" | "customInstructionSections">> };
}

function byCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The sections that are on (a text that is not empty once trimmed), sorted by id. */
export function customInstructionSectionList(config: MainAssistantInstructions): CustomInstructionSection[] {
  const sections = config.agents.mainAssistant.customInstructionSections ?? {};
  return Object.keys(sections)
    .sort(byCodePoint)
    .map((id) => ({ id, text: sections[id]?.text.trim() ?? "" }))
    .filter((section) => section.text.length > 0);
}

/** customInstructions, then every section that is on, a blank line between; "" when there is none. */
export function mainAssistantInstructionsBlock(config: MainAssistantInstructions): string {
  return [config.agents.mainAssistant.customInstructions?.trim() ?? "", ...customInstructionSectionList(config).map((section) => section.text)]
    .filter((text) => text.length > 0)
    .join("\n\n");
}
