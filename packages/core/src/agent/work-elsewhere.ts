/**
 * Work on another machine: a desktop an agent operates, a computer the person linked, a host reached over SSH.
 *
 * What is made there never stands among this workspace's files, so a check that takes "no file here" for "not
 * done" asks this module first. In the live check of 2026-12-30 "write a line in the editor that is open on my
 * computer" ended with a page that shows an editor, built here because no file had come up.
 */
import { OTHER_MACHINE_WRITING_TOOLS } from "../tools/delegation-artifact-classification.js";
import { namesLinkedComputer } from "../tools/linked-computers.js";
import type { ToolContext } from "../tools/registry.js";

type TurnContext = Pick<ToolContext, "swarmState" | "userId" | "identity">;

const OTHER_MACHINE_TOOL = /^(?:computer|vscode|ssh|ansible)_/;

/** The tools called by every agent this turn started, nested ones included. The main assistant holds none of these. */
function turnTools({ swarmState }: TurnContext): string[] {
  return Object.values(swarmState?.tasks ?? {})
    .flatMap((task) => task.attempts)
    // Finished tasks of the turn before stand in the same record.
    .filter((attempt) => attempt.startedAt >= swarmState!.startedAt)
    .flatMap((attempt) => attempt.toolNames ?? []);
}

/** This turn called a tool that can make a file on another machine: whether a report of one is true does not show here. */
export function wroteElsewhere(ctx: TurnContext): boolean {
  return turnTools(ctx).some((tool) => OTHER_MACHINE_WRITING_TOOLS.has(tool));
}

/** Nothing is to be built here for it by the runtime itself: the turn turned to another machine, or `said`, the request
 *  and the answer to it, names a computer the person linked. One that is off is not turned to at all. */
export function belongsElsewhere(said: readonly string[], ctx: TurnContext): boolean {
  return turnTools(ctx).some((tool) => OTHER_MACHINE_TOOL.test(tool)) || namesLinkedComputer(said.join("\n"), ctx);
}
