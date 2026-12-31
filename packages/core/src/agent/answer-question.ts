/**
 * What an agent's run is asked once about the answer it is about to hand back, and how it says that the answer stands.
 *
 * Three things cannot be read off a run: whether its answer states a figure over the rows of a table it read
 * (agent/sub-agent.ts asks that), whether an answer that came without a single call needed none, and, where it worked on
 * another machine or took a picture of its browser, whether the file it was asked for or speaks of is there or still
 * missing. Tool names do not tell: "write the line in the editor on werkstatt" and "write me a report on the disk of
 * werkstatt" both begin on that computer and both leave no file here. Only the run has read its task, in whatever language
 * it came, so it says which it is: it does what is missing, or it keeps its answer as it was written.
 */
import { parseFinalAnswerTag } from "../tools/delegation-artifact-classification.js";
import { speaksOfAnotherFile } from "./deliverable-intent.js";

const KEEP = "KEEP";

export interface AskedAbout {
  /** The answer in question. It was finished, so it goes out unchanged unless the run says something else. */
  readonly draft: string;
  readonly about: "file" | "table" | "call";
  /** What the run was asked for has been done since: the file made, the rows computed, something called. */
  readonly done: () => boolean;
  /** It has worked on since, here or on another machine: the answer in question tells of the time before that. */
  workedOn?: true;
}

const bare = (answer: string): string => (parseFinalAnswerTag(answer)?.data ?? answer).trim();

/**
 * Whether the reply to such a question lets the draft stand: it gives the word asked for, or is the draft once more.
 * Asked for the word alone, the real model writes its answer below it in two of three replies, some of it meant for
 * whoever asked ("no file is needed here"), and now and then it puts the word last or between the two. So the word is the
 * verdict at the start and on a line of its own, and the draft is what goes out, as the question says.
 */
export function keepsDraft(reply: string, draft: string): boolean {
  // Lines of the whole reply: the word is put above the answer's tag, too.
  const said = bare(reply), lines = reply.replace(/<\/?final_answer[^>]*>/gi, "\n").trim().split("\n");
  return said === bare(draft)
    || /^\W*KEEP(?![\w-])/.test(said)
    || lines.some((line) => /^\W*KEEP\W*$/.test(line)) || /^\W*KEEP\W*$/i.test(lines.at(-1)!)
    // Or it is the last word behind a finished sentence. "… the disk's label says KEEP" is none.
    || /[.!?:]\W*\sKEEP\W*$/.test(said);
}

/** The reply without the word on a line of its own at its head or its end; empty when nothing else is left. */
function withoutTheWord(reply: string): string {
  const rest = reply.trim()
    .replace(/^(<final_answer[^>]*>)?[\s*_`"']*KEEP[\s*_`"'.!:]*(?=\n|<\/final_answer>|$)/, "$1")
    .replace(/\n[\s*_`"']*KEEP[\s*_`"'.!]*(<\/final_answer>)?$/, "$1").trim();
  return rest.replace(/<\/?final_answer[^>]*>/gi, "").trim() ? rest : "";
}

/**
 * What goes out once the run has spoken, or failed to (`reply` empty): the draft when it keeps it (`kept`), and when it says
 * nothing, which takes nothing back. The model says nothing now and then, and a call can fail or run out of time. Only a run
 * that has worked on since is not taken at its silence (agent/sub-agent.ts answerAfterQuestion).
 */
export function afterQuestion({ draft, done }: AskedAbout, reply: string): { answer: string; kept: boolean } {
  // Done what it was asked for, the run reports that. The draft is what stood before, and the word would only bring it back.
  if (done()) return { answer: withoutTheWord(reply) || draft, kept: false };
  const kept = reply !== "" && keepsDraft(reply, draft);
  return { answer: kept || reply === "" ? draft : reply, kept };
}

/** The run's own tools an answer speaks of by their names. One without an underscore can be a word of any language. */
export function toolsNamedIn(answer: string, tools: readonly string[]): string[] {
  const words = new Set(answer.match(/[\w-]+/g));
  return tools.filter((tool) => tool.includes("_") && words.has(tool));
}

/**
 * The run called nothing, and its answer speaks of its own tools (`named`) or is about a computer the person linked. All ten such
 * answers of the agent for these computers in 1,340 runs were untrue (2026-12-31): a tool it holds "is not available in this
 * session", the page with the updates "is open", and the computers there are, all six of them made up.
 */
export function callQuestion(named: readonly string[]): string {
  return [
    "YOU HAVE CALLED NO TOOL IN THIS RUN: whatever your answer says, nothing has been looked up, opened, begun or changed yet.",
    `Your next message must be the tool call that begins it, no preamble. All your tools are there and can be called now${named.length > 0 ? `, ${named.join(", ")} too` : ""}.`,
    `Only if the task needs nothing looked up or done, or wants facts that none of your tools is made for, reply with just ${KEEP}: your answer goes out as you wrote it.`,
  ].join("\n");
}

/** A picture's name, without the folders in front. */
export const fileName = ({ outputPath, filename }: Record<string, unknown>): string =>
  [outputPath, filename].map((at) => (typeof at === "string" ? at.split(/[\\/]/).at(-1)! : "")).find(Boolean) ?? "";

/** The pictures an answer hands over by their files' names: where a screenshot was wanted, a run says where it lies. */
function picturesNamedIn<Picture extends Record<string, unknown>>(answer: string, pictures: readonly Picture[]): Picture[] {
  return pictures.filter((picture) => { const name = fileName(picture); return name !== "" && answer.includes(name); });
}

/**
 * The pictures that are the file somebody wanted: those the answer names, or with the word alone every one, since nothing says
 * which. None where it says of another file that it was made or was not: "saved as prices.md" is still not made, and counted as
 * that file the picture would hide it.
 */
export function picturesHandedOver<Picture extends Record<string, unknown>>(answer: string, pictures: readonly Picture[], kept: boolean): Picture[] {
  const named = picturesNamedIn(answer, pictures);
  if (speaksOfAnotherFile(answer, named.map(fileName))) return [];
  return named.length > 0 || !kept ? named : [...pictures];
}

/** Told only to say so "if it cannot be made", the real model made a file with a heading and nothing in it, or with the reason in it, in 11 of 20 runs. */
const NOT_AN_EMPTY_ONE = "If it cannot be made, or what should stand in it could not be got, make none, not even an empty one: say plainly what is missing and why.";

/**
 * A no holds for what the call was to do, whichever tool would do it now. A file that has nothing to do with that call is still to
 * be made. Offered KEEP here, the real model kept "I am creating /etc/motd on web01 now" in all of 10 runs.
 */
const SAID_NO = "One of your calls was not approved, and what it was to do stays undone. If the file was to come of that call,";

/**
 * The run made no file here, and was declared to make one (`asksForFile`) or says that it did. A run that worked nowhere
 * else has not made it: it is told so, as before. `commandRan`: a command of its own went through, and may have written a file
 * nobody noted: a .txt or a .log is no artifact (tools/sandbox-produced-files.ts). `failedThere`: no call that writes there
 * went through. "Saved on web01" is hardly true then, though a command that ends with an error can have written its file.
 * `declined`: the person said no to one of its calls, or nobody approved it.
 */
export function fileQuestion(run: {
  asksForFile: boolean; workedElsewhere: boolean; pictures: number; commandRan: boolean; failedThere: boolean; declined: boolean;
}): string {
  const { asksForFile, workedElsewhere, pictures, commandRan, failedThere, declined } = run;
  if (!workedElsewhere && pictures === 0) {
    return [
      "YOUR TASK ASKS FOR A FILE, AND THIS RUN HAS NOT MADE ONE.",
      "Saying what you are about to do is not doing it. Your next message must be the tool call that makes the file —",
      `no preamble. ${NOT_AN_EMPTY_ONE}`,
      ...(declined ? [SAID_NO, "say so and make no file."] : []),
    ].join(" ");
  }
  const instead = [
    ...(workedElsewhere ? ["stands on the machine or in the service you worked on"] : []),
    ...(commandRan ? ["was written here by one of your commands"] : []),
    ...(pictures > 0 ? ["is that picture"] : []),
  ].join(" or ");
  return [
    `${asksForFile ? "YOUR TASK ASKS FOR A FILE" : "YOUR ANSWER SAYS THAT A FILE WAS MADE OR CHANGED"}, AND ${commandRan ? "NO FILE OF THIS RUN IS RECORDED" : "THIS RUN HAS MADE NONE"} IN THIS WORKSPACE${pictures > 0 ? ", ONLY A PICTURE OF THE BROWSER" : ""}.`,
    "If one is still to be made here, your next message must be the tool call that makes it, no preamble.",
    ...(failedThere ? ["Every command you ran on another machine ended with an error. Read what it printed before you say that something stands there."] : []),
    `If what the task wants ${instead}, do not do the work again: reply with just ${KEEP}, and your answer goes out as you wrote it.`,
    NOT_AN_EMPTY_ONE,
    ...(declined ? [`${SAID_NO} make none, and write your answer again so that it says that this was not approved.`] : []),
  ].join("\n");
}

