/**
 * shell_agent, which works over SSH, sent to a computer its person linked with the desktop app.
 *
 * Live, 2026-12-30: "run df -h on werkstatt" went to it with that name as the host. The refusal of the SSH call names the
 * tool that works there, and the run ended with the refusal all the same: a simple command on a server is answered with
 * what SSH said, without another call of the model (isDirectRemoteCliTask). For a server that stays so, also when the
 * person says no or the server refuses the login: a second try with another user or another tool is not wanted there.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sanitizeSubAgentTask } from "../agent/sub-agent-prompt-guidance.js";

const completeViaStreamMock = vi.fn();
vi.mock("../providers/lmstudio.js", async (importActual) => ({
  ...(await importActual<typeof import("../providers/lmstudio.js")>()),
  LMStudioProvider: class {
    async completeViaStream(messages: unknown) { return completeViaStreamMock(messages); }
    async complete(messages: unknown) { return completeViaStreamMock(messages); }
  },
}));

/** The connections made, and what the server at the other end does. */
const connected: string[] = [];
let server: { stdout?: string; stderr?: string; code?: number } = {};
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFile: (file: string, args: string[], _options: unknown, callback: (err: unknown, out?: { stdout: string; stderr: string }) => void) => {
    if (file === "ssh" && args[0] === "-G") callback(null, { stdout: `user root\nhostname ${args.at(-1)}\nport 22\n`, stderr: "" });
    else if (file === "ssh-keyscan") callback(null, { stdout: `${args.at(-1)} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIARytfxF7+n4Xa4f6Tgo4AyY1PT1ujfFmbKeMkUmSytA\n`, stderr: "" });
    else if (file === "ssh-keygen") callback(null, { stdout: "found", stderr: "" });
    else {
      connected.push(`${file} ${args.slice(-2).join(" ")}`);
      const said = { stdout: server.stdout ?? "", stderr: server.stderr ?? "" };
      if (server.code) callback(Object.assign(new Error("Command failed"), { code: server.code, ...said }));
      else callback(null, said);
    }
  },
}));

const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
const text = (content: string) => ({ content, tool_calls: [] as unknown[], usage, finishReason: "stop" });
const call = (name: string, args: Record<string, unknown>) => ({ content: "", tool_calls: [{ id: `call_${name}`, name, arguments: args }], usage, finishReason: "tool_calls" });

async function run(task: string, sequence: unknown[], options: { linked?: string; answer?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "starlingai-shell-agent-linked-"));
  writeFileSync(join(dir, "starlingai.json"), JSON.stringify({
    workspacePath: dir,
    computerUse: { enabled: true },
    subAgents: { shell_agent: { description: "Commands", systemPrompt: "Run the command.", tools: ["ssh_exec", "shell_exec", "computer_run_command"], maxIterations: 6 } },
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = join(dir, "starlingai.json");
  vi.resetModules();
  const queue = [...sequence];
  completeViaStreamMock.mockImplementation(async () => queue.shift() ?? text("Nothing more."));
  await import("../tools/ssh.js");
  await import("../tools/shell.js");
  await import("../tools/computer-use.js");
  const store = await import("../agent/linked-computers/store.js");
  store._setLinkedComputersPathForTests(join(dir, "linked-computers.json"));
  const cards: string[] = [];
  try {
    let app: { methods(): string[]; answers: Record<string, unknown> } | undefined;
    if (options.linked) {
      const { code } = store.issueLinkCode({ userId: "alice" }) as { code: string };
      const outcome = store.redeemLinkCode({ code, name: options.linked, platform: "linux" });
      if ("error" in outcome) throw new Error(outcome.error);
      const { TestApp } = await import("./support/linked-app.js");
      app = Object.assign(new TestApp(outcome.computer.id), { answers: { "command.run": () => ({ exitCode: 0, stdout: "/dev/sda1 98G 56G 42G", stderr: "" }) } });
    }
    const { runSubAgentWithStats } = await import("../agent/sub-agent.js");
    const result = await runSubAgentWithStats({
      agentName: "shell_agent", task, parentSessionId: "parent-shell-agent", workspacePath: dir, userId: "alice",
      approvalCallback: async (tool, _args, request) => {
        cards.push(tool);
        if (options.answer === false) return false;
        request?.creditsSender?.("operator");
        return true;
      },
    });
    return { output: String(result.output), calls: completeViaStreamMock.mock.calls.length, cards, there: app?.methods() ?? [], workedElsewhere: result.workedElsewhere };
  } finally {
    store._setLinkedComputersPathForTests(null);
    rmSync(dir, { recursive: true, force: true });
  }
}

afterEach(async () => {
  delete process.env["SAI_CONFIG_PATH"];
  completeViaStreamMock.mockReset();
  connected.length = 0;
  server = {};
  vi.resetModules();
  (await import("../config/loader.js")).resetConfigForTests();
  await (await import("../swarm/memory.js")).resetSharedMemoryForTests();
});

describe("shell_agent on a linked computer", () => {
  // The words of three tasks the assistant wrote, each a simple command to the rule for servers.
  it.each([
    ["Auf dem Host 'werkstatt' die Plattenbelegung pruefen (df -h) und die Ausgabe zurueckgeben.", "df -h"],
    ["Run df -h on the host werkstatt and report the output.", "df -h"],
    ["Pruefe, welche Docker-Container auf werkstatt laufen (docker ps).", "docker ps"],
  ])("goes on with the tool that works there when SSH was refused: %s", async (task, command) => {
    const ran = await run(task, [
      call("ssh_exec", { host: "werkstatt", command }),
      call("computer_run_command", { computer: "werkstatt", command }),
      text("On werkstatt 42 GB are free."),
    ], { linked: "werkstatt" });
    expect(ran.output).toContain("42 GB are free");
    expect(ran.there).toEqual(["command.run"]);
    // Asked for the command, not for a connection that leads nowhere.
    expect(ran.cards).toEqual(["computer_run_command"]);
    expect(connected).toEqual([]);
    expect(ran.workedElsewhere).toBe(true);
  });

  it("reads its task word for word, keys and all, where an agent with a mouse is told to click", () => {
    const task = "Pruefe auf werkstatt, ob der Dienst auf Ctrl+Shift+C hoert, und press Ctrl+C to end it. Keyboard shortcut to open the log: none.";
    expect(sanitizeSubAgentTask(["ssh_exec", "computer_run_command"], task)).toBe(task);
    const clicking = sanitizeSubAgentTask(["computer_click", "computer_run_command"], task);
    expect(clicking).not.toMatch(/Ctrl\+/);
    expect(clicking).toContain("using mouse clicks on visible UI elements to end it");
  });
});

describe("shell_agent on a server", () => {
  const TASK = "Run df -h on the server lab.example and report the output.";
  const look = call("ssh_exec", { host: "lab.example", username: "ops", command: "df -h" });

  it("answers with what the server said", async () => {
    server = { stdout: "/dev/sda1 98G 61G 37G" };
    const ran = await run(TASK, [look, text("It failed.")]);
    expect(ran.output).toContain("/dev/sda1 98G 61G 37G");
    expect(ran.calls).toBe(1);
  });

  it("ends with the person's no, and looks for no way around it", async () => {
    const ran = await run(TASK, [look, call("shell_exec", { command: "ssh ops@lab.example df -h" }), text("Done.")], { answer: false });
    expect(ran.cards).toEqual(["ssh_exec"]);
    expect(ran.calls).toBe(1);
    expect(connected).toEqual([]);
  });

  it("ends with a login that was refused, and tries no other user", async () => {
    server = { code: 255, stderr: "ops@lab.example: Permission denied (publickey)." };
    const ran = await run(TASK, [look, call("ssh_exec", { host: "lab.example", username: "root", command: "df -h" }), text("Done.")]);
    expect(ran.output).toContain("ssh ended with exit code 255");
    // The run ends with what SSH said, so that has to be in it: nobody asks the machine once more.
    expect(ran.output).toContain("ops@lab.example: Permission denied (publickey).");
    expect(connected).toHaveLength(1);
    expect(ran.calls).toBe(1);
  });
});
