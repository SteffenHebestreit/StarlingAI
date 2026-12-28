import { describe, expect, it } from "vitest";
import { stageText } from "./stageText";

describe("what a click on a draft writes into the field", () => {
  it("stands before what was typed already", () => {
    expect(stageText.changeInstead("de", "s4", "")).toBe("Ändere den Entwurf s4: ");
    expect(stageText.changeInstead("en", "s4", " shorter, please")).toBe("Change the draft s4: shorter, please");
  });

  it("is of the draft that was clicked last, and stands there once", () => {
    const first = stageText.changeInstead("de", "s4", "kürzer");
    expect(stageText.changeInstead("de", "s4", first)).toBe(first);
    const second = stageText.changeInstead("de", "s12", first);
    expect(second).toBe("Ändere den Entwurf s12: kürzer");
    expect(stageText.changeInstead("de", "s4", second)).toBe(first);
  });
});
