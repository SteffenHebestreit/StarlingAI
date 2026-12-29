// @ts-check
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { it } from "node:test";
import { WindowsInput } from "../src/input/windows.mjs";

/** The helper's side: says yes to everything, in its order. @param {(asked: string) => void} [on] called before each yes */
function helper(on = () => {}) {
  /** @type {string[]} */ const asked = [];
  const input = new WindowsInput("helper.ps1", () => {
    const [stdin, stdout] = [new PassThrough(), new PassThrough()];
    stdin.on("data", (chunk) => {
      for (const line of String(chunk).trim().split("\n")) {
        const [id, ...words] = line.split(" ");
        asked.push(words.join(" "));
        on(words.join(" "));
        stdout.write(`${id} ok\n`);
      }
    });
    stdout.write("0 ok\n");
    return /** @type {any} */ (Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), kill: () => true }));
  });
  return { input, asked };
}

it("a key combination on Windows is pressed in its order, and let go of in the other", async () => {
  const { input, asked } = helper();
  await input.keys(["ctrl", "w"]);
  assert.deepEqual(asked.map((each) => each.split(" ").at(-1)), ["down", "down", "up", "up"]);
  assert.deepEqual([asked[0].split(" ")[1], asked[1].split(" ")[1]], [asked[3].split(" ")[1], asked[2].split(" ")[1]]);
});

it("a stop between two keys of a combination leaves the second one out: alone it would be another key", async () => {
  let pressed = false;
  const { input, asked } = helper((what) => {
    if (pressed || !what.endsWith("down")) return;
    pressed = true;
    void input.release();
  });
  await input.keys(["ctrl", "w"]);
  assert.equal(asked.filter((each) => each.endsWith("down")).length, 1, asked.join(", "));
  assert.ok(asked.includes("release"));
});
