import { describe, expect, it } from "vitest";
import { withoutCall } from "./calledBy";

describe("withoutCall", () => {
  it.each([
    ["Hey Starling, wie wird das Wetter?", "Wie wird das Wetter?"],
    ["hey starling wie wird das wetter", "Wie wird das wetter"],
    // As recognisers write it that do not know the name.
    ["Hey Sterling, what's next?", "What's next?"],
    ["Hey, Stalin. Öffne die Tür.", "Öffne die Tür."],
    ["Hey Star Ling, stop.", "Stop."],
    ["Heystarling - stop", "Stop"],
    ["Hey, Starlings! Noch da?", "Noch da?"],
    ["HEY STARLING, STOP.", "STOP."],
    // The word after it takes the place of the letter that is missing, and is theirs all the same.
    ["Hey Starlin, I need a taxi.", "I need a taxi."],
    // Said twice, the second time is theirs to say.
    ["Hey Starling, hey Starling, hörst du mich?", "Hey Starling, hörst du mich?"],
  ])("takes the call from the beginning of %j", (said, rest) => {
    expect(withoutCall(said, "Hey Starling")).toBe(rest);
  });

  it.each(["Hey Starling.", "hey starling", "Hey, Sterling!"])("leaves nothing of the call alone: %j", (said) => {
    expect(withoutCall(said, "Hey Starling")).toBe("");
  });

  it.each([
    "Hey, stell den Wecker auf sieben.",
    "Wie wird das Wetter?",
    "Hey du, wer hat angerufen?",
    "What does hey Starling mean?",
    "Star Wars läuft heute Abend.",
    "?!",
    "",
  ])("leaves what does not begin with it as it was said: %j", (said) => {
    expect(withoutCall(said, "Hey Starling")).toBe(said);
  });

  it("knows a call of one word, or of a language with other letters", () => {
    expect(withoutCall("Computer, Licht aus", "Computer")).toBe("Licht aus");
    expect(withoutCall("Kommt er heute?", "Computer")).toBe("Kommt er heute?");
    // Most of it is there before its last word.
    expect(withoutCall("Guten Morgen, Lena, was steht an?", "Guten Morgen Lena")).toBe("Was steht an?");
    expect(withoutCall("Привет, Лена! Как дела?", "Привет Лена")).toBe("Как дела?");
  });
});
