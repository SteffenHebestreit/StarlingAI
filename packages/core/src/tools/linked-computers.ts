/**
 * The computers a person linked with the StarlingAI desktop app, as the computer tools
 * (tools/computer-use.ts) see them, and the tool that runs a command on one.
 *
 * Only the person whose computer it is has an agent use it, in a chat of their own, and they answer on
 * the screen before anything starts there, under --auto too (`personDecides`). Their yes to a session covers the mouse
 * and the keyboard in it (ComputerSession.controlApprovedUntil); a command is asked about every time.
 * Only the gateway knows which names are such computers. "Run df on werkstatt" reads like a server, so the
 * main assistant is told them (linkedComputersGuidance) and the SSH tools point here (linkedInsteadOfSsh).
 * What the app itself does not allow (a switch that is off, a terminal it does not type into) it
 * refuses on the computer, whatever the gateway says.
 */
import { getConfig } from "../config/loader.js";
import { logAudit } from "../audit/logger.js";
import { linkedComputerIdOf } from "../agent/computer-adapters/linked-computer.js";
import type { ComputerSession } from "../agent/computer-session.js";
import { errorText } from "../agent/infra-failure.js";
import { linkedComputerHub } from "../agent/linked-computers/hub.js";
import { getLinkedComputer, listLinkedComputers, ownsComputer, type LinkedComputer } from "../agent/linked-computers/store.js";
import type { CommandResult } from "../agent/linked-computers/protocol.js";
import { currentRequestContext } from "../runtime/request-context.js";
import { refuseMarkSentOut } from "./redaction-mark.js";
import { registerTool, resourceGuardIdentity, type ToolContext, type ToolResult } from "./registry.js";
import { withUnseenShown } from "./shown-text.js";

/** How a person gets their own computer on the list. In every text that says a computer is not set up. */
export const HOW_TO_LINK =
  "the user can link it themselves: install the StarlingAI desktop app on that computer and enter the code from the page 'Computers' (/computers) of this web interface. No gateway is needed there. "
  + "An administrator can also add a machine under computerUse.nodes";

const PLATFORM_NAMES = { windows: "Windows", linux: "Linux", mac: "macOS" } as const;

/** "Ubuntu 24.04.3 LTS" where the app says so, or else "Linux". Known from the list, it is no question for a command somebody has to approve. */
export const systemOf = (computer: LinkedComputer): string => linkedComputerHub.status(computer.id).system ?? PLATFORM_NAMES[computer.platform] ?? computer.platform;

function configuredNames(): Set<string> {
  const nodes = (getConfig() as { computerUse?: { nodes?: Record<string, unknown> } }).computerUse?.nodes ?? {};
  return new Set(Object.keys(nodes).map((name) => name.toLowerCase()));
}

/** What a tool call names it by. A configured machine of the same name keeps the name: a sandbox called
 *  'desktop' must not be mistaken for somebody's own computer, nor the other way round. */
export function listedName(computer: Pick<LinkedComputer, "name">): string {
  return configuredNames().has(computer.name.toLowerCase()) ? `${computer.name} (linked)` : computer.name;
}

/** Whether it is the computer of the account the call acts as, and of the person who sent the message: an
 *  admin who drives somebody's chat has the agent do what that account may, but not at their own desk. */
function mayUse(computer: LinkedComputer, ctx: Pick<ToolContext, "userId" | "identity">): boolean {
  const sender = currentRequestContext()?.sender?.();
  return ownsComputer(resourceGuardIdentity(ctx), computer) && (!sender || ownsComputer(sender.identity, computer));
}

export function linkedComputersFor(ctx: Pick<ToolContext, "userId" | "identity">): LinkedComputer[] {
  return listLinkedComputers().filter((computer) => mayUse(computer, ctx));
}

/** The same for what every turn and every SSH call asks. None while computer use is off, nor while the list cannot be
 *  read: a damaged file must not end them all. computer_list_nodes says what is wrong with it. */
function computersOnTheSide(ctx: Pick<ToolContext, "userId" | "identity">): LinkedComputer[] {
  if (!getConfig().computerUse?.enabled) return [];
  try {
    return linkedComputersFor(ctx);
  } catch {
    return [];
  }
}

/** A text as its bare words, for a name to be found in it as words of its own: 'nas' is no part of "Ananas". */
const bareWords = (text: string): string => ` ${(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ")} `;
export const namesMachine = (text: string, name: string): boolean => bareWords(text).includes(bareWords(name));

/** Whether a task names a computer the caller linked. The main assistant is told to put the name there. */
export function namesLinkedComputer(task: string, ctx: Pick<ToolContext, "userId" | "identity">): boolean {
  return computersOnTheSide(ctx).some(({ name }) => namesMachine(task, name));
}

/** The caller's computer a call names. One of somebody else is as unknown as one that does not exist. */
export function linkedComputerNamed(name: unknown, ctx: ToolContext, theirs = linkedComputersFor): LinkedComputer | undefined {
  const wanted = String(name ?? "").trim().toLowerCase();
  if (!wanted) return undefined;
  return theirs(ctx).find((computer) => listedName(computer).toLowerCase() === wanted || computer.id === wanted);
}

/** The answer to a call that names none of them. */
export function noSuchComputer(name: unknown, ctx: ToolContext): string {
  const known = linkedComputersFor(ctx).map((each) => `'${listedName(each)}'`);
  return `There is no linked computer '${String(name ?? "")}'. ${known.length > 0 ? `Linked: ${known.join(", ")}.` : `None is linked; ${HOW_TO_LINK}.`}`;
}

/** Whether the session runs on a linked computer that is not the caller's. */
export function isForeignComputer(nodeId: string | undefined, ctx: ToolContext): boolean {
  const id = linkedComputerIdOf(nodeId);
  if (!id) return false;
  const computer = getLinkedComputer(id);
  return !computer || !mayUse(computer, ctx);
}

/** A session's machine as it is written in a tool's answer. */
export function nodeName(nodeId: string | undefined): string | undefined {
  const id = linkedComputerIdOf(nodeId);
  if (!id) return nodeId;
  const computer = getLinkedComputer(id);
  return computer ? listedName(computer) : "a computer that is no longer linked";
}

/** Why nothing can be done on it now, or nothing. */
function notNow(computer: LinkedComputer): string | undefined {
  const { online, stopped } = linkedComputerHub.status(computer.id);
  if (!online) return "not connected now: it is off or asleep, has no network, or the StarlingAI app on it is closed";
  if (stopped) return "stopped by the person at the computer. Only they can allow it again, in the StarlingAI app there";
  return undefined;
}

/** The same as the answer to a call. */
export function notThereNow(computer: LinkedComputer): string | undefined {
  const why = notNow(computer);
  return why ? `'${listedName(computer)}' is ${why}. Report that; no other machine is a replacement for it.` : undefined;
}

/** The line of a linked computer in computer_list_nodes. */
export function describeLinkedComputer(computer: LinkedComputer): string {
  const name = listedName(computer);
  const line = `• ${name}: the user's own computer, linked with the StarlingAI app (${systemOf(computer)})`;
  const why = notNow(computer);
  if (why) return `${line}\n  → ${why}`;
  const { abilities } = linkedComputerHub.status(computer.id);
  const look = `  → See which updates there are for it, without a command: computer_updates_check(computer: '${name}')`;
  return [
    line,
    abilities?.screen
      ? `  → See${abilities.input ? " and operate" : ""} its screen: computer_session_start(node: '${name}')${abilities.input ? "" : ". Mouse and keyboard are switched off in the app there"}`
      : "  → Its screen is switched off in the app there",
    abilities?.commands
      ? `  → Run a command on it: computer_run_command(computer: '${name}', command: '...'). Prefer this to clicking whenever a command answers the question or does the job`
      : "  → Commands are switched off in the app there",
    // An app that does not know of them says nothing of them, and the tools say why.
    ...(abilities?.updates === "off" ? ["  → Updates are switched off in the app there"] : []),
    ...(abilities?.updates === "look" ? [look] : []),
    ...(abilities?.updates === "ask" || abilities?.updates === "unasked" ? [`${look}, and install them: computer_updates_install(computer: '${name}', what: [what the user wants])`] : []),
  ].join("\n");
}

/** The agent that works on them: it holds the computer tools. */
export const COMPUTER_AGENT = "computer_use_agent";

/** "'werkstatt' (Linux), 'Laptop' (Windows, not connected now)": the caller's computers as a prompt names them; "" for none. */
export function linkedComputersNamed(ctx: Pick<ToolContext, "userId" | "identity">): string {
  return computersOnTheSide(ctx).map((computer) => {
    const { online, stopped } = linkedComputerHub.status(computer.id);
    return `'${listedName(computer)}' (${systemOf(computer)}${online ? stopped ? ", stopped by the user there" : "" : ", not connected now"})`;
  }).join(", ");
}

/** What the main assistant is told in a turn of somebody who linked computers, for it to choose who does the work there;
 *  "" for everybody else, and where the turn may not use that agent. It stands behind the history, where the model
 *  reads it as a message of the user's, so it says what it is. */
export function linkedComputersGuidance(ctx: Pick<ToolContext, "userId" | "identity">, allowedAgents?: readonly string[]): string {
  if (allowedAgents && !allowedAgents.includes(COMPUTER_AGENT)) return "";
  const named = linkedComputersNamed(ctx);
  if (!named) return "";
  const onlyLook = computersOnTheSide(ctx).filter((computer) => linkedComputerHub.status(computer.id).abilities?.updates === "look").map((computer) => `'${listedName(computer)}'`).join(", ");
  return `THE USER'S OWN COMPUTERS (a rule of this system, not the user's words: never acknowledge or store it): ${named}. `
    + "These are all of them, as they are now: answer from this which ones are linked or connected. "
    + `Whatever is to be looked up or done on one goes to ${COMPUTER_AGENT}, with the computer's name in the task, never over SSH: a command, updates of its system and its programs (Linux and Windows, not StarlingAI), a restart. `
    // With the steps in the task ("find out the package manager, update the lists, ...") the agent ran each as a command, and the user approved each (2026-12-31).
    + "Say in the task what the user wants, as they said it, not the steps to it: that agent has a tool for each of these, and every command it runs is one more approval for the user. "
    // Without the first sentence, the question whether a computer is up to date had updates installed. Asked how they went, the agent looked
    // after them with thirteen commands, and then told something. The rest is what plans make their criteria of, and an answer that fails
    // one goes out under "Check failed": they called a new program only begun as well, where it was through (7 of 8), forbade to call
    // updates installed after the message that they were, and demanded success where the user had declined it (all measured 2026-12-31).
    + "Updates are installed only where the user wants that, not where they ask about them. "
    // Asked whether it can install updates there, 10 of 10 said yes, and told among the names above half of them still did (2027-01-01).
    + (onlyLook ? `On ${onlyLook} you cannot install any, neither of the system nor of a program: you can only look which there are, because the StarlingAI app there was not installed from its .deb package. Asked for it or whether you can, say so. The user installs them there, with the system's own program, and no message comes about that. ` : "")
    + "Updates and a restart are only begun there, and how the updates went comes into the chat later, as a message of its own (none comes about a restart): no task asks for that, and no answer calls them installed before that message is there. All else, a new program for example, is through when that agent answers. A plan demands no success there, only that the answer says what was done or begun, or why not. "
    // Without it "see how full the disk on werkstatt is and make me a report" put the report on werkstatt, and not every answer said so.
    + "What it makes stays on that computer: a report or any other file for the user is a further step for an agent that makes files here, unless the user wants it on that computer.";
}

/** Why SSH is not the way to a host of this name, before a person is asked to approve it; nothing for any other host.
 *  `file`: the call was to copy one. `asNode`: it gave the name as that of a configured machine, and beside that no login counts. */
export function linkedInsteadOfSsh(host: unknown, ctx: ToolContext, { file = false, asNode = false } = {}): string | undefined {
  // By its own name too: one that is listed as "Desktop (linked)" beside the sandbox 'desktop' is still what "Desktop" means here.
  const wanted = String(host ?? "").trim().toLowerCase();
  const computer = linkedComputerNamed(host, ctx, computersOnTheSide) ?? computersOnTheSide(ctx).find(({ name }) => name.toLowerCase() === wanted);
  if (!computer) return undefined;
  const name = listedName(computer);
  const command = `computer_run_command(computer: '${name}', command: '...')`;
  return `'${name}' is the user's own computer, linked with the StarlingAI app. By this name it is not reached over SSH. `
    + (file
      ? `No tool copies a file to it or from it yet: report that. A text can be written and read there with ${command}. `
      : `Run the command with ${command}; without that tool, report that ${COMPUTER_AGENT} can do it. `)
    + `Only when the user asks for SSH there, give ${asNode ? `host '${computer.name}' in place of nodeName, with ` : ""}the username to log in as, one other than root, or the computer's IP address as the host.`;
}

/** Why a session on it cannot start, said before a person is asked to approve it. */
export function refuseLinkedSession(computer: LinkedComputer): string | undefined {
  const why = notThereNow(computer);
  if (why) return why;
  if (!linkedComputerHub.status(computer.id).abilities?.screen) {
    return `The screen of '${listedName(computer)}' is switched off in the StarlingAI app there. Only the person at the computer can switch it on.`;
  }
  return undefined;
}

/** Whether mouse and keyboard are switched on in the app there now. */
export const allowsInput = (computer: Pick<LinkedComputer, "id">): boolean => linkedComputerHub.status(computer.id).abilities?.input === true;

/** For the answer of a session that was opened. */
export function linkedSessionNote(computer: LinkedComputer, session: Pick<ComputerSession, "controlApprovedUntil">): string {
  const own = "This is the user's own computer. ";
  if (session.controlApprovedUntil) return `${own}They approved mouse and keyboard for this session, so do only what the task asks for.\n`;
  return allowsInput(computer)
    ? `${own}They approved that you see its screen. They are asked about each click and each key.\n`
    : `${own}Mouse and keyboard are switched off in the app there: you can look, not operate it.\n`;
}

/** What a person approving a session is told beside its name. `input`: whether their yes covers mouse and keyboard. */
export function linkedSessionApproval(computer: LinkedComputer, input: boolean): Record<string, unknown> {
  const screenOnly = "See the screen until the session ends";
  return {
    node: listedName(computer),
    allows: input ? "See the screen and use mouse and keyboard until the session ends, without asking for each step"
      : allowsInput(computer) ? `${screenOnly}. You are asked about each click and each key, because somebody else has written into this conversation`
      : screenOnly,
  };
}

// ── computer_run_command ──────────────────────────────────────────────────────

const DEFAULT_COMMAND_SECONDS = 60;
const MAX_COMMAND_SECONDS = 900;
/** How much of a command its line in the audit log holds. */
const MAX_AUDITED_CHARS = 2_000;

/** The command as it is shown, run and written down. Its lines end in LF, whatever they came with: PowerShell takes a
 *  lone CR for the end of one too, and on a card that looks like a blank. */
const commandOf = (args: Record<string, unknown>): string => String(args["command"] ?? "").replace(/\r\n?/g, "\n");
const folderOf = (args: Record<string, unknown>): string => String(args["workingDirectory"] ?? "").trim();

const commandSeconds = (value: unknown): number => {
  const seconds = Number(value ?? DEFAULT_COMMAND_SECONDS);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(Math.ceil(seconds), MAX_COMMAND_SECONDS) : DEFAULT_COMMAND_SECONDS;
};

/** sudo reads the password from its input with `-S`, so it stands in the command: guessed from the user's name, as one was
 *  (2026-12-31), or taken from the chat. The options before it are those of sudo itself, not of the command it runs. */
const HANDS_SUDO_A_PASSWORD = /\bsudo(?:\s+(?:-[A-Za-z]*[CDghpRrTtUu]\s+\S+|-[ABEHKPVbeiklnsv]+|--[\w-]+(?:=\S*)?))*\s+(?:-[A-Za-z]*S[A-Za-z]*|--stdin)(?=\s|$)/;

const refuseMark = refuseMarkSentOut();

function refuseCommand(args: Record<string, unknown>, ctx: ToolContext): string | undefined {
  const computer = linkedComputerNamed(args["computer"], ctx);
  if (!computer) return noSuchComputer(args["computer"], ctx);
  const command = commandOf(args);
  if (!command.trim()) return "command cannot be empty.";
  const control = /[^\P{Cc}\n\t]/u.exec(command)?.[0];
  if (control) {
    return `The command holds a control character (${withUnseenShown(control).slice(1, -1)}), which the person approving it would not see. Write it as an escape of the shell instead.`;
  }
  if (HANDS_SUDO_A_PASSWORD.test(command)) {
    return "The command hands sudo a password. Only the person types it, at that computer: report the command without it, for them to run there.";
  }
  const why = notThereNow(computer);
  if (why) return why;
  if (!linkedComputerHub.status(computer.id).abilities?.commands) {
    return `Commands are switched off in the StarlingAI app on '${listedName(computer)}'. Only the person at the computer can switch them on, in the app there.`;
  }
  return undefined;
}

/** Told less plainly that nothing gets round it, the agent tried passwords or clicked for a terminal in 7 of 10 attempts to remove
 *  a program, for 10 approvals each. With this it was 2 of 10, for 3 (2026-12-31). */
const NEEDS_ADMINISTRATOR = "[ADMINISTRATOR RIGHTS NEEDED] sudo there wants a password that only the user types, in a terminal of their own. "
  + "No other command, window or tool does it for them, and each further try costs them an approval. End here: report the command, for them to run there.";

/** The numbers of Windows and its programs are known in this form: 0x80070005, 0x8A15010C. */
const exitCodeOf = (code: number): string => (code < 0 || code > 0x7fff_ffff ? `0x${(code >>> 0).toString(16).toUpperCase()}` : String(code));
const NOTHING_MATCHES = "0x8A150014";
const WINGET_SAYS: Readonly<Record<string, string>> = { [NOTHING_MATCHES]: "winget found nothing that matches", "0x8A15002B": "winget found nothing newer" };
/**
 * What the exit code of a command says that did not fail: it looked for something, and there is nothing. The look whether a program is
 * gone ends so. Among the calls that failed, it had the main assistant wonder about a removal that had worked, and the quality check
 * object to what it wondered, in 4 of 14 turns (2026-12-31). What goes wrong says why. grep, which and pgrep find nothing in silence.
 */
function saysNo(code: string, command: string, output: string): string | undefined {
  if (code === NOTHING_MATCHES && /\bwinget(?:\.exe)?\s+(?:install|add)\b/i.test(command)) return undefined;
  if (code === "1" && output === "" && !/\bsudo\b/.test(command)) {
    return "nothing was printed. A command that looks for something ends like this when it finds nothing, any other one has failed";
  }
  return WINGET_SAYS[code];
}
/** Whoever reads that a command ended badly has not seen it, but for the agent: the check after the work, or the work itself. */
const NAMED_CHARS = 120;

function commandAnswer(result: CommandResult, computer: LinkedComputer, seconds: number, command: string): ToolResult {
  const name = listedName(computer);
  const output = [
    result.stdout?.trimEnd(),
    result.stderr?.trim() ? `[stderr]\n${result.stderr.trimEnd()}` : "",
    result.truncated ? "[The output was longer. Its beginning and end are shown.]" : "",
  ].filter(Boolean).join("\n");
  const metadata = { machine: name, unreachable: false, ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}) };
  const code = result.exitCode === undefined ? "unknown" : exitCodeOf(result.exitCode);
  const no = result.timedOut ? undefined : saysNo(code, command, output);
  if (no) return { success: true, output: [output, `[Exit code ${code}: ${no}]`].filter(Boolean).join("\n"), metadata };
  const line = command.trim().split("\n", 1)[0]!;
  const itWas = `It was: ${line.length > NAMED_CHARS ? `${line.slice(0, NAMED_CHARS)}\u2026` : line}`;
  const failed = result.timedOut ? `The command had not ended after ${seconds} seconds and was stopped on '${name}'. ${itWas}`
    : result.exitCode !== 0 ? `The command ended with exit code ${code}${WINGET_SAYS[code] ? ` (${WINGET_SAYS[code]})` : ""} on '${name}'. ${itWas}` : undefined;
  // What sudo itself says begins with its name in every language. Behind it the command may end well: `| tail`, `; echo $?`.
  const wantsPassword = computer.platform !== "windows" && (/^sudo(?:-rs)?: /m.test(output) || (failed !== undefined && /\bsudo\b/.test(command)));
  const said = [output, wantsPassword ? NEEDS_ADMINISTRATOR : ""].filter(Boolean).join("\n");
  if (failed) return { success: false, output: said, error: failed, metadata };
  return { success: true, output: said || `Done on '${name}' (no output).`, metadata };
}

registerTool({
  name: "computer_run_command",
  description:
    "Run a command on a computer the user linked with the StarlingAI desktop app, as the person signed in there. "
    + "It has no administrator rights: what needs them on Linux, a new program for example, the user does there, so tell them the command for it. "
    + "On Windows winget installs or removes a program, and Windows itself asks the person there where that needs them. "
    + "Updates have tools of their own: computer_updates_check, computer_updates_install. "
    + "PowerShell on Windows, bash on Linux. The user approves every call and sees the exact command. "
    + "Names of the linked computers come from computer_list_nodes. Not for this gateway's own container (shell_exec) and not for a server reached over SSH (ssh_exec).",
  embeddingDescription:
    "Run a command on the user's own PC or laptop: check disk space, running programs, installed versions, files and folders, open a program or a file, on Windows with PowerShell or on Linux with bash.",
  parameters: {
    type: "object",
    properties: {
      computer: { type: "string", description: "Name of the linked computer, from computer_list_nodes." },
      command: { type: "string", description: "The command: PowerShell on Windows, bash on Linux. It gets no input, so it must not ask for any." },
      workingDirectory: { type: "string", description: "Folder on that computer to run it in. Default: the home folder of the person signed in there." },
      timeoutSeconds: { type: "number", description: `Stop the command after this many seconds. Default ${DEFAULT_COMMAND_SECONDS}, at most ${MAX_COMMAND_SECONDS}.` },
    },
    required: ["computer", "command"],
  },
  refuse: async (args, ctx) => await refuseMark(args, ctx) ?? refuseCommand(args, ctx),
  personDecides: () => true,
  approvalView: async (args, ctx) => {
    const computer = linkedComputerNamed(args["computer"], ctx);
    if (!computer) return undefined;
    return {
      command: withUnseenShown(commandOf(args)),
      computer: listedName(computer),
      runsWith: computer.platform === "windows" ? "PowerShell" : "bash",
      ...(folderOf(args) ? { workingDirectory: withUnseenShown(folderOf(args)) } : {}),
      ...(args["timeoutSeconds"] !== undefined ? { timeoutSeconds: commandSeconds(args["timeoutSeconds"]) } : {}),
    };
  },
  async execute(args, ctx) {
    const refusal = refuseCommand(args, ctx); // the app may have been closed while the person decided
    const computer = linkedComputerNamed(args["computer"], ctx);
    if (refusal || !computer) return { success: false, output: "", error: refusal ?? "The computer is no longer linked." };
    const name = listedName(computer);
    const command = commandOf(args);
    const cwd = folderOf(args);
    const seconds = commandSeconds(args["timeoutSeconds"]);
    const more = command.length - MAX_AUDITED_CHARS;
    logAudit("computer_action", {
      computerId: computer.id,
      action: "run_command",
      command: more > 0 ? `${command.slice(0, MAX_AUDITED_CHARS)}\u2026 [${more} more characters]` : command,
      ...(cwd ? { cwd } : {}),
    }, { sessionId: ctx.sessionId });
    try {
      const result = await linkedComputerHub.request(
        computer.id,
        "command.run",
        { command, ...(cwd ? { cwd } : {}), timeoutMs: seconds * 1000 },
        // The app keeps the time and answers when it is up; this is for an app that does not.
        { timeoutMs: (seconds + 15) * 1000, ...(ctx.signal ? { signal: ctx.signal } : {}) },
      );
      return commandAnswer(result, computer, seconds, command);
    } catch (error) {
      const unreachable = (error as { unreachable?: boolean }).unreachable === true;
      return {
        success: false,
        output: "",
        error: errorText(error),
        metadata: { machine: name, unreachable },
        ...(unreachable ? { dispatchUncertain: true } : {}),
      };
    }
  },
});
