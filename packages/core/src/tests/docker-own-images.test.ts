/**
 * The images this project builds itself, the sandbox, an agent's worker and the MCP server for the
 * person's own Blender, run from the host or not at all (tools/docker-safety.ts ownImageFlags).
 *
 * `docker run` fetches an image the host does not have. A sandbox image that was never built, or
 * was pruned, therefore came from whoever holds its name in a registry, and ran the model's code
 * with the workspace mounted. The docker-socket-proxy cannot stop that pull: it refuses to replace
 * an image Compose built, and there is none on the host then.
 */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { connectMcpServer } from "../mcp/client.js";
import { assertSafeDockerRunArgs, ownImageFlags } from "../tools/docker-safety.js";
import { isForksOwn } from "./support/forks-own.js";

// Neither docker nor an MCP server runs here: the transport keeps what it would have started, and the
// clean-up after the failed connection finds a docker that does nothing.
const started = vi.hoisted(() => [] as string[][]);
vi.mock("@modelcontextprotocol/sdk/client/stdio.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@modelcontextprotocol/sdk/client/stdio.js")>()),
  StdioClientTransport: class {
    constructor(params: { command: string; args: string[] }) { started.push([params.command, ...params.args]); }
    async start(): Promise<void> { throw new Error("not started in tests"); }
    async close(): Promise<void> { /* nothing to close */ }
  },
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: (...args: unknown[]) => (args.at(-1) as (err: null, stdout: string, stderr: string) => void)(null, "", ""),
}));

const src = fileURLToPath(new URL("../", import.meta.url));
const root = fileURLToPath(new URL("../../../../", import.meta.url));

/** The run that names none of them: a served app's, on node's image or one the operator chose. */
const MAY_PULL = ["tools/serve-app.ts"];

describe("the images this project builds itself", () => {
  it("are started from the host or not at all, by every docker run in the sources", () => {
    const runs: Array<{ file: string; pulls: boolean }> = [];
    for (const entry of readdirSync(src, { recursive: true, encoding: "utf8" })) {
      const file = entry.replace(/\\/g, "/");
      if (!file.endsWith(".ts") || file.startsWith("tests/") || file.endsWith(".test.ts") || isForksOwn(`packages/core/src/${file}`)) continue;
      for (const [line] of readFileSync(src + entry, "utf8").matchAll(/"run",(?: "-d",)? "--rm",.*/g)) {
        runs.push({ file, pulls: !line.includes("...ownImageFlags(") });
      }
    }
    expect(runs.filter((run) => !run.pulls).map((run) => run.file).sort()).toEqual([
      "agent/container-runner.ts", "mcp/client.ts", "tools/git.ts", "tools/run-test-suite.ts", "tools/shell.ts", "tools/shell.ts",
    ]);
    expect(runs.filter((run) => run.pulls).map((run) => run.file).sort()).toEqual(MAY_PULL);
  });

  // Set in .env, "then start StarlingAI" was all the guide of it said, and the image was built with the worker alone.
  it("are built with the start where the person's own Blender is connected", () => {
    for (const [file, on] of [["start.sh", /'s\/\^SAI_BLENDER_DESKTOP=\/\/p' \.env.*tr '\[:upper:\]' '\[:lower:\]'.*\n.*--profile blender build blender-mcp/], ["start.ps1", /'\^SAI_BLENDER_DESKTOP=.*\n.*--profile blender build blender-mcp/]] as const) {
      expect(readFileSync(root + file, "utf8").replace(/\r\n/g, "\n"), file).toMatch(on);
    }
    const sai = readFileSync(root + "scripts/sai.mjs", "utf8").replace(/\r\n/g, "\n");
    expect(sai).toContain("if (wantOwnBlender && !wantBlender) await buildOwnBlender(...buildArgs);");
    expect(sai).toMatch(/if \(wantOwnBlender && imageRevision\(stack\.blenderMcpImage\) === null\) \{\n.*\n\s+await buildOwnBlender\(\);/);
  });

  it("are told by their name; an image of the operator's own is fetched as docker does", () => {
    for (const image of ["starlingai/sandbox:latest", "starlingai/agent-worker:dev"]) expect(ownImageFlags(image), image).toEqual(["--pull=never"]);
    for (const image of ["registry.example.com/starlingai/sandbox:1", "acme/sandbox:1", "node:22-alpine", "starlingai-tools/x"]) {
      expect(ownImageFlags(image), image).toEqual([]);
    }
  });

  // docker asked a registry for the Blender server's image where it had never been built, under a name nobody
  // holds there: whoever took it would have run next to the person's Blender and got to run code in it.
  it("are not pulled for a docker-transport MCP server either, which gets every other image as docker does", async () => {
    const run = async (image: string): Promise<string[]> => {
      await expect(connectMcpServer("blender", { transport: "docker", image, args: [], mounts: [], addHosts: [], autoStart: true })).rejects.toThrow("not started in tests");
      return started.at(-1)!;
    };
    expect((await run("starlingai/blender-mcp:dev")).slice(0, 5)).toEqual(["docker", "run", "--rm", "--pull=never", "-i"]);
    const other = await run("mcp/playwright:latest");
    expect(other).toContain("mcp/playwright:latest");
    expect(other.filter((arg) => arg.startsWith("--pull"))).toEqual([]);
  });

  it("are built by the launchers too, which `docker compose up` leaves out", () => {
    const compose = readFileSync(`${root}docker-compose.yml`, "utf8").replace(/\r\n/g, "\n");
    const onDemand = [...compose.matchAll(/\n {2}([a-z][a-z0-9-]*):\n(?:(?: {4}.*)?\n)*? {4}profiles:\n {6}- build-only/g)].map((match) => match[1]!);
    expect(onDemand).toEqual(["agent-worker", "sandbox"]);
    for (const launcher of ["start.sh", "start.ps1"]) {
      expect(readFileSync(root + launcher, "utf8"), launcher).toContain(` --profile build-only build ${onDemand.join(" ")}`);
    }
  });

  it("keep their other flags checked: the flag is one token", () => {
    const flag = ownImageFlags("starlingai/sandbox:latest");
    expect(flag).toHaveLength(1);
    const check = (flags: string[]) => () => assertSafeDockerRunArgs(["run", "--rm", ...flags, "starlingai/sandbox:latest", "sh"], "test");
    expect(check([...flag, "--network=none"])).not.toThrow();
    expect(check([...flag, "--privileged"])).toThrow(/privileged/);
    // Two tokens would end the check at `never`, which it reads as the image.
    expect(check(["--pull", "never", "--privileged"])).not.toThrow();
  });
});
