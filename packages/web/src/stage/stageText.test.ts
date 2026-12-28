import { describe, expect, it } from "vitest";
import { stageText } from "./stageText";

describe("what a click on a draft writes into the field", () => {
  it("stands before what was typed already", () => {
    expect(stageText.changeInstead("de", "st4", "")).toBe("Ändere den Entwurf st4: ");
    expect(stageText.changeInstead("en", "st4", " shorter, please")).toBe("Change the draft st4: shorter, please");
  });

  it("is of the draft that was clicked last, and stands there once", () => {
    const first = stageText.changeInstead("de", "st4", "kürzer");
    expect(stageText.changeInstead("de", "st4", first)).toBe(first);
    const second = stageText.changeInstead("de", "st12", first);
    expect(second).toBe("Ändere den Entwurf st12: kürzer");
    expect(stageText.changeInstead("de", "st4", second)).toBe(first);
  });
});
