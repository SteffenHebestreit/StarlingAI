import { expect, it } from "vitest";
import { nextTask } from "./nextTask";

it("runs each in a task of its own, in order, and none at once", async () => {
  const ran: string[] = [];
  await new Promise<void>((resolve) => {
    for (const name of ["one", "two"]) {
      nextTask(() => {
        ran.push(name);
        // What a promise leads to is still part of the task.
        void Promise.resolve().then(() => ran.push(`after ${name}`));
      });
    }
    nextTask(resolve);
    expect(ran).toEqual([]);
  });
  expect(ran).toEqual(["one", "after one", "two", "after two"]);
});
