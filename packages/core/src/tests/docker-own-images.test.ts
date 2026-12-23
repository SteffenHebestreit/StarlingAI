/**
 * The images this project builds itself, the sandbox and an agent's worker, run from the host or not
 * at all (tools/docker-safety.ts ownImageFlags).
 *
 * `docker run` fetches an image the host does not have. A sandbox image that was never built, or
 * was pruned, therefore came from whoever holds its name in a registry, and ran the model's code
 * with the workspace mounted. The docker-socket-proxy cannot stop that pull: it refuses to replace
 * an image Compose built, and there is none on the host then.
 */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { assertSafeDockerRunArgs, ownImageFlags } from "../tools/docker-safety.js";

const src = fileURLToPath(new URL("../", import.meta.url));
const root = fileURLToPath(new URL("../../../../", import.meta.url));

/** The runs whose image comes from a registry: a docker-transport MCP server's and a served app's. */
const MAY_PULL = ["mcp/client.ts", "tools/serve-app.ts"];

describe("the images this project builds itself", () => {
  it("are started from the host or not at all, by every docker run in the sources", () => {
    const runs: Array<{ file: string; pulls: boolean }> = [];
    for (const entry of readdirSync(src, { recursive: true, encoding: "utf8" })) {
      const file = entry.replace(/\\/g, "/");
      if (!file.endsWith(".ts") || file.startsWith("tests/") || file.endsWith(".test.ts")) continue;
      for (const [line] of readFileSync(src + entry, "utf8").matchAll(/"run",(?: "-d",)? "--rm",.*/g)) {
        runs.push({ file, pulls: !line.includes("...ownImageFlags(") });
      }
    }
    expect(runs.filter((run) => !run.pulls).map((run) => run.file).sort()).toEqual([
      "agent/container-runner.ts", "tools/git.ts", "tools/run-test-suite.ts", "tools/shell.ts", "tools/shell.ts",
    ]);
    expect(runs.filter((run) => run.pulls).map((run) => run.file).sort()).toEqual(MAY_PULL);
  });

  it("are told by their name; an image of the operator's own is fetched as docker does", () => {
    for (const image of ["starlingai/sandbox:latest", "starlingai/agent-worker:dev"]) expect(ownImageFlags(image), image).toEqual(["--pull=never"]);
    for (const image of ["registry.example.com/starlingai/sandbox:1", "acme/sandbox:1", "node:22-alpine", "starlingai-tools/x"]) {
      expect(ownImageFlags(image), image).toEqual([]);
    }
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
