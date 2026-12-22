import { describe, expect, it } from "vitest";
import { spokenQuestion } from "./spokenQuestion";

describe("spokenQuestion", () => {
  it("reads the question and its choices", () => {
    expect(spokenQuestion("Welche **Farbe** soll es sein?", ["Blau", "Grün.", "Rot"], "de"))
      .toBe("Welche Farbe soll es sein? Zur Auswahl stehen Blau, Grün oder Rot.");
    expect(spokenQuestion("Which day?", ["Monday", "Tuesday"], "en")).toBe("Which day? The options are Monday or Tuesday.");
  });

  it("reads the question alone when the choices are none, one, many or long", () => {
    expect(spokenQuestion("Wie heißt die Datei?", undefined, "de")).toBe("Wie heißt die Datei?");
    expect(spokenQuestion("Weiter?", ["Ja"], "de")).toBe("Weiter?");
    expect(spokenQuestion("Welche?", ["a", "b", "c", "d", "e", "f"], "de")).toBe("Welche?");
    expect(spokenQuestion("Welche?", ["a", "b".repeat(81)], "de")).toBe("Welche?");
  });

  it("does not repeat choices the question names itself", () => {
    expect(spokenQuestion("Lieber blau oder grün?", ["Blau", "Grün"], "de")).toBe("Lieber blau oder grün?");
  });
});
