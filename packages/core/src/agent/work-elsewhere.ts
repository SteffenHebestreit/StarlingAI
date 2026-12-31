/**
 * What a turn did outside this workspace: on a desktop an agent operates, on a computer the person linked, on a host
 * reached over SSH, in a service such as Grafana. Nothing of it ever stands among this workspace's files, and a picture
 * an agent took of its browser is not the file somebody asked for (artifact-metadata.ts isScreenshot).
 *
 * "No file here" can therefore mean that the work is done or that it is missing, and the tools that ran do not tell the
 * two apart. In the live check of 2026-12-30 "write a line in the editor that is open on my computer" ended with a page
 * that shows an editor, built here because no file had come up. Building nothing at all in a turn that touched another
 * machine left out the report somebody wanted about that machine. The request tells them apart, in any language, so the
 * routing tier reads it, where the runtime is about to build something by itself or to deny that a file was saved.
 * Both are rare, and so is the call.
 */
import type { ChatProvider } from "../providers/index.js";
import type { LLMMessage } from "../providers/lmstudio.js";
import { linkedComputersNamed } from "../tools/linked-computers.js";
import type { SwarmTaskAttempt, ToolContext } from "../tools/registry.js";
import { OTHER_MACHINE_WRITING_TOOLS } from "../tools/delegation-artifact-classification.js";
import { namesArtifactFile } from "./deliverable-intent.js";
import { routingTierVerdict } from "./routing-tier-verdict.js";

type TurnContext = Pick<ToolContext, "swarmState" | "userId" | "identity">;

const OTHER_MACHINE_TOOL = /^(?:computer|vscode|ssh|ansible)_/;
const TEXT_CHARS = 1_500;
const TASK_CHARS = 240;
const MAX_TASKS = 8;
const NO_FILE_MADE = "No file was made in the workspace.";
const NOTHING_TO_MAKE = "or when nothing is to be made.";
const MAX_FILES = 12;

/** Every agent's run this turn started, nested ones included. The main assistant holds none of the tools in question. */
function turnRuns({ swarmState }: TurnContext): Array<{ task: string; run: SwarmTaskAttempt }> {
  return Object.values(swarmState?.tasks ?? {}).flatMap((task) => task.attempts
    // Finished tasks of the turn before stand in the same record.
    .filter((run) => run.startedAt >= swarmState!.startedAt)
    .map((run) => ({ task: task.title, run })));
}

const turnedElsewhere = (run: SwarmTaskAttempt): boolean =>
  (run.toolNames ?? []).some((tool) => OTHER_MACHINE_TOOL.test(tool) || OTHER_MACHINE_WRITING_TOOLS.has(tool));

export const STILL_TO_BE_MADE_SYSTEM = [
  "An AI assistant has a workspace of its own, where it makes files for a person: documents, tables, pictures, pages, apps. Its helpers can also work on other machines: on the screen or the command line of one of the person's own computers, on a server over SSH, in a web browser, in a service such as Grafana. What they write, change or open there never shows in the workspace.",
  `You see the person's message, what the helpers did, and the answer the assistant is about to send. ${NO_FILE_MADE}`,
  "Decide ONE thing: does the message ask for something that has to be made in the workspace and is therefore still missing?",
  "Answer 'no' when the message names another machine, the person's own computer or a service as the place where something is to be written, created, changed, saved, installed or opened. It belongs there, and nothing of it is missing in the workspace, also when it did not work, when that machine is off or when the person refused it.",
  `Answer 'no' as well when the message only wants to be told or shown something, when it wants a screenshot of a page or a screen, saved or not, ${NOTHING_TO_MAKE}`,
  "Answer 'yes' when the message asks for a document, a copy of a file, a presentation, a report, a table, a drawing, a page, a game or an app and names no other machine or service as its place. A machine, a service or a web page where only its content is to be read or looked up is not its place. What the answer says about it or shows of it changes nothing.",
  "Reply with EXACTLY one line and nothing else: 'VERDICT: yes' or 'VERDICT: no'.",
].join("\n");

export interface TurnSoFar {
  /** What was said before this turn (draft-sources.ts conversationBefore). "Yes, please" asks for what stands there. */
  earlier: string;
  /** The request as they typed it, with what they wrote while the turn ran (delegation-user-words.ts userWordsLines). */
  personsWords: string;
  /** Their linked computers, as linkedComputersNamed says them. */
  computers: string;
  runs: ReadonlyArray<{ task: string; agent: string; elsewhere: boolean; ended: string }>;
  /** Pictures of web pages the helpers took. */
  pictures: number;
  /** The files written in this turn: made, fetched or edited, by an agent's record or named in the message or the answer. */
  written: readonly string[];
  /** Those the person said no to, or nobody approved (unwritten-file-claims.ts turnDeclinedFiles). */
  declined: readonly string[];
  answer: string;
}

const listed = (files: readonly string[]): string =>
  files.length > MAX_FILES ? `${files.slice(0, MAX_FILES).join(", ")} and ${files.length - MAX_FILES} more` : files.join(", ");

export function buildStillToBeMadeMessages({ earlier, personsWords, computers, runs, pictures, written, declined, answer }: TurnSoFar): LLMMessage[] {
  const did = runs.slice(-MAX_TASKS).map(({ task, agent, elsewhere, ended }) =>
    `- ${agent}${elsewhere ? ", on another machine" : ""} (${ended}): ${task.replace(/\s+/g, " ").slice(0, TASK_CHARS)}`);
  if (pictures > 0) did.push(`- ${pictures === 1 ? "One picture" : `${pictures} pictures`} of web pages taken`);
  // Told of them alone, the model still called for the report that stood there, in 18 of 60 cases; with the rule, in none.
  const facts = [
    written.length > 0 ? `Written in the workspace: ${listed(written)}. No other file was made there.` : NO_FILE_MADE,
    ...(declined.length > 0 ? [`Not approved by the person, and so not to be made: ${listed(declined)}.`] : []),
  ].join(" ");
  // Worded as measured: "everything it asks for was not approved" left the model with 6 wrong answers of 110, "the file" with none.
  const settled = written.length > 0 ? `everything it asks for stands among the files written in the workspace${declined.length > 0 ? " or was not approved" : ""}`
    : declined.length > 0 ? "the file it asks for is the one that was not approved" : undefined;
  const system = STILL_TO_BE_MADE_SYSTEM.replace(NO_FILE_MADE, () => facts)
    .replace(NOTHING_TO_MAKE, settled ? `when nothing is to be made, or when ${settled}.` : NOTHING_TO_MAKE);
  return [
    { role: "system", content: system },
    {
      role: "user",
      content: [
        ...(earlier ? [`Earlier in this conversation:\n${earlier}`] : []),
        `Message:\n${personsWords}`,
        ...(computers ? [`The person's own computers the helpers can work on: ${computers}`] : []),
        `What the helpers did:\n${did.join("\n") || "- nothing"}`,
        `Answer about to be sent:\n${answer.slice(0, TEXT_CHARS)}`,
      ].join("\n\n"),
    },
  ];
}

export interface TurnElsewhere {
  /**
   * The answer says a file was saved, and none came up here: whether it is missing. `wantsFile`: the request asks for one
   * to be made or changed, as far as a list of verbs knows. It does not know "leg mir einen Bericht an", so where an agent
   * worked elsewhere the request is read all the same.
   */
  fileIsMissing(answer: string, wantsFile: boolean): Promise<boolean>;
  /** The runtime is about to build what no agent has made: whether nothing is to be built here for this request. */
  nothingToBuildHere(answer: string): Promise<boolean>;
}

/** The two questions a turn's last checks ask. The model reads the request once, and again when the person adds to it, which
 *  can ask for something else or say where it belongs, or when a file has come up here since. Without a verdict what an agent
 *  did elsewhere is not denied, and nothing is built where something points elsewhere. */
export function turnElsewhere(turn: {
  ctx: TurnContext;
  earlier: () => string;
  personsWords: () => string;
  /** An agent of this turn did something on another machine (turn-change-request.ts turnWorkedElsewhere). */
  workedElsewhere: () => boolean;
  /** Pictures of the browser this turn's agents took. */
  pictures: () => number;
  /** The files written in this turn: made, fetched or edited. One that no agent has on record is found where the text names it, and
   *  stands before the others. */
  filesWritten: (text: string) => string[];
  /** Those the person declined in this turn, or nobody approved (unwritten-file-claims.ts turnDeclinedFiles). */
  filesDeclined: () => string[];
  signal: AbortSignal;
  provider?: () => ChatProvider;
}): TurnElsewhere {
  const { ctx, earlier, personsWords, workedElsewhere, pictures, filesWritten, filesDeclined, signal, provider } = turn;
  let asked: { about: string; verdict: Promise<boolean | undefined> } | undefined;
  const stillToBeMade = (answer: string): Promise<boolean | undefined> => {
    const words = personsWords();
    const written = filesWritten(`${words}\n${answer}`), declined = filesDeclined();
    const about = JSON.stringify([words, written, declined]);
    if (asked?.about !== about) {
      asked = {
        about,
        verdict: routingTierVerdict("work_elsewhere_judge", buildStillToBeMadeMessages({
          earlier: earlier(),
          personsWords: words,
          computers: linkedComputersNamed(ctx),
          runs: turnRuns(ctx).map(({ task, run }) => ({ task, agent: run.agentName, elsewhere: turnedElsewhere(run), ended: run.status })),
          pictures: pictures(),
          written,
          declined,
          answer,
        }), signal, provider),
      };
    }
    return asked.verdict;
  };
  const nothingPointsElsewhere = (): boolean =>
    pictures() === 0 && linkedComputersNamed(ctx) === "" && !turnRuns(ctx).some(({ run }) => turnedElsewhere(run));
  return {
    // A claim counts only where somebody can have made it true. A picture does so for few, and only the model can tell which. So does
    // an edit for "changed it in the file": it leaves no attachment. A file the answer names stands here, or the claim is false.
    fileIsMissing: async (answer, wantsFile) => (workedElsewhere() || pictures() > 0
      || (wantsFile && !namesArtifactFile(answer) && filesWritten(`${personsWords()}\n${answer}`).length > 0)
      ? await stillToBeMade(answer) : undefined) ?? (wantsFile && !workedElsewhere()),
    // Asked before every build: a word list calls the request one, and "Rechner", "Server" or "App" stand in many that
    // want nothing built. A computer nobody has turned to counts as well: it may be off. What the person declined is not
    // built after all: of the customer list they did not want fetched, a build could only make one up.
    nothingToBuildHere: async (answer) => filesDeclined().length > 0 || !((await stillToBeMade(answer)) ?? nothingPointsElsewhere()),
  };
}
