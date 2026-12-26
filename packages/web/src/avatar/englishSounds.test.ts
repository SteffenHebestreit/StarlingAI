import { expect, it } from "vitest";
import { englishSounds } from "./englishSounds";
import { letterSounds } from "./letterSounds";

const said = (word: string): string => englishSounds(word).map(([sound]) => sound).join(" ");

it.each([
  ["the", "TH UH"], ["of", "UH F"], ["one", "W UH T"], ["two", "T U"], ["do", "T U"], ["does", "T UH S"], ["done", "T UH T"],
  ["said", "S E T"], ["have", "H AE F"], ["love", "L UH F"], ["some", "S UH M"], ["come", "K UH M"], ["who", "H U"],
  ["you", "J U"], ["your", "J O R"], ["they", "TH E I"], ["would", "W U T"], ["could", "K U T"], ["should", "SH U T"], ["people", "M I M UH L"],
  ["water", "W O T UH R"], ["woman", "W U M UH T"], ["women", "W I M I T"], ["busy", "M I S I"], ["minute", "M I T I T"],
  ["eye", "A I"], ["heart", "H A R T"], ["island", "A I L UH T T"], ["colleague", "K A L I K"], ["sure", "SH U R"],
  ["sugar", "SH U K UH R"], ["once", "W UH T S"],
])("knows %s, which is not said as it is written", (word, sounds) => {
  expect(said(word)).toBe(sounds);
});

it.each([
  ["make", "M E I K"], ["time", "T A I M"], ["home", "H O U M"], ["cute", "K J U T"], ["these", "TH I S"],
  ["change", "T SH E I T SH"], ["taste", "T E I S T"],
])("leaves the last e of %s unsaid and makes the vowel before it long", (word, sounds) => {
  expect(said(word)).toBe(sounds);
});

it.each([
  ["week", "W I K"], ["sea", "S I"], ["chief", "T SH I F"], ["rain", "R E I T"], ["day", "T E I"], ["boat", "M O U T"],
  ["road", "R O U T"], ["food", "F U T"], ["blue", "M L U"], ["fruit", "F R U T"], ["soup", "S U M"], ["touch", "T UH T SH"],
  ["couch", "K A U T SH"], ["house", "H A U S"], ["cow", "K A U"], ["snow", "S T O U"], ["new", "T U"], ["boy", "M O I"],
  ["oil", "O I L"], ["law", "L O"], ["night", "T A I T"], ["eight", "E I T"], ["weigh", "W E I"], ["caught", "K O T"],
  ["thought", "TH O T"], ["enough", "I T UH F"], ["though", "TH O U"], ["toe", "T O U"], ["cough", "K O F"], ["laugh", "L AE F"],
  ["head", "H E T"], ["heavy", "H E F I"], ["health", "H E L TH"], ["again", "UH K E T"], ["idea", "A I T I UH"],
  ["build", "M I L T"], ["board", "M O R T"], ["broad", "M R O T"], ["soul", "S O U L"], ["own", "O U T"],
  ["growth", "K R O U TH"], ["down", "T A U T"], ["receive", "R I S I F"], ["journey", "SH ER R T I"],
  ["goodbye", "K U T M A I"], ["southern", "S UH TH UH R T"], ["scientist", "S A I UH T T I S T"], ["video", "F I T I O U"],
  ["psychology", "S A I K A L UH SH I"], ["dynamic", "T A I T AE M I K"], ["microphone", "M A I K R UH F O U T"],
])("reads the vowels of %s", (word, sounds) => {
  expect(said(word)).toBe(sounds);
});

it.each([
  ["all", "O L"], ["callback", "K O L M AE K"], ["half", "H AE F"], ["alphabet", "AE L F UH M I T"], ["calm", "K A M"],
  ["wash", "W A SH"], ["find", "F A I T T"], ["old", "O U L T"], ["most", "M O U S T"], ["dog", "T O K"], ["lost", "L O S T"],
  ["full", "F U L"], ["mother", "M UH TH UH R"], ["month", "M UH T TH"], ["Monday", "M UH T T E I"],
  ["product", "M R A T UH K T"], ["truth", "T R U TH"], ["create", "K R I E I T"], ["location", "L O U K E I SH UH T"],
  ["warranty", "W O R UH T T I"],
])("knows what the letters around it make of the vowel in %s", (word, sounds) => {
  expect(said(word)).toBe(sounds);
});

it.each([
  ["car", "K A R"], ["war", "W O R"], ["more", "M O R"], ["door", "T O R"], ["her", "H ER R"], ["bird", "M ER R T"],
  ["turn", "T ER R T"], ["work", "W ER R K"], ["care", "K E R"], ["air", "E R"], ["here", "H I R"], ["fire", "F A I UH R"],
  ["course", "K O R S"], ["learn", "L ER R T"], ["early", "ER R L I"], ["flower", "F L A U UH R"], ["market", "M A R K I T"],
])("reads the vowel before the r of %s", (word, sounds) => {
  expect(said(word)).toBe(sounds);
});

it.each([
  ["ship", "SH I M"], ["three", "TH R I"], ["which", "W I T SH"], ["whole", "H O U L"], ["write", "R A I T"], ["know", "T O U"],
  ["knee", "T I"], ["phone", "F O U T"], ["psychology", "S A I K A L UH SH I"], ["quick", "K W I K"],
  ["watch", "W A T SH"], ["bridge", "M R I SH"], ["school", "S K U L"], ["chrome", "K R O U M"],
  ["technical", "T E K T I K UH L"], ["headache", "H E T E I K"], ["long", "L O K"], ["finger", "F I K UH R"],
  ["lamb", "L AE M"], ["doubt", "T A U T"], ["sign", "S A I T"], ["talk", "T O K"], ["box", "M A K S"], ["yes", "J E S"],
  ["happy", "H AE M I"],
])("reads the consonants of %s", (word, sounds) => {
  expect(said(word)).toBe(sounds);
});

it.each([
  ["city", "S I T I"], ["cat", "K AE T"], ["page", "M E I SH"], ["big", "M I K"], ["get", "K E T"], ["begin", "M I K I T"],
  ["guess", "K E S"], ["girl", "K ER R L"], ["suggest", "S UH SH E S T"], ["budget", "M UH SH I T"],
  ["language", "L AE K K W I SH"], ["George", "SH O R SH"],
])("tells by what follows how the c or the g of %s is said", (word, sounds) => {
  expect(said(word)).toBe(sounds);
});

it.each([
  ["teacher", "T I T SH UH R"], ["technology", "T E K T A L UH SH I"], ["mechanic", "M UH K AE T I K"], ["echo", "E K O U"],
  ["architect", "A R K UH T E K T"], ["archer", "A R T SH UH R"], ["arches", "A R T SH I S"], ["orchestra", "O R K E S T R UH"], ["search", "S ER R T SH"],
  ["monarch", "M A T UH R K"], ["interchange", "I T T UH R T SH E I T SH"],
])("knows whether the ch of %s is a k", (word, sounds) => {
  expect(said(word)).toBe(sounds);
});

it.each([
  ["Thomas", "T A M UH S"], ["Michael", "M A I K UH L"], ["Michelle", "M I SH E L"], ["Rachel", "R E I T SH UH L"],
  ["Olivia", "O U L I F I UH"], ["Chicago", "SH I K A K O U"], ["Phoenix", "F I T I K S"], ["Tokyo", "T O U K I O U"],
  ["Ukraine", "J U K R E I T"], ["Python", "M A I TH A T"], ["Louis", "L U I S"], ["Louise", "L U I S"],
])("knows the name %s", (word, sounds) => {
  expect(said(word)).toBe(sounds);
});

it.each([
  ["nation", "T E I SH UH T"], ["variation", "F E R I E I SH UH T"], ["vision", "F I SH UH T"],
  ["question", "K W E S T SH UH T"], ["special", "S M E SH UH L"], ["picture", "M I K T SH UH R"], ["measure", "M E SH UH R"],
  ["education", "E SH UH K E I SH UH T"], ["reaction", "R I AE K SH UH T"], ["famous", "F E I M UH S"],
  ["previous", "M R I F I UH S"], ["table", "T E I M UH L"], ["message", "M E S I SH"], ["notice", "T O U T I S"],
  ["captain", "K AE M T UH T"], ["dictionary", "T I K SH UH T E R I"], ["organize", "O R K UH T A I S"],
  ["modify", "M A T UH F A I"], ["apply", "UH M L A I"], ["region", "R I SH UH T"], ["society", "S UH S A I UH T I"],
  ["accurate", "AE K J UH R I T"], ["update", "UH M T E I T"], ["actual", "AE K T SH U UH L"], ["element", "E L UH M UH T T"],
  ["hundred", "H UH T T R I T"], ["safety", "S E I F T I"], ["natural", "T AE T SH UH R UH L"],
  ["individual", "I T T UH F I SH U UH L"], ["magazine", "M AE K UH S I T"], ["exposure", "I K S M O U SH UH R"],
  ["exclusive", "I K S K L U S I F"], ["configure", "K UH T F I K J UH R"], ["organization", "O R K UH T UH S E I SH UH T"],
  ["January", "SH AE T J U E R I"], ["boundary", "M A U T T UH R I"],
])("knows the ending of %s", (word, sounds) => {
  expect(said(word)).toBe(sounds);
});

it.each([
  ["books", "M U K S"], ["boxes", "M A K S I S"], ["wishes", "W I SH I S"], ["potatoes", "M UH T E I T O U S"],
  ["played", "M L E I T"], ["wanted", "W A T T I T"], ["making", "M E I K I K"], ["writing", "R A I T I K"],
  ["changing", "T SH E I T SH I K"], ["dancing", "T AE T S I K"], ["running", "R UH T I K"], ["opened", "O U M UH T T"],
  ["visiting", "F I S I T I K"], ["number", "T UH M M UH R"], ["careful", "K E R F UH L"], ["sadness", "S AE T T I S"],
  ["basically", "M E I S I K L I"], ["movement", "M U F M UH T T"], ["cities", "S I T I S"],
  ["strategies", "S T R AE T UH SH I S"], ["disabled", "T I S E I M UH L T"], ["handled", "H AE T T UH L T"],
  ["deleted", "T I L I T I T"], ["installed", "I T S T O L T"], ["associated", "UH S O U SH I E I T I T"],
])("finds the word that %s is made from", (word, sounds) => {
  expect(said(word)).toBe(sounds);
});

it.each([
  ["about", "UH M A U T"], ["today", "T U T E I"], ["address", "UH T R E S"], ["computer", "K UH M M J U T UH R"],
  ["remember", "R I M E M M UH R"], ["respond", "R I S M A T T"], ["important", "I M M O R T UH T T"],
  ["animal", "AE T UH M UH L"], ["family", "F AE M L I"], ["electric", "I L E K T R I K"],
  ["electricity", "I L E K T R I S UH T I"], ["object", "A M SH E K T"], ["control", "K UH T T R O U L"],
  ["identity", "A I T E T T UH T I"], ["geography", "SH I A K R UH F I"], ["community", "K UH M J U T UH T I"],
])("says in full only the vowels of %s that are stressed", (word, sounds) => {
  expect(said(word)).toBe(sounds);
});

it.each([
  ["something", "S UH M TH I K"], ["everyone", "E F R I W UH T"], ["output", "A U T M U T"], ["homework", "H O U M W ER R K"],
  ["website", "W E M S A I T"], ["database", "T E I T UH M E I S"], ["understand", "UH T T UH R S T AE T T"],
  ["unhappy", "UH T H AE M I"], ["whatever", "W A T E F UH R"], ["wildlife", "W A I L T L A I F"],
  ["namespace", "T E I M S M E I S"], ["GitHub", "K I T H UH M"], ["github", "K I T H UH M"], ["TypeScript", "T A I M S K R I M T"],
  ["doubleyou", "T UH M UH L J U"],
])("takes %s apart", (word, sounds) => {
  expect(said(word)).toBe(sounds);
});

it.each([
  ["colour", "color"], ["favourite", "favorite"], ["centre", "center"], ["theatre", "theater"], ["litres", "liters"],
  ["programme", "program"], ["travelling", "traveling"],
])("says %s like %s", (british, american) => {
  expect(said(british)).toBe(said(american));
});

it.each([
  ["don't", "T O U T T"], ["can't", "K AE T T"], ["isn't", "I S UH T T"], ["you're", "J O R"], ["we've", "W I F"],
  ["I'm", "A I M"], ["they'll", "TH E I L"], ["she's", "SH I S"], ["o'clock", "UH K L A K"], ["John's", "SH A T S"],
  ["boss's", "M O S I S"], ["page's", "M E I SH I S"],
])("reads %s with its apostrophe", (word, sounds) => {
  expect(said(word)).toBe(sounds);
  expect(said(word.replace("'", "’"))).toBe(sounds);
});

it("does not mind capitals and accents", () => {
  expect(said("WATER")).toBe(said("water"));
  expect(said("Résumé")).toBe(said("resume"));
  expect(said("naïve".normalize("NFD"))).toBe(said("naive"));
});

it("reads a word with a letter that English does not have as a foreign one", () => {
  expect(englishSounds("Łódź")).toEqual(letterSounds("Łódź"));
});

it("gives every sound its usual length", () => {
  expect(englishSounds("shy")).toEqual([["SH", 0.13], ["A", 0.07], ["I", 0.05]]);
  expect(englishSounds("city")).toEqual([["S", 0.1], ["I", 0.06], ["T", 0.06], ["I", 0.09]]);
});

it("has a sound for every word with a letter, and none for anything else", () => {
  for (const letter of "abcdefghijklmnopqrstuvwxyz") expect(englishSounds(letter), letter).not.toEqual([]);
  for (const nothing of ["", "'", "’’", "42", "...", "🙂", "\u0301", "漢字"]) expect(englishSounds(nothing), nothing).toEqual([]);
});

it("says anything at all, and in a moment", () => {
  const signs = [..."aeiouyaeiouybcdfghjklmnpqrstvwxyzstnrle'’-éßłΩж漢🙂\u0301\u200d7 "];
  let seed = 1;
  const next = (below: number): number => (seed = (seed * 48271) % 2147483647) % below;
  const words = Array.from({ length: 3000 }, () => Array.from({ length: 1 + next(16) }, () => signs[next(signs.length)]).join(""));
  words.push("a".repeat(10_000), "strength".repeat(1_250), "aeiouy'".repeat(1_400), "ing".repeat(20_000));
  const start = performance.now();
  const sounds = words.flatMap((word) => englishSounds(word));
  expect(performance.now() - start).toBeLessThan(5_000);
  expect(sounds.filter(([sound, seconds]) => !/^[A-Z]+$/.test(sound) || !(seconds > 0))).toEqual([]);
});
