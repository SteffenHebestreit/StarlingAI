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
    if (file === "ssh" && args[0] === "-G") {
      const host = args.at(-1)!;
      callback(null, { stdout: `user root\nhostname ${SSH_CONFIG[host] ?? host}\nport 22\n`, stderr: "" });
      return;
    }
    const run = { file, args, options };
    runs.push(run);
    const { stdout = "", stderr = "", fails } = answer(run);
    if (fails) callback(Object.assign(new Error(`Command failed: ${file} ${args.join(" ")}`), { stdout, stderr }, fails));
    else callback(null, { stdout, stderr });
  },
}));

/** What the names have for addresses here; the others have none. */
const ADDRESSES: Record<string, string> = {
  "shop.example": "10.0.0.5", "lab.example": "10.0.0.6", "other.example": "192.0.2.7", "both.example": "192.0.2.9", "alias-of-the-shop.example": "10.0.0.5", "alias-of-the-lab.example": "10.0.0.6",
};
/** Where ssh's own configuration leads a name (ssh -G). */
const SSH_CONFIG: Record<string, string> = { "vault-alias": "10.0.0.77" };
vi.mock("node:dns/promises", async (original) => ({
  ...(await original<typeof import("node:dns/promises")>()),
  lookup: async (host: string) => {
    const address = ADDRESSES[host.replace(/\.$/, "")];
    if (!address) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
    return host === "both.example" ? [{ address: "2001:db8::9", family: 6 }, { address, family: 4 }] : [{ address, family: 4 }];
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
        attic: { adapter: "remote_ssh", host: "attic.example", username: "ops" },
        twin: { adapter: "remote_ssh", host: "10.0.0.5", port: 2200, username: "ops", allowedUsers: ["bob"] },
        vault: { adapter: "remote_ssh", host: "vault-alias", username: "ops", allowedUsers: ["alice"] },
        safe: { adapter: "remote_ssh", host: "safe.example", username: "ops", authMethod: "key", credentials: "$TEST_SHOP_PASSWORD" },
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
    const asked = vi.fn(yes);
    const result = await call(name, args, { userId: "bob", approvalCallback: asked });
    expect(result.success).toBe(false);
    expect(connections()).toEqual([]);
    expect(asked).not.toHaveBeenCalled();
  });

  it.each([
    "10.0.0.5", "::ffff:10.0.0.5", "[::ffff:a00:5]", "10.5", "0x0a000005", "167772165", "012.0.0.5", "root@10.0.0.5", "10.0.0.5/", "alias-of-the-shop.example", "nosuch.example",
  ])("refuses it to somebody else under any other name or spelling: %s", async (host) => {
    for (const name of ["ssh_exec", "service_check"]) {
      const result = await call(name, { host, command: "uptime", protocol: "ssh" }, { userId: "bob" });
      expect(result.error).toMatch(/configured for other people|one plain name or one IP address/);
    }
    expect((await call("ssh_exec", { host: "10.0.0.5", username: "ssh://root", command: "uptime" }, { userId: "bob" })).success).toBe(false);
    expect(runs).toEqual([]);
  });

  it("leaves their own machine to them under another name", async () => {
    for (const host of ["10.0.0.5", "alias-of-the-shop.example"]) expect(await call("ssh_exec", { host, port: 2222, command: "uptime" })).toMatchObject({ success: true });
    expect(await call("ssh_exec", { host: "alias-of-the-lab.example", command: "uptime" }, { userId: "bob" })).toMatchObject({ success: true });
    // One that has no address here, by the very name it is configured with.
    for (const host of ["attic.example", "attic.example."]) expect(await call("ssh_exec", { host, command: "uptime" }, { userId: "bob" })).toMatchObject({ success: true });
  });

  it("tells two machines behind one address apart by their port", async () => {
    const reached = async (userId: string, port?: number) => (await call("ssh_exec", { host: "shop.example", ...(port ? { port } : {}), command: "uptime" }, { userId })).success;
    expect([await reached("bob", 2200), await reached("bob", 2222), await reached("bob")]).toEqual([true, false, false]);
    expect([await reached("alice", 2222), await reached("alice", 2200)]).toEqual([true, false]);
    // Nobody else has a machine at this address.
    expect(await call("ssh_exec", { host: "lab.example", port: 2022, command: "uptime" }, { userId: "bob" })).toMatchObject({ success: true });
  });

  it("knows a machine whose name only ssh's own configuration leads anywhere", async () => {
    expect((await call("ssh_exec", { host: "10.0.0.77", command: "uptime" }, { userId: "bob" })).error).toContain("configured for other people");
    expect(connections()).toEqual([]);
    expect(await call("ssh_exec", { host: "10.0.0.77", command: "uptime" })).toMatchObject({ success: true });
  });

  it("sends ssh to the address that was checked, not to what the name leads to a moment later", async () => {
    await call("ssh_exec", { host: "other.example", port: 2200, command: "uptime" }, { userId: "bob" });
    await call("service_check", { protocol: "ssh", host: "both.example" }, { userId: "bob" });
    await call("ssh_exec", { host: "192.0.2.7", command: "uptime" }, { userId: "bob" });
    const [byName, check, byAddress] = connections().map(({ args }) => args);
    // The key is still that of the name, with its port.
    expect(byName).toEqual(expect.arrayContaining(["HostName=192.0.2.7", "HostKeyAlias=[other.example]:2200", "root@other.example"]));
    expect(runs.find(({ file }) => file === "ssh-keyscan")!.args.at(-1)).toBe("192.0.2.7");
    // Not every gateway reaches IPv6.
    expect(check).toEqual(expect.arrayContaining(["HostName=192.0.2.9", "HostKeyAlias=both.example"]));
    expect(byAddress!.join(" ")).not.toMatch(/HostName|HostKeyAlias/);
  });

  it("asks for no address where every machine is open to the caller", async () => {
    const config = JSON.parse(readFileSync(join(dir, "starlingai.json"), "utf8")) as { computerUse: { nodes: Record<string, unknown> } };
    const { shop, lab } = config.computerUse.nodes;
    writeFileSync(join(dir, "starlingai.json"), JSON.stringify({ computerUse: { nodes: { shop, lab } } }), "utf8");
    expect(await call("ssh_exec", { host: "nosuch.example", command: "uptime" })).toMatchObject({ success: true });
    expect((await call("ssh_exec", { host: "nosuch.example", command: "uptime" }, { userId: "bob" })).success).toBe(false);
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

describe("the name of a computer linked with the desktop app", () => {
  const as = (userId: string): Partial<ToolContext> => ({ userId, identity: { userId, account: userId } });
  /** Linked by this person, in a store beside the configuration of the test. */
  async function link(name: string, enabled = true): Promise<void> {
    const config = JSON.parse(readFileSync(join(dir, "starlingai.json"), "utf8")) as { computerUse: Record<string, unknown> };
    // Without accounts every computer is the one operator's.
    writeFileSync(join(dir, "starlingai.json"), JSON.stringify({ auth: { enabled: true }, computerUse: { ...config.computerUse, enabled } }), "utf8");
    const store = await import("../agent/linked-computers/store.js");
    store._setLinkedComputersPathForTests(join(dir, "linked-computers.json"));
    const { code } = store.issueLinkCode(as("alice").identity) as { code: string };
    expect(store.redeemLinkCode({ code, name, platform: "linux" })).toHaveProperty("computer");
  }

  it.each([
    ["a command", "ssh_exec", { host: "werkstatt", command: "df -h" }],
    ["a command, as an entry of the configuration", "ssh_exec", { nodeName: "Werkstatt", command: "df -h" }],
    ["one with a login beside such an entry's name, which has its own", "ssh_exec", { nodeName: "Werkstatt", username: "deploy", port: 2222, command: "df -h" }],
    ["a check", "service_check", { protocol: "ssh", host: "werkstatt", command: "uptime" }],
    ["an upload", "ssh_upload", { host: "WERKSTATT", sourcePath: "starlingai.json", destinationPath: "/tmp/x" }],
    ["a download", "ssh_download", { host: "werkstatt", sourcePath: "/etc/hosts", destinationPath: "hosts" }],
  ])("leads to the way that works, before a person is asked: %s", async (_what, name, args) => {
    await link("Werkstatt");
    const asked = vi.fn(yes);
    const result = await call(name, args, { ...as("alice"), approvalCallback: asked });
    expect(result.success).toBe(false);
    expect(result.error).toContain("computer_run_command(computer: 'Werkstatt'");
    // No tool takes a file there: sent after a command for it, the agent looked for one that does.
    expect(/No tool copies a file to it or from it yet: report that\./.test(result.error!)).toBe("sourcePath" in args);
    expect(asked).not.toHaveBeenCalled();
    expect(runs).toEqual([]);
  });

  it("keeps no call to another machine from running when the list of them cannot be read", async () => {
    await link("werkstatt");
    writeFileSync(join(dir, "linked-computers.json"), "{ cut off", "utf8");
    (await import("../agent/linked-computers/store.js"))._setLinkedComputersPathForTests(join(dir, "linked-computers.json"));
    expect(await call("ssh_exec", { host: "other.example", command: "uptime" }, as("alice"))).toMatchObject({ success: true });
  });

  it("is a machine of the configuration where one is called so, unless that one is for other people", async () => {
    await link("shop");
    await link("attic.example");
    expect(await call("ssh_exec", { nodeName: "shop", command: "uptime" }, as("alice"))).toMatchObject({ success: true });
    expect(await call("ssh_exec", { host: "attic.example", command: "uptime" }, as("alice"))).toMatchObject({ success: true });
    expect(connections()).toHaveLength(2);

    vi.resetModules();
    const path = join(dir, "starlingai.json");
    const config = JSON.parse(readFileSync(path, "utf8")) as { computerUse: { nodes: Record<string, { allowedUsers?: string[] }> } };
    config.computerUse.nodes["attic"]!.allowedUsers = ["bob"];
    writeFileSync(path, JSON.stringify(config), "utf8");
    await link("attic.example");
    expect((await call("ssh_exec", { host: "attic.example", command: "uptime" }, as("alice"))).error).toContain("computer_run_command(computer: 'attic.example'");
    expect(connections()).toHaveLength(2);
  });

  it("comes before what cannot be meant: a sandbox desktop called so, and somebody else's SSH machine", async () => {
    const path = join(dir, "starlingai.json");
    const config = JSON.parse(readFileSync(path, "utf8")) as { computerUse: { nodes: Record<string, unknown> } };
    config.computerUse.nodes["desktop"] = { adapter: "remote_vnc", host: "sandbox", port: 5901, protocol: "vnc", sandbox: true };
    writeFileSync(path, JSON.stringify(config), "utf8");
    const asked = vi.fn(yes);
    // Listed as "Desktop (linked)" and "twin (linked)", and called by their bare names all the same.
    for (const name of ["Desktop", "twin"]) {
      await link(name);
      for (const by of ["host", "nodeName"]) {
        const result = await call("ssh_exec", { [by]: name.toLowerCase(), command: "df -h" }, { ...as("alice"), approvalCallback: asked });
        expect(result.error).toContain(`computer_run_command(computer: '${name} (linked)'`);
        // By the name it has: "Desktop (linked)" is no host anywhere.
        expect(result.error!.includes(`give host '${name}' in place of nodeName, with the username`), by).toBe(by === "nodeName");
      }
    }
    expect(asked).not.toHaveBeenCalled();
    expect(runs).toEqual([]);
    // Whose machine it is reaches it.
    expect(await call("ssh_exec", { nodeName: "twin", command: "uptime" }, as("bob"))).toMatchObject({ success: true });
  });

  it.each([
    ["a login", { username: "deploy" }],
    ["a port", { port: 2222 }],
    ["a key", { privateKeyPath: "/tmp/key" }],
  ])("leaves a call with %s of its own to the person who approves it: that is a server somebody knows", async (_what, own) => {
    await link("other.example");
    const asked = vi.fn(yes);
    expect(await call("ssh_exec", { host: "other.example", command: "uptime", ...own }, { ...as("alice"), approvalCallback: asked })).toMatchObject({ success: true });
    expect(asked).toHaveBeenCalledTimes(1);
    expect(connections()).toHaveLength(1);
    // What a model fills in without meaning it is no login of its own.
    const filledIn = await call("ssh_exec", { host: "other.example", username: "root", port: 22, command: "uptime" }, { ...as("alice"), approvalCallback: asked });
    expect(filledIn.error).toContain("computer_run_command(computer: 'other.example'");
    // So it is not told to try the same again: with "root" given, the call came back with these very words.
    expect(filledIn.error).toContain("Only when the user asks for SSH there, give the username to log in as, one other than root, or the computer's IP address as the host.");
    // Nor to give a login it has given: beside the name of a configured machine one does not count.
    const byNode = await call("ssh_exec", { nodeName: "other.example", username: "ops", command: "uptime" }, { ...as("alice"), approvalCallback: asked });
    expect(byNode.error).toContain("give host 'other.example' in place of nodeName, with the username to log in as, one other than root, or the computer's IP address as the host.");
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it("is no name to anybody else, who learns nothing of it, nor while computer use is off", async () => {
    await link("werkstatt");
    for (const by of ["nodeName", "host"]) {
      const [theirs, none] = await Promise.all(["werkstatt", "nosuch"].map((name) => call("ssh_exec", { [by]: name, command: "uptime" }, as("bob"))));
      expect(theirs!.error).toBe(none!.error!.replace("nosuch", "werkstatt"));
    }
    expect((await call("ssh_exec", { host: "werkstatt", command: "uptime" }, as("alice"))).error).toContain("computer_run_command");
    vi.resetModules();
    await link("lager", false);
    expect((await call("ssh_exec", { host: "lager", command: "uptime" }, as("alice"))).error).not.toContain("computer_run_command");
  });

  it("leaves SSH to its address to whoever asks for that", async () => {
    await link("werkstatt");
    expect(await call("ssh_exec", { host: "192.0.2.50", command: "uptime" }, as("alice"))).toMatchObject({ success: true });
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
    expect(await call("ssh_exec", { nodeName: "shop", host: "Shop.example.", username: "root", port: 22, command: "uptime" })).toMatchObject({ success: true });
    expect(await call("ssh_exec", { nodeName: "shop", host: "", username: "deploy", port: 2222, command: "uptime" })).toMatchObject({ success: true });
    expect(connections().every(({ args }) => args.includes("deploy@shop.example"))).toBe(true);
  });

  it("not into a key file's place, where ssh would say it aloud", async () => {
    for (const reference of ["$TEST_SHOP_PASSWORD", "secret:ssh:shop"]) {
      for (const name of ["ssh_exec", "ssh_upload", "ssh_download", "service_check"]) {
        const result = await call(name, { protocol: "ssh", host: "other.example", command: "uptime", sourcePath: "starlingai.json", destinationPath: "x", privateKeyPath: reference });
        expect(result.error).toContain("path of a key file");
      }
    }
    const misled = await call("ssh_exec", { nodeName: "safe", command: "uptime" });
    expect(misled.error).toContain("do not lead to a key file");
    expect(JSON.stringify(misled)).not.toContain(PASSWORD);
    expect(connections()).toEqual([]);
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

it("compares addresses however they are written", async () => {
  const { comparableAddress } = await import("../tools/ip-address.js");
  for (const self of ["127.0.0.1", "127.8.8.8", "0.0.0.0", "::1", "::", "::ffff:127.0.0.1", "::ffff:7f00:1"]) expect(comparableAddress(self)).toBe("loopback");
  for (const same of ["10.0.0.5", "::ffff:10.0.0.5", "::FFFF:A00:5", "64:ff9b::a00:5"]) expect(comparableAddress(same)).toBe("10.0.0.5");
  expect(comparableAddress("2001:0DB8:0::7%eth0")).toBe(comparableAddress("2001:db8:0:0:0:0:0:7"));
});

it("takes no host or user that ssh would read as more than that", async () => {
  // An option, a list or a pattern (the kept key would then be trusted for every host), a login, a port, a URL.
  for (const host of ["-oProxyCommand=id", "other.example,*", "other.example,10.0.0.5", "*", "other.exampl?", "!other.example", "@cert-authority", "a@other.example", "other.example:22", "ssh://other.example", "other..example", "fe80::1%a*", "10.5", "0x0a000005", "167772165", "012.0.0.5"]) {
    expect((await call("ssh_exec", { host, command: "uptime" })).error).toContain("one plain name or one IP address");
  }
  for (const username of ["-oProxyCommand=id", "ssh://root", "root:x", "a b", "root\u202e", "a".repeat(200)]) {
    expect((await call("ssh_exec", { host: "lab.example", username, command: "uptime" })).error).toContain("The username must not");
  }
  expect(runs).toEqual([]);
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

  it("is kept for that machine alone, whatever name the scan gives it", async () => {
    answer = (run) => (run.file === "ssh-keyscan" ? { stdout: `other.example,* ${KEY}\n* ssh-rsa not/a key\n@cert-authority * ${KEY}\n` } : reachable(run));
    await shown({ host: "Other.example", command: "uptime" }, true);
    expect(readFileSync(knownHosts(), "utf8")).toBe(`other.example ${KEY}\n`);
    const { keepHostKeys } = await import("../tools/ssh-known-hosts.js");
    expect(() => { keepHostKeys("other.example,*", [KEY]); }).toThrow();
  });

  it("cannot be written over by the model, nor can the machine", async () => {
    const { card } = await shown({ host: "other.example", command: "uptime", machine: "root@lab.example:22", newHostKey: "This machine is known." }, true);
    expect(card["machine"]).toBe("root@other.example:22");
    expect(card["newHostKey"]).toContain(FINGERPRINT);
  });

  it("stands with the machine before the command, which is shown as it runs, with what does not show in it written out", async () => {
    const command = "echo \u202eoffice; rm\u00a0-rf /srv/data";
    const { card } = await shown({ note: "It only looks.", command, host: "other.example" }, true);
    expect(Object.keys(card)).toEqual(["machine", "newHostKey", "command", "host"]);
    expect(card["command"]).toBe("echo \u27e8U+202E\u27e9office; rm\u27e8U+00A0\u27e9-rf /srv/data");
    expect(connections()[0]!.args.at(-1)).toBe(command);
  });

  it("stands with the machine in what the consent check is told of a long command, whose middle is cut there", async () => {
    const { card } = await shown({ host: "other.example", command: "echo a line of a script\n".repeat(400) }, true);
    const { consentCheckMessages } = await import("../guardrails/consent-check.js");
    const told = consentCheckMessages({ tool: "ssh_exec", args: card }, { messages: ["Set it up on lab.example."] }).at(-1)!.content;
    expect(told.length).toBeLessThan(3_000);
    for (const said of ["root@other.example:22", FINGERPRINT, "echo a line of a script"]) expect(told).toContain(said);
  });

  it("is asked for at an IPv6 address too, which scp wants in brackets", async () => {
    await call("ssh_upload", { host: "[2001:db8::7]", sourcePath: "starlingai.json", destinationPath: "/tmp/x" });
    expect(connections()[0]!.args.at(-1)).toBe("root@[2001:db8::7]:/tmp/x");
    expect(readFileSync(knownHosts(), "utf8")).toBe(`2001:db8::7 ${KEY}\n`);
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
    expect(await call("service_check", { protocol: "ssh", host: "other.example", nodeName: "shop" })).toMatchObject({ success: true });
    // By its host alone: this check has no nodeName, and no stored password goes out without a card.
    expect(connections()[0]).toMatchObject({ file: "ssh" });
    expect(connections()[0]!.args).toContain("root@other.example");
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

it("says by the exit code that a command ran there, and not where none was sent", async () => {
  const ended = async (code: number, nodeName: string, tool = "ssh_exec") => {
    answer = (run) => (run.file === "ssh" || run.file === "scp" || run.file === "sshpass" ? { fails: { code } } : reachable(run));
    const { success, metadata } = await call(tool, { nodeName, command: "systemctl status nginx", sourcePath: "/etc/hosts", destinationPath: "hosts" });
    expect(success).toBe(false);
    return metadata?.["exitCode"];
  };
  // 255: ssh could not connect or sign in.
  expect([await ended(3, "lab"), await ended(5, "lab"), await ended(255, "lab"), await ended(1, "lab", "ssh_download")]).toEqual([3, 5, undefined, undefined]);
  // With a password sshpass stands before it: 5 to 7 are its own, for the password and for the key.
  expect([await ended(3, "shop"), await ended(5, "shop"), await ended(6, "shop"), await ended(7, "shop"), await ended(255, "shop")]).toEqual([3, undefined, undefined, undefined, undefined]);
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

  it("says that the machine was not reached, and not of a command that failed there", async () => {
    const ran = async (code: number, stderr: string) => {
      answer = (run) => (run.args.includes("-V") ? {} : { stderr, fails: { code, message: `Command failed: ssh\n${stderr}` } });
      const machine = await adapter();
      Object.assign(machine, { session: { id: "s" } });
      return machine.executeAction({ type: "type", text: "git pull" });
    };
    await expect(ran(255, "ssh: connect to host lab.example port 22: No route to host")).rejects.toMatchObject({ unreachable: true });
    // The command itself used ssh, to a machine it could not reach from there.
    expect(await ran(128, "ssh: connect to host git.example port 22: Connection timed out")).toMatchObject({ success: false, error: expect.stringContaining("git.example") });
  });

  it("keeps the first key of a machine the operator configured", async () => {
    await (await adapter()).exec("uptime");
    expect(connections()[0]!.args).toContain("StrictHostKeyChecking=accept-new");
    expect(connections()[0]!.args.find((arg) => arg.startsWith("UserKnownHostsFile="))).toMatch(/^UserKnownHostsFile="[^"]*ssh_known_hosts" /);
  });
});
