/**
 * Two things that kept the stack from starting on somebody else's computer: a Docker API version newer than
 * the engine's, which the docker CLI does not lower by itself once one is given, and an empty list in
 * start.sh, which the Bash 3.2 of macOS takes for an unset variable under `set -u`.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const read = (file: string): string => readFileSync(root + file, "utf8").replace(/\r\n/g, "\n");

describe("the stack starts", () => {
  it("on every Docker Engine from 25 on: no service asks for a newer API", () => {
    const versions = [...read("docker-compose.yml").matchAll(/^\s*- DOCKER_API_VERSION=(\S+)/gm)].map((match) => match[1]);
    expect(versions).toEqual(["1.44", "1.44"]);
  });

  it("with the Bash of macOS: start.sh opens a list that can be empty only where it has something in it", () => {
    const code = read("start.sh").split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
    const startEmpty = [...code.matchAll(/^\s*(\w+)=\(\)\s*$/gm)].map((match) => match[1]!);
    expect(startEmpty).toContain("profile_args");
    for (const list of startEmpty) {
      const guarded = code.replaceAll(`\${${list}[@]+"\${${list}[@]}"}`, "");
      expect(guarded, list).not.toContain(`\${${list}[@]}`);
    }
  });
});
