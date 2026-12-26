import type { ChannelConfig } from "@/stores/channels";

/**
 * The lists of a channel's settings, each as the text of its field in the channel form. They stay text until
 * Save. Read at every key, a field lost the comma just typed; read when the field was left, it was written over
 * whenever a late reply of the gateway rendered the page anew, and what was no ID vanished without a word.
 */
export interface ChannelLists {
  allowFrom: string;
  guildIds: string;
  allowedUserIds: string;
}

/** The entries of a field. No sender, server or user has a comma, a semicolon or a blank in its ID. */
export function listOf(text: string): string[] {
  return text.split(/[\s,;]+/).filter(Boolean);
}

export function channelLists({ allowFrom = [], guildIds = [], allowedUserIds = [] }: ChannelConfig): ChannelLists {
  return { allowFrom: allowFrom.join(", "), guildIds: guildIds.join(", "), allowedUserIds: allowedUserIds.join(", ") };
}

/**
 * The sender of a message as each channel names it to its rules (packages/core/src/channels), and how that is
 * told to whoever enters one. An entry in any other form matches no message, so it lets nobody in.
 */
const SENDERS: Record<string, { form: RegExp; told: string }> = {
  signal: {
    // Signal leaves out the number of somebody who hides it: that sender is a UUID.
    form: /^(\+[1-9]\d{6,14}|(PNI:)?[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12})$/,
    told: "A Signal sender is a phone number with its country code and without blanks, such as +12025550123, or a UUID in small letters.",
  },
  whatsapp: {
    form: /^[1-9]\d{6,14}$/,
    told: "A WhatsApp sender is a phone number with its country code, in digits alone, such as 12025550123.",
  },
  email: {
    // An address as senderOf in mail-reader.ts takes it from a mail. There it may have a * in it or a quotation mark
    // in front; here that is a pattern or a slip. Copied from a file, a list, a link or a sentence, an address brings
    // along quotation marks, a bullet, "mailto:" or a full stop, and a mail program shows bücher.example where the
    // mail says xn--bcher-kva.example.
    form: /^(?!['`])[\w!#$%&'+/=?^`{|}~-]+(\.[\w!#$%&'+/=?^`{|}~-]+)*@[\w-]+(\.[\w-]+)*$/,
    told: "An email sender is an address alone, such as you@example.com, without a name, quotation marks, a * or a full stop at its end. One at bücher.example is written you@xn--bcher-kva.example.",
  },
  discord: {
    form: /^[1-9]\d*$/,
    told: "A Discord sender is a user ID, a number such as 123456789012345678.",
  },
  slack: {
    form: /^[UW][A-Z\d]+$/,
    told: "A Slack sender is a member ID such as U012AB3CD.",
  },
};

/** Reads the fields that a channel of this type has into its settings. Throws what the user is to mend first. */
export function withChannelLists(type: string, config: ChannelConfig, lists: ChannelLists): ChannelConfig {
  if (type === "telegram") {
    const ids = listOf(lists.allowedUserIds);
    // Not simply left out: the list that remains may be empty, and an empty one lets everybody in.
    const none = ids.filter((id) => !/^[1-9]\d*$/.test(id));
    if (none.length > 0) throw new Error(`A Telegram user ID is a number such as 123456789. This is none: ${none.join(", ")}`);
    return { ...config, allowedUserIds: ids.map(Number) };
  }
  const allowFrom = listOf(lists.allowFrom);
  const sender = SENDERS[type];
  // Under the other policies the list does not count, and the form does not show it.
  if (sender && (config.dmPolicy === "allowlist" || config.dmPolicy === "pairing")) {
    // A phone number with blanks became three entries. Its owner was kept out, and nothing said why.
    const none = allowFrom.filter((entry) => entry !== "*" && !sender.form.test(entry));
    if (none.length > 0) throw new Error(`${sender.told} This is none: ${none.join(", ")}`);
  }
  return { ...config, allowFrom, ...(type === "discord" ? { guildIds: listOf(lists.guildIds) } : {}) };
}
