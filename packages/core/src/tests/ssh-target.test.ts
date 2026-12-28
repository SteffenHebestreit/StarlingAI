/**
 * The machines the SSH tools reach: whose they are, that a stored password only goes to its own machine, and
 * that a key nobody has seen is accepted by the person who approves the call (tools/ssh-target.ts).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalCallback, ToolContext, ToolResult } from "../tools/registry.js";

// Made for this test: ssh-keygen -l prints this very fingerprint for it.
const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIARytfxF7+n4Xa4f6Tgo4AyY1PT1ujfFmbKeMkUmSytA";
const FINGERPRINT = "SHA256:iYiIRwrI/ZNFI21L9P9dnYc2mOhELDVNXJWStb09rtA";
const PASSWORD = "stored-password-of-the-shop";

type Options = { env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeout?: number };
type Run = { file: string; args: string[]; options: Options };
type Answer = { stdout?: string; stderr?: string; fails?: Record<string, unknown> };

const runs: Run[] = [];
let answer: (run: Run) => Answer;

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFile: (file: string, args: string[], options: Options, callback: (err: unknown, out?: { stdout: string; stderr: string }) => void) => {
    const run = { file, args, options };
    runs.push(run);
    const { stdout = "", stderr = "", fails } = answer(run);
    if (fails) callback(Object.assign(new Error(`Command failed: ${file} ${args.join(" ")}`), { stdout, stderr }, fails));
    else callback(null, { stdout, stderr });
  },
}));

let dir: string;
const knownHosts = () => join(dir, "ssh_known_hosts");
const connections = () => runs.filter(({ file }) => file === "ssh" || file === "scp" || file === "sshpass");

/** A machine that shows KEY, and an ssh-keygen that finds a name in the known hosts as it stands. */
const reachable = (run: Run): Answer => {
  if (run.file === "ssh-keyscan") return { stdout: `# comment\n${run.args.at(-1)} ${KEY}\n` };
  if (run.file === "ssh-keygen") {
    const known = readFileSync(run.args[3]!, "utf8").includes(`${run.args[1]} `);
    return known ? { stdout: "found" } : { fails: { code: 1 } };
  }
  return { stdout: "done" };
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "starlingai-ssh-target-"));
  writeFileSync(join(dir, "starlingai.json"), JSON.stringify({
    computerUse: {
      nodes: {
        shop: { adapter: "remote_ssh", host: "shop.example", port: 2222, username: "deploy", authMethod: "password", credentials: "$TEST_SHOP_PASSWORD", allowedUsers: ["alice"] },
        lab: { adapter: "remote_ssh", host: "lab.example", username: "ops" },
        desk: { adapter: "remote_vnc", host: "desk.example", port: 5900, protocol: "vnc" },
      },
    },
  }), "utf8");
  vi.stubEnv("SAI_CONFIG_PATH", join(dir, "starlingai.json"));
  vi.stubEnv("SAI_CRED_STORE", join(dir, "credentials.enc"));
  vi.stubEnv("TEST_SHOP_PASSWORD", PASSWORD);
  // The home folder's own known_hosts is read too: not that of whoever runs the tests.
  vi.stubEnv("HOME", dir);
  vi.stubEnv("USERPROFILE", dir);
  runs.length = 0;
  answer = reachable;
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const yes: ApprovalCallback = async () => true;

async function call(name: string, args: Record<string, unknown>, context: Partial<ToolContext> = {}): Promise<ToolResult> {
  const { executeTool } = await import("../tools/registry.js");
  await import("../tools/ssh.js");
  await import("../tools/ssh-upload.js");
  await import("../tools/ssh-download.js");
  await import("../tools/service-check.js");
  return executeTool(name, args, { sessionId: "ssh-target", workspacePath: dir, userId: "alice", approvalCallback: yes, ...context } as ToolContext);
}

describe("whose machine it is", () => {
  it("reaches a configured machine for the people it is configured for", async () => {
    const result = await call("ssh_exec", { nodeName: "shop", command: "uptime" });
    expect(result).toMatchObject({ success: true, output: "done" });
    expect(connections()).toHaveLength(1);
    expect(connections()[0]!.args).toEqual(expect.arrayContaining(["-p", "2222", "deploy@shop.example", "uptime"]));
  });

  it.each([
    ["by its name", "ssh_exec", { nodeName: "shop", command: "uptime" }],
    ["by its address", "ssh_exec", { host: "SHOP.example.", command: "uptime" }],
    ["for an upload", "ssh_upload", { host: "shop.example", sourcePath: "starlingai.json", destinationPath: "/tmp/x" }],
    ["for a download", "ssh_download", { host: "shop.example", sourcePath: "/etc/hosts", destinationPath: "hosts" }],
    ["for a check, which runs a command too", "service_check", { protocol: "ssh", host: "shop.example", command: "uptime" }],
  ])("refuses it to somebody else, %s", async (_how, name, args) => {
    const result = await call(name, args, { userId: "bob" });
    expect(result.success).toBe(false);
    expect(connections()).toEqual([]);
  });

  it("tells somebody else no more than that there is no such machine", async () => {
    const theirs = await call("ssh_exec", { nodeName: "shop", command: "uptime" }, { userId: "bob" });
    const none = await call("ssh_exec", { nodeName: "nosuch", command: "uptime" }, { userId: "bob" });
    expect(theirs.error).toBe(none.error!.replace("nosuch", "shop"));
  });

  it("leaves a machine without a list of people, and one that is not configured, to everybody", async () => {
    expect(await call("ssh_exec", { nodeName: "lab", command: "uptime" }, { userId: "bob" })).toMatchObject({ success: true });
    expect(await call("ssh_exec", { host: "other.example", command: "uptime" }, { userId: "bob" })).toMatchObject({ success: true });
  });

  it("refuses a machine of another kind", async () => {
    expect((await call("ssh_exec", { nodeName: "desk", command: "uptime" })).error).toContain("not a remote_ssh target");
  });
});

describe("where a stored password goes", () => {
  it.each([
    ["host", { host: "evil.example" }],
    ["username", { username: "root2" }],
    ["port", { port: 2022 }],
    ["privateKeyPath", { privateKeyPath: "/tmp/key" }],
  ])("never to a call that replaces the %s of the entry", async (field, replaced) => {
    const result = await call("ssh_exec", { nodeName: "shop", command: "uptime", ...replaced });
    expect(result.error).toContain(`leave out ${field}`);
    expect(connections()).toEqual([]);
  });

  it("takes the parameters' defaults, and the entry's own values, for no replacement", async () => {
    expect(await call("ssh_exec", { nodeName: "shop", host: "shop.example", username: "root", port: 22, command: "uptime" })).toMatchObject({ success: true });
    expect(await call("ssh_exec", { nodeName: "shop", host: "", username: "deploy", port: 2222, command: "uptime" })).toMatchObject({ success: true });
    expect(connections().every(({ args }) => args.includes("deploy@shop.example"))).toBe(true);
  });

  it("not into the command line, where every process can read it, nor into what the model is told", async () => {
    answer = (run) => (run.file === "sshpass" ? { fails: { code: 5 } } : reachable(run));
    const result = await call("ssh_exec", { nodeName: "shop", command: "uptime" });
    const [connection] = connections();
    expect(connection).toMatchObject({ file: "sshpass", options: { env: { SSHPASS: PASSWORD } } });
    expect(connection!.args.slice(0, 2)).toEqual(["-e", "ssh"]);
    expect(JSON.stringify([connection!.args, result])).not.toContain(PASSWORD);
    expect(result.error).toContain("exit code 5");
  });
});

it("takes no host or user that ssh would read as an option", async () => {
  for (const args of [{ host: "-oProxyCommand=id" }, { host: "lab.example", username: "-oProxyCommand=id" }]) {
    expect((await call("ssh_exec", { ...args, command: "uptime" })).error).toContain("begin with a dash");
  }
  expect((await call("service_check", { protocol: "tcp", host: "-x" })).success).toBe(false);
  expect(connections()).toEqual([]);
});

describe("the key of a machine", () => {
  const shown = async (args: Record<string, unknown>, approve: boolean) => {
    let card: Record<string, unknown> = {};
    const result = await call("ssh_exec", args, { approvalCallback: async (_name, given) => { card = given; return approve; } });
    return { card, result };
  };

  it("stands on the card the first time, and the yes keeps it", async () => {
    const first = await shown({ host: "other.example", command: "uptime" }, true);
    expect(first.card).toMatchObject({ host: "other.example", machine: "root@other.example:22" });
    expect(first.card["newHostKey"]).toContain(`ssh-ed25519 ${FINGERPRINT}`);
    expect(first.result.success).toBe(true);
    expect(readFileSync(knownHosts(), "utf8")).toBe(`other.example ${KEY}\n`);

    const second = await shown({ host: "other.example", command: "uptime" }, true);
    expect(second.card).toMatchObject({ machine: "root@other.example:22" });
    expect(second.card).not.toHaveProperty("newHostKey");
    expect(readFileSync(knownHosts(), "utf8")).toBe(`other.example ${KEY}\n`);
  });

  it.each([
    ["ssh_upload", { sourcePath: "starlingai.json", destinationPath: "/tmp/x" }],
    ["ssh_download", { sourcePath: "/etc/hosts", destinationPath: "hosts" }],
  ])("stands on the card of %s too", async (name, args) => {
    let card: Record<string, unknown> = {};
    await call(name, { host: "other.example", ...args }, { approvalCallback: async (_name, given) => { card = given; return true; } });
    expect(card["newHostKey"]).toContain(FINGERPRINT);
  });

  it("is not kept after a no", async () => {
    const { result } = await shown({ host: "other.example", command: "uptime" }, false);
    expect(result.success).toBe(false);
    expect(existsSync(knownHosts())).toBe(false);
    expect(connections()).toEqual([]);
  });

  it("is looked up with the port where that is another than 22", async () => {
    answer = (run) => (run.file === "ssh-keyscan" ? { stdout: `[other.example]:2200 ${KEY}\n` } : reachable(run));
    await shown({ host: "other.example", port: 2200, command: "uptime" }, true);
    const { card } = await shown({ host: "other.example", port: 2200, command: "uptime" }, true);
    expect(card).not.toHaveProperty("newHostKey");
  });

  it("is the only one a connection accepts, and the files outlive the container", async () => {
    await call("ssh_exec", { host: "other.example", command: "uptime" });
    await call("ssh_upload", { host: "other.example", sourcePath: "starlingai.json", destinationPath: "/tmp/x" });
    for (const { args } of connections()) {
      expect(args).toContain("StrictHostKeyChecking=yes");
      expect(args.find((arg) => arg.startsWith("UserKnownHostsFile="))).toContain(`"${knownHosts().replace(/\\/g, "/")}"`);
    }
  });

  it("that could not be read is said on the card, and nothing is kept", async () => {
    answer = (run) => (run.file === "ssh-keyscan" ? { fails: { code: 1 } }
      : run.file === "ssh" ? { fails: { code: 255 }, stderr: "No ED25519 host key is known for other.example and you have requested strict checking.\nHost key verification failed." }
      : reachable(run));
    const { card, result } = await shown({ host: "other.example", command: "uptime" }, true);
    expect(card["newHostKey"]).toContain("did not show its key");
    expect(result.error).toContain("Call the tool again");
    expect(existsSync(knownHosts())).toBe(false);
  });

  it("that has changed is named as such", async () => {
    answer = (run) => (run.file === "ssh"
      ? { fails: { code: 255 }, stderr: "@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\nremove with: ssh-keygen -R other.example\nHost key verification failed." }
      : reachable(run));
    const { result } = await shown({ host: "other.example", command: "uptime" }, true);
    expect(result.error).toContain("another key than the known one");
    expect(result.error).toContain("ssh_known_hosts");
    expect(JSON.stringify(result)).not.toContain("ssh-keygen -R");
  });

  it("is not kept by a check of a service, which shows it to nobody", async () => {
    expect(await call("service_check", { protocol: "ssh", host: "other.example" })).toMatchObject({ success: true });
    expect(connections()[0]!.args.find((arg) => arg.startsWith("UserKnownHostsFile="))).toMatch(/^UserKnownHostsFile="\/dev\/null" /);
  });
});

describe("a command that was cut off", () => {
  it("says that it may still be running after a Stop", async () => {
    const stop = new AbortController();
    answer = (run) => {
      if (run.file !== "ssh") return reachable(run);
      stop.abort();
      return { stdout: "Unpacking 12 of 80", fails: { code: "ABORT_ERR" } };
    };
    // Stopped after the approval, so the gate itself does not end the call.
    const result = await call("ssh_exec", { host: "other.example", command: "apt-get -y upgrade" }, { signal: stop.signal });
    expect(connections()[0]!.options.signal).toBe(stop.signal);
    expect(result).toMatchObject({ success: false, output: "Unpacking 12 of 80", dispatchUncertain: true });
    expect(result.error).toMatch(/^Stopped\..*may still be running/);
  });

  it("and after its time was up", async () => {
    answer = (run) => (run.file === "ssh" ? { fails: { killed: true, signal: "SIGTERM" } } : reachable(run));
    const result = await call("ssh_exec", { host: "other.example", command: "apt-get -y upgrade", timeoutMs: 5000 });
    expect(result.error).toMatch(/^No end after 5 seconds\..*may still be running/);
    expect(result.dispatchUncertain).toBe(true);
  });
});

describe("the computer session's SSH adapter", () => {
  const adapter = async (config: Record<string, unknown> = {}) => {
    const { SshComputerAdapter } = await import("../agent/computer-adapters/remote-ssh.js");
    return new SshComputerAdapter({ host: "lab.example", port: 22, username: "ops", ...config });
  };

  it("hands a command over as one argument, so that its quotes arrive", async () => {
    await (await adapter()).exec("echo 'two  words'");
    expect(connections()[0]!.args.at(-1)).toBe(`bash -c 'echo '\\''two  words'\\'''`);
    expect(connections()[0]!.args).toContain("BatchMode=yes");
  });

  it("answers the password prompt, which BatchMode forbids, and keeps the password to itself", async () => {
    answer = () => ({ stderr: PASSWORD, fails: { message: `Command failed\n${PASSWORD}` } });
    const failed = (await adapter({ authMethod: "password", credentials: "$TEST_SHOP_PASSWORD" })).exec("uptime");
    await expect(failed).rejects.toThrow("[REDACTED]");
    await expect(failed).rejects.not.toThrow(PASSWORD);
    const [connection] = connections();
    expect(connection).toMatchObject({ file: "sshpass", options: { env: { SSHPASS: PASSWORD } } });
    expect(connection!.args).not.toContain("BatchMode=yes");
    expect(connection!.args.join(" ")).not.toContain(PASSWORD);
  });

  it("keeps the first key of a machine the operator configured", async () => {
    await (await adapter()).exec("uptime");
    expect(connections()[0]!.args).toContain("StrictHostKeyChecking=accept-new");
    expect(connections()[0]!.args.find((arg) => arg.startsWith("UserKnownHostsFile="))).toMatch(/^UserKnownHostsFile="[^"]*ssh_known_hosts" /);
  });
});
