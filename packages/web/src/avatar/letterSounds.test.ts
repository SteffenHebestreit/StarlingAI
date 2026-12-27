import { expect, it } from "vitest";
import { letterSounds } from "./letterSounds";

it.each([
  ["hola", "H O L A"],
  ["gracias", "K R A S I A S"],
  ["mucho", "M U SH O"],
  ["llama", "L A M A"],
  ["dziękuję", "T S I E K U I E"],
  ["szkoła", "SH K O W A"],
  ["København", "K OE M E T H A F T"],
  ["été", "E T E"],
  ["taxi", "T A K S I"],
  ["мир", ""],
])("reads %s letter by letter", (word, sounds) => {
  expect(letterSounds(word).map(([sound]) => sound).join(" ")).toBe(sounds);
});

it("gives a vowel more time than a consonant", () => {
  const [consonant, vowel] = letterSounds("ma");
  expect(vowel![1]).toBeGreaterThan(consonant![1]);
});
