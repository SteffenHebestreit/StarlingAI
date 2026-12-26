import { describe, expect, it } from "vitest";
import type { ChannelConfig } from "@/stores/channels";
import settingsPage from "../pages/Settings.vue?raw";
import { channelLists, listOf, withChannelLists } from "./channelLists";

const config = (more: Partial<ChannelConfig> = {}): ChannelConfig => ({ enabled: true, dmPolicy: "allowlist", ...more });
const lists = (more: Partial<ReturnType<typeof channelLists>> = {}) => ({ ...channelLists(config()), ...more });

describe("the lists of the channel form", () => {
  it("are shown as they were saved", () => {
    expect(channelLists(config({ allowFrom: ["mara@example.com", "jonas@example.com"], guildIds: ["900000000000000001"], allowedUserIds: [111, 222] })))
      .toEqual({ allowFrom: "mara@example.com, jonas@example.com", guildIds: "900000000000000001", allowedUserIds: "111, 222" });
    expect(channelLists(config())).toEqual({ allowFrom: "", guildIds: "", allowedUserIds: "" });
  });

  it.each([
    ["mara@example.com,jonas@example.com", 2],
    ["mara@example.com; jonas@example.com;", 2],
    ["mara@example.com jonas@example.com\n", 2],
    [" , ", 0],
  ])("are read from %j", (text, count) => {
    expect(listOf(text)).toEqual(["mara@example.com", "jonas@example.com"].slice(0, count));
  });

  it("are saved with the rest of the settings, each with the channel that has it", () => {
    const typed = lists({ allowFrom: "U1, U2", guildIds: "900000000000000007", allowedUserIds: "x" });
    expect(withChannelLists("slack", config({ allowFrom: ["ops"] }), typed)).toEqual(config({ allowFrom: ["U1", "U2"] }));
    expect(withChannelLists("discord", config({ guildIds: ["1"] }), { ...typed, allowFrom: "900000000000000003" })).toEqual(config({ allowFrom: ["900000000000000003"], guildIds: ["900000000000000007"] }));
    expect(withChannelLists("telegram", config({ allowFrom: ["ops"] }), lists({ allowedUserIds: "111 222;333" }))).toEqual(config({ allowFrom: ["ops"], allowedUserIds: [111, 222, 333] }));
  });

  // The list that remained was empty then, and that one lets everybody in.
  it.each(["@mara_example", "111, @mara_example", "+49 170 0000000", "111.5", "-100200", "0"])("do not drop %s from the Telegram users, but say that it is no ID", (text) => {
    expect(() => withChannelLists("telegram", config({ allowedUserIds: [111] }), lists({ allowedUserIds: text }))).toThrow(/^A Telegram user ID is a number such as 123456789\. This is none: /);
  });

  // A phone number with blanks was saved as three senders. Its owner was kept out, and nothing said why.
  it.each([
    ["signal", "+1 202 5550123", "+1, 202, 5550123"],
    ["signal", "+1-202-555-0123", "+1-202-555-0123"],
    ["signal", "+12025550123; 12025550199", "12025550199"],
    ["signal", "7D9E4A10-52C3-4B1F-8E77-0A1B2C3D4E5F", "7D9E4A10-52C3-4B1F-8E77-0A1B2C3D4E5F"],
    ["whatsapp", "+12025550123", "+12025550123"],
    ["whatsapp", "1 202 5550123", "1, 202"],
    ["whatsapp", "0012025550123", "0012025550123"],
    ["email", "Mara Muster <mara@example.com>", "Mara, Muster, <mara@example.com>"],
    ["email", "jonas@example.com, *@example.com, @example.com", "*@example.com, @example.com"],
    // As they stand in a JSON file, a letter, a list, a link, and at the end of a sentence.
    ["email", "\"mara@example.com\", 'jonas@example.com'", "\"mara@example.com\", 'jonas@example.com'"],
    ["email", "„mara@example.com“ «jonas@example.com»", "„mara@example.com“, «jonas@example.com»"],
    ["email", "„mara@example.com, jonas@example.com“", "„mara@example.com, jonas@example.com“"],
    ["email", "'mara@example.com •jonas@example.com o’neil@example.com", "'mara@example.com, •jonas@example.com, o’neil@example.com"],
    ["email", "mailto:mara@example.com (jonas@example.com) [ops@example.com]", "mailto:mara@example.com, (jonas@example.com), [ops@example.com]"],
    ["email", "mara@example.com, jonas@example.com.", "jonas@example.com."],
    // Patterns, a slip of the finger, and what the channel takes for nobody's address.
    ["email", "ops-*@example.com *.muster@example.com mara..m@example.com", "ops-*@example.com, *.muster@example.com, mara..m@example.com"],
    ["email", "mara@bücher.example \"mara\"@example.com ops@[192.0.2.7]", "mara@bücher.example, \"mara\"@example.com, ops@[192.0.2.7]"],
    ["discord", "@mara, <@900000000000000003>", "@mara, <@900000000000000003>"],
    ["slack", "@mara mara@example.com u012ab3cd", "@mara, mara@example.com, u012ab3cd"],
  ])("refuse for %s what can be no sender there, and say so: %j", (type, text, none) => {
    for (const dmPolicy of ["allowlist", "pairing"]) {
      const save = () => withChannelLists(type, config({ dmPolicy }), lists({ allowFrom: text }));
      expect(save).toThrow(/^An? \w+ sender is .+\. This is none: /);
      expect(save).toThrow(`This is none: ${none}`);
    }
  });

  it.each([
    ["signal", ["+12025550123", "+9991234", "7d9e4a10-52c3-4b1f-8e77-0a1b2c3d4e5f", "PNI:7d9e4a10-52c3-4b1f-8e77-0a1b2c3d4e5f"]],
    ["whatsapp", ["12025550123", "9991234"]],
    ["email", ["Mara@Example.com", "mara+bot@mail.example.com", "mara@xn--bcher-kva.example", "o'neil@example.com", "a!#$%&'+-/=?^_`{|}~.z@example.com", "cron@my_host.local", "root@localhost"]],
    ["discord", ["900000000000000003", "90000000000000003"]],
    ["slack", ["U012AB3CD", "W012AB3CD", "USLACKBOT"]],
  ])("take every sender that %s can name, and * for everybody", (type, senders) => {
    const allowFrom = ["*", ...senders];
    expect(withChannelLists(type, config(), lists({ allowFrom: allowFrom.join(", ") })).allowFrom).toEqual(allowFrom);
  });

  it("are left alone under a policy that does not look at them and hides their field", () => {
    for (const dmPolicy of ["open", "disabled"]) {
      expect(withChannelLists("whatsapp", config({ dmPolicy }), lists({ allowFrom: "+12025550123" })).allowFrom).toEqual(["+12025550123"]);
    }
  });

  it("may be emptied", () => {
    expect(withChannelLists("telegram", config({ allowedUserIds: [111] }), lists()).allowedUserIds).toEqual([]);
    expect(withChannelLists("email", config({ allowFrom: ["ops@example.com"] }), lists()).allowFrom).toEqual([]);
  });

  // A save replaces the whole stored record. Without it in the form, an empty list of Telegram users took the
  // place of the real one, and the bot answered everybody.
  it("cannot be saved before the stored ones are in the form", () => {
    const save = /<button[^>]*@click="submitChannelForm"[^>]*>/.exec(settingsPage)?.[0];
    expect(save).toMatch(/ :disabled="[^"]*!channelForm\.details"/);
  });
});
