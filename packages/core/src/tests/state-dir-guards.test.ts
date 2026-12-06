import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PRODUCT, pathHasStateDirSegment, reloadProduct, stateDirNames } from "../product/index.js";
import { isSensitiveWorkspacePath } from "../tools/filesystem.js";
import { assertSafeDockerRunArgs } from "../tools/docker-safety.js";
import { assertSafeMcpDockerConfig } from "../mcp/client.js";

// The guards that keep tools out of the gateway's state directory, under a product identity that
// is NOT upstream's. Each of them named `.starlingai` as a literal: with a fork's product.json the
// write guard followed the rename (it read PRODUCT.stateDirName) and the read guard and both mount
// guards did not, so the fork's sessions, audit log and durable memory were ordinary readable
// files and its state directory an ordinary bind source. Run under the default identity alone,
// every one of those literals is right, which is why no test caught it.
describe("state-directory guards under a renamed product", () => {
  let dir: string;
  let previous: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sai-state-guards-"));
    const file = join(dir, "product.json");
    writeFileSync(file, JSON.stringify({
      name: "Acme Assistant",
      slug: "acme-ai",
      stateDirName: ".acme-ai",
      configFileName: "acme-ai.json",
      envPrefix: "ACME_AI",
      legacyStateDirNames: [".oldname"],
    }));
    previous = process.env["SAI_PRODUCT_FILE"];
    process.env["SAI_PRODUCT_FILE"] = file;
    reloadProduct();
  });

  afterEach(() => {
    if (previous === undefined) delete process.env["SAI_PRODUCT_FILE"];
    else process.env["SAI_PRODUCT_FILE"] = previous;
    reloadProduct();
    rmSync(dir, { recursive: true, force: true });
  });

  it("is the identity this file set, so the cases below are not the default ones", () => {
    expect(PRODUCT.stateDirName).toBe(".acme-ai");
    expect(stateDirNames()).toEqual([".acme-ai", ".oldname"]);
  });

  it("finds the state directory as a path segment: current name, legacy name, either separator, any case", () => {
    for (const path of [".acme-ai", ".acme-ai/sessions.json", "app/.ACME-AI/memory/x.json", "C:\\ws\\.acme-ai\\audit.jsonl", ".oldname/credentials.enc"]) {
      expect(pathHasStateDirSegment(path), path).toBe(true);
    }
    // A name that only contains it, and upstream's name, which this product never had.
    for (const path of ["notes/.acme-ai-backup.md", "x.acme-ai/y", ".starlingai/sessions.json", "src/index.ts"]) {
      expect(pathHasStateDirSegment(path), path).toBe(false);
    }
  });

  it("read_file's guard refuses what the renamed state directory holds, not only its key files", () => {
    for (const path of [".acme-ai/sessions.json", ".acme-ai/audit.jsonl", ".acme-ai/memory/user.json", "sub/.ACME-AI/x", ".oldname/sessions.json"]) {
      expect(isSensitiveWorkspacePath(path), path).toBe(true);
    }
    expect(isSensitiveWorkspacePath("docs/readme.md")).toBe(false);
  });

  it("a docker run cannot bind the renamed state directory, or what was written before the rename", () => {
    for (const source of ["/x/.acme-ai", "/srv/app/.acme-ai/memory", "/x/.oldname"]) {
      expect(() => assertSafeDockerRunArgs(["run", "-v", `${source}:/s`, "alpine"], "test"), source).toThrow(/sensitive/);
    }
    expect(() => assertSafeDockerRunArgs(["run", "-v", "/srv/app/workspace:/workspace", "alpine"], "test")).not.toThrow();
  });

  it("a docker-transport MCP server cannot mount it either", () => {
    for (const mount of ["/data/proj/.acme-ai:/state", "/data/proj/.oldname:/state"]) {
      expect(() => assertSafeMcpDockerConfig({ mounts: [mount] }, "srv"), mount).toThrow(/refused/);
    }
    expect(() => assertSafeMcpDockerConfig({ mounts: ["/data/proj/files:/files"] }, "srv")).not.toThrow();
  });
});
