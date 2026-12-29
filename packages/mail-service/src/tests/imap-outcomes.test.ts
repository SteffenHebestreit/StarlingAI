import net from "node:net";
import type { AddressInfo } from "node:net";
import { ImapFlow } from "imapflow";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { MailAccountClient } from "../imap-client.js";
import type { MailAccountConfig } from "../types.js";

/**
 * What a search, a move and a delete answer is what became of the mail on the server.
 *
 * The library catches the failure of these commands itself and answers `false`. Nobody looked at that: after
 * a connection lost in the middle the user read "No unread messages found" or "Moved 1 message(s)", and a
 * move into a folder that did not exist was reported as done too. On a server without the MOVE extension
 * that mail was gone, because the library deletes the original whatever became of the copy.
 *
 * So the library is the real one here, and the server a small one on loopback that fails at one command.
 */

type Failure = "hangs up" | "says goodbye and nothing more" | "does it and hangs up" | "answers and hangs up" | "answers after a goodbye" | "answers unreadably" | "only says so" | `NO ${string}` | `BAD ${string}`;

interface ServerOptions {
  /** The folders, each with the uids in it. */
  folders?: Record<string, number[]>;
  /** What the server does at a command that begins like this. */
  at?: Record<string, Failure>;
  /** Whether it offers MOVE. */
  move?: boolean;
  /** The prefix all folders but the INBOX lie below, such as "INBOX.". */
  prefix?: string;
  /** The prefixes other people's folders and the public ones lie below. */
  others?: { other?: string; shared?: string };
  /** The folders it marks as special ones, such as { Bin: "\\Trash" }. */
  marks?: Record<string, string>;
  /** Folders it lists only as the parent of others: they hold no mail until they are made. */
  parents?: string[];
  /** Folders it takes and does not list. */
  unlisted?: string[];
  /** The mails that are more than a number: their one part, an HTML text. */
  html?: Record<number, string>;
}

const servers: Array<{ close: () => void }> = [];

async function mailServer({ folders = { INBOX: [1, 2], Archive: [], Trash: [] }, at = {}, move = true, prefix = "", others = {}, marks, parents = [], unlisted = [], html = {} }: ServerOptions = {}) {
  const commands: string[] = [];
  /** What was searched for in which folder. */
  const searches: string[] = [];
  const markedDeleted = new Set<string>();
  const delimiter = prefix.slice(-1) || "/";
  const capabilities = ["IMAP4rev1", "UIDPLUS", "NAMESPACE", "WITHIN", ...(marks ? ["SPECIAL-USE"] : []), ...(move ? ["MOVE"] : [])].join(" ");
  const sockets = new Set<net.Socket>();
  let nextUid = 100;

  const server = net.createServer((socket) => {
    sockets.add(socket);
    let received = "";
    let selected = "INBOX";
    const send = (...lines: string[]): void => { socket.write(lines.map((line) => `${line}\r\n`).join("")); };
    const drop = (uid: number): void => { folders[selected] = folders[selected]!.filter((one) => one !== uid); };
    /** Puts the mail into the other folder; false when there is no such folder. */
    const copy = (uid: number, target: string): boolean => {
      if (!folders[target]) return false;
      if (folders[selected]!.includes(uid)) folders[target]!.push(nextUid++);
      return true;
    };
    const missing: Failure = "NO [TRYCREATE] Mailbox does not exist";
    const work: Record<string, (args: string[]) => string[] | Failure> = {
      CAPABILITY: () => [`CAPABILITY ${capabilities}`],
      NAMESPACE: () => [`NAMESPACE ${[prefix, others.other, others.shared].map((one) => (one === undefined ? "NIL" : `(("${one}" "${delimiter}"))`)).join(" ")}`],
      LIST: ([reference = "", pattern = ""]) => [...new Set([...parents, ...Object.keys(folders)])]
        .filter((name) => !unlisted.includes(name) && (pattern === "*" ? name.startsWith(reference) : name === reference + pattern))
        .map((name) => `LIST (${folders[name] ? marks?.[name] ?? "" : "\\Noselect"}) "${delimiter}" "${name}"`),
      STATUS: ([name = ""]) => (folders[name] ? [`STATUS "${name}" (UIDVALIDITY 1)`] : missing),
      // As Dovecot does with some stores: a separator at the end of the name asks for a parent of others, no more.
      CREATE: ([name = ""]) => { if (name.endsWith(delimiter)) parents.push(name.slice(0, -1)); else folders[name] = []; return []; },
      SELECT: ([name = ""]) => {
        if (!folders[name]) return missing;
        selected = name;
        const flags = "(\\Seen \\Deleted)";
        return [`${folders[name]!.length} EXISTS`, `FLAGS ${flags}`, `OK [PERMANENTFLAGS ${flags}] kept`, "OK [UIDVALIDITY 1] valid"];
      },
      "UID SEARCH": (args) => {
        const terms = args.join(" ");
        searches.push(`${selected}: ${terms}`);
        // As Dovecot does, which offers WITHIN: it goes back by seconds, and refuses to go back by none.
        return /(?:OLDER|YOUNGER) 0\b/.test(terms) ? "BAD Invalid search interval parameter" : [["SEARCH", ...folders[selected]!].join(" ")];
      },
      "UID FETCH": ([uids = "", ...wanted]) => uids.split(",").map(Number).filter((uid) => folders[selected]!.includes(uid)).map((uid) => {
        const text = html[uid];
        if (text === undefined) return `1 FETCH (UID ${uid})`;
        const address = '((NIL NIL "anna" "example.com"))';
        const many = `(${'(NIL NIL "ben" "example.com")'.repeat(500)})`;
        const part = /BODY\.PEEK\[1\](?:<0\.(\d+)>)?/.exec(wanted.join(" "));
        const sent = text.slice(0, Number(part?.[1] ?? text.length));
        return part ? `1 FETCH (UID ${uid} BODY[1]${part[1] ? "<0>" : ""} {${sent.length}}\r\n${sent})`
          : `1 FETCH (UID ${uid} ENVELOPE (NIL "${"s".repeat(5_000)}" ${address} ${address} ${address} ${many} NIL NIL NIL "<${uid}@example.com>") BODYSTRUCTURE ("TEXT" "HTML" ("CHARSET" "utf-8") NIL NIL "8BIT" ${text.length} 1))`;
      }),
      "UID MOVE": ([uid, target = ""]) => {
        if (!copy(Number(uid), target)) return missing;
        drop(Number(uid));
        return [];
      },
      "UID COPY": ([uid, target = ""]) => (copy(Number(uid), target) ? [] : missing),
      "UID STORE": ([uid]) => { markedDeleted.add(`${selected} ${uid}`); return []; },
      "UID EXPUNGE": ([uid]) => { if (markedDeleted.has(`${selected} ${uid}`)) drop(Number(uid)); return []; },
    };

    socket.on("error", () => undefined);
    socket.on("data", (chunk) => {
      received += chunk.toString("latin1");
      for (let end = received.indexOf("\r\n"); end >= 0; end = received.indexOf("\r\n")) {
        const [tag, ...words] = received.slice(0, end).split(" ");
        received = received.slice(end + 2);
        const name = words.splice(0, words[0] === "UID" ? 2 : 1).join(" ");
        const args = words.map((word) => word.replace(/^"|"$/g, ""));
        const line = [name, ...args].join(" ");
        commands.push(line);
        const failure = Object.entries(at).find(([start]) => line.startsWith(start))?.[1];
        if (failure === "says goodbye and nothing more") { send("* BYE shutting down"); return; }
        if (name === "LOGOUT") { socket.end(`* BYE bye\r\n${tag} OK bye\r\n`); return; }
        if (failure === "hangs up") { socket.resetAndDestroy(); return; }
        const answer = failure?.startsWith("NO") ? failure : failure === "only says so" ? [] : work[name]?.(args) ?? [];
        if (failure === "does it and hangs up") { socket.resetAndDestroy(); return; }
        const goodbye = failure === "answers after a goodbye" ? ["* BYE shutting down"] : [];
        if (typeof answer === "string") send(`${tag} ${answer}`);
        else send(...answer.map((one) => `* ${one}`), ...goodbye, `${tag} OK ${failure === "answers unreadably" ? "[COPYUID" : "done"}`);
        if (failure === "answers and hangs up") { socket.end(); return; }
      }
    });
    send(`* OK [CAPABILITY ${capabilities}] ready`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push({ close: () => { server.close(); for (const socket of sockets) socket.destroy(); } });

  const account: MailAccountConfig = {
    id: "work",
    address: "me@example.com",
    imap: { host: "127.0.0.1", port: (server.address() as AddressInfo).port, secure: false, user: "me", pass: "pass" },
    smtp: { host: "127.0.0.1", port: 9, secure: false, user: "me", pass: "pass" },
  };
  /** The commands that change a folder. */
  const changes = (): string[] => commands.filter((line) => /^UID (?:MOVE|COPY|STORE|EXPUNGE)/.test(line));
  return { account, commands, folders, changes, searches, client: new MailAccountClient(account), connections: () => [...sockets].filter((socket) => !socket.destroyed).length };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) server.close();
});

describe("a search that got no answer", () => {
  it.each([
    ["the connection is lost", "hangs up", /connection to the mail server was lost while INBOX of work was being searched/],
    ["the server refuses", "NO [UNAVAILABLE] try later", /mail server refused to search INBOX of work/],
    ["the answer cannot be read", "answers unreadably", /mail server gave no readable answer while INBOX of work was being searched/],
    // The library sends no FETCH then, and ends as if the messages found were not there.
    ["the server says goodbye before the messages are fetched", "answers after a goodbye", /connection to the mail server was lost before the messages could be read/],
  ] as const)("fails instead of finding nothing when %s", async (_what, failure, said) => {
    const { client } = await mailServer({ at: { "UID SEARCH": failure } });
    await expect(client.searchSummaries("is:unread")).rejects.toThrow(said);
    await expect(client.search("is:unread")).rejects.toThrow(said);
  });

  it("fails too when it is the messages found that cannot be read", async () => {
    const { client } = await mailServer({ at: { "UID FETCH": "answers unreadably" } });
    await expect(client.searchSummaries("is:unread")).rejects.toThrow(/Failed to parse the server response/);
  });
});

// Some servers leave the line open after their goodbye. The library waited five minutes for an answer then.
describe("a server that says goodbye and does not hang up", () => {
  it("keeps nobody waiting who asked it for something", async () => {
    const { client, connections } = await mailServer({ at: { "UID SEARCH": "says goodbye and nothing more" } });
    const began = performance.now();
    await expect(client.searchSummaries("is:unread")).rejects.toThrow(/connection to the mail server was lost while INBOX of work was being searched/);
    expect(performance.now() - began).toBeLessThan(6_000);
    await vi.waitFor(() => expect(connections()).toBe(0));
  });

  it("keeps nobody waiting who has got the answer already", async () => {
    const { client, connections } = await mailServer({ at: { LOGOUT: "says goodbye and nothing more" } });
    const began = performance.now();
    await expect(client.moveMessage("INBOX", 1, "Archive")).resolves.toEqual({ destination: "Archive" });
    expect(performance.now() - began).toBeLessThan(6_000);
    await vi.waitFor(() => expect(connections()).toBe(0));
  });
});

describe("a server that lets nobody get on", () => {
  it.each([["the password", { LOGIN: "NO [AUTHENTICATIONFAILED] Wrong password" }], ["the list of the folders", { LIST: "NO not now" }]] as const)("is left at once when it refuses %s", async (_what, at) => {
    const { client, connections } = await mailServer({ at });
    await expect(client.listMailboxes()).rejects.toThrow();
    await vi.waitFor(() => expect(connections()).toBe(0));
  });
});

describe("a listing", () => {
  it("reads the beginning of a mail's text alone, however long its sender made it, its subject and the row of its recipients", async () => {
    const html = { 1: `<p title="a">Hello <b>Ben</b></p>${"<".repeat(3_000_000)}`, 2: "<".repeat(3_000_000) };
    const { client, commands } = await mailServer({ html });
    const began = performance.now();
    // By number: without a date, each counts as of the moment it was read.
    const listing = (await client.searchSummaries("")).sort((a, b) => a.uid - b.uid);
    // Of the second one alone, looking for the end of a tag from every "<" took minutes.
    expect(performance.now() - began).toBeLessThan(5_000);
    expect(listing.map((mail) => mail.textPreview.slice(0, 9))).toEqual(["Hello Ben", "<<<<<<<<<"]);
    for (const mail of listing) {
      expect(mail.from).toBe("anna@example.com");
      expect(mail.to).toMatch(/^ben@example\.com, ben@.*…$/);
      expect(mail.to.length + mail.subject.length).toBeLessThan(2_100);
    }
    expect(commands.filter((line) => line.includes("BODY.PEEK[1]"))).toEqual([expect.stringContaining("BODY.PEEK[1]<0.32768>")]);
  });

  it.each([
    ["a sign for less than", "<p>5 < 6 <b>is</b> right</p>", "5 < 6 is right"],
    ["one in an attribute", '<p title="a<b">Hello</p>', "Hello"],
    ["a comment", "<!-- x < y > z --><!--[if mso]><p>Old</p><![endif]-->Hello", "Hello"],
    ["a style sheet", "<html><STYLE type='text/css'><!-- p > b { color: red } --></style ><body>Hello</body></html>", "Hello"],
    ["a script", "<script>if (a < b) { say('<p>no</p>') }</script>Hello", "Hello"],
    ["a tag that is longer than what is read", `Hello <img src="data:image/png;base64,${"iVBO".repeat(10_000)}"> Ben`, "Hello"],
    ["a style sheet that is longer than what is read", `Hello <style>${"p { color: red } ".repeat(3_000)}</style> Ben`, "Hello"],
    ["an element that is only called like one", "<styled>Hello</styled> <script-x>Ben</script-x>", "Hello Ben"],
  ])("shows of an HTML text what a reader sees: %s", async (_what, html, shown) => {
    const { client } = await mailServer({ html: { 1: html }, folders: { INBOX: [1] } });
    expect((await client.searchSummaries("")).map((mail) => mail.textPreview)).toEqual([shown]);
  });
});

describe("a move or a delete whose outcome nobody knows", () => {
  it.each([
    ["the connection was lost and it had not been done", "hangs up", "The connection to the mail server was lost", { INBOX: [1, 2], Archive: [], Trash: [] }],
    ["the connection was lost and it had been done", "does it and hangs up", "The connection to the mail server was lost", { INBOX: [2], Archive: [100], Trash: [] }],
    ["it was done and answered unreadably", "answers unreadably", "The mail server gave no readable answer", { INBOX: [2], Archive: [100], Trash: [] }],
  ] as const)("claims neither when %s", async (_what, failure, why, left) => {
    const { client, folders } = await mailServer({ at: { "UID MOVE": failure } });
    await expect(client.moveMessage("INBOX", 1, "Archive")).rejects.toThrow(
      `${why} while message INBOX#1 of work was being moved to Archive: it may or may not have been moved. Look in both mailboxes before trying again.`,
    );
    expect(folders).toEqual(left);
  });

  // The library throws then, where it answers `false` for a connection lost in the command.
  it("claims neither when the connection is gone before the move is sent", async () => {
    const { client, folders } = await mailServer();
    const move = ImapFlow.prototype.messageMove;
    vi.spyOn(ImapFlow.prototype, "messageMove").mockImplementation(function (this: ImapFlow, ...args) {
      this.close();
      return move.apply(this, args);
    });
    await expect(client.moveMessage("INBOX", 1, "Archive")).rejects.toThrow(/being moved to Archive: it may or may not have been moved/);
    expect(folders["INBOX"]).toEqual([1, 2]);
  });

  it("claims neither for a delete, into the trash or for good", async () => {
    const trashed = await mailServer({ at: { "UID MOVE": "hangs up" } });
    await expect(trashed.client.deleteMessage("INBOX", 1)).rejects.toThrow(/being moved to Trash: it may or may not have been moved/);
    for (const command of ["UID STORE", "UID EXPUNGE"]) {
      const gone = await mailServer({ at: { [command]: "hangs up" } });
      await expect(gone.client.deleteMessage("INBOX", 1, true)).rejects.toThrow(/INBOX#1 of work was being deleted: it may or may not be gone/);
    }
  });
});

describe("a move or a delete the server refuses", () => {
  it("fails and says that the mail is still there", async () => {
    const moved = await mailServer({ at: { "UID MOVE 1": "NO [OVERQUOTA] mailbox full", "UID MOVE 2": "hangs up" } });
    await expect(moved.client.moveMessage("INBOX", 1, "Archive")).rejects.toThrow(/refused to move message INBOX#1 of work to Archive: it is still in INBOX/);
    // What it said to that one is not its answer to the next.
    await expect(moved.client.moveMessage("INBOX", 2, "Archive")).rejects.toThrow(/INBOX#2 of work was being moved to Archive: it may or may not have been moved/);
    // The EXPUNGE after a refused mark is answered with OK, and the library reports the mail as deleted.
    for (const command of ["UID STORE", "UID EXPUNGE"]) {
      const deleted = await mailServer({ at: { [command]: "NO [NOPERM] not allowed" } });
      await expect(deleted.client.deleteMessage("INBOX", 1, true)).rejects.toThrow(/refused to delete message INBOX#1 of work: it is still there/);
      expect(deleted.folders["INBOX"]).toEqual([1, 2]);
    }
  });
});

// Where the rights forbid a deletion, Dovecot answers the mark and the EXPUNGE with OK and keeps the mail.
describe("a deletion the server only says it has done", () => {
  it("is not reported as done", async () => {
    const { client, folders } = await mailServer({ at: { "UID EXPUNGE": "only says so" } });
    await expect(client.deleteMessage("INBOX", 1, true)).rejects.toThrow(/refused to delete message INBOX#1 of work: it is still there/);
    expect(folders["INBOX"]).toEqual([1, 2]);
  });

  it("claims neither when the connection is lost before anybody can look", async () => {
    const { client } = await mailServer({ at: { "UID EXPUNGE": "answers and hangs up" } });
    await expect(client.deleteMessage("INBOX", 1, true)).rejects.toThrow(/connection to the mail server was lost while message INBOX#1 of work was being deleted: it may or may not be gone/);
  });
});

describe("a mail that is not there", () => {
  // The server skips a uid it does not have and answers OK.
  it("is neither moved nor deleted, and the answer says so", async () => {
    const { client, changes } = await mailServer();
    await expect(client.moveMessage("INBOX", 9, "Archive")).resolves.toBeNull();
    await expect(client.deleteMessage("INBOX", 9)).resolves.toBeNull();
    await expect(client.deleteMessage("INBOX", 9, true)).resolves.toBeNull();
    expect(changes()).toEqual([]);
  });

  it("is not said to be missing when the server was gone before it could be asked for", async () => {
    const { client, changes } = await mailServer({ at: { SELECT: "answers and hangs up" } });
    await expect(client.moveMessage("INBOX", 1, "Archive")).rejects.toThrow(/connection/i);
    expect(changes()).toEqual([]);
  });
});

describe("the folder a mail is moved to", () => {
  it.each([true, false])("is looked up before anything is sent, and named when it is missing (MOVE offered: %s)", async (move) => {
    const { client, folders, changes } = await mailServer({ move });
    await expect(client.moveMessage("INBOX", 1, "Invoices")).rejects.toMatchObject({
      status: 404,
      message: expect.stringMatching(/no mailbox Invoices, so message INBOX#1 was not moved/),
    });
    expect(changes()).toEqual([]);
    expect(folders["INBOX"]).toEqual([1, 2]);
  });

  it.each([
    ["Archive", "Archive"],
    ["ARCHIVE", "Archive"],
    // By its path before the folder of that name which is listed ahead of it.
    ["Projects", "Projects"],
    ["Trips", "Archive/Trips"],
  ])("asked for as %s is %s, and that is the one reported", async (wanted, path) => {
    const { client, folders } = await mailServer({ folders: { INBOX: [1], Archive: [], "Archive/Projects": [], "Archive/Trips": [], Projects: [] } });
    await expect(client.moveMessage("INBOX", 1, wanted)).resolves.toEqual({ destination: path });
    expect(folders[path]).toEqual([100]);
  });

  it("is not guessed when several bear the name", async () => {
    const { client, changes } = await mailServer({ folders: { INBOX: [1], "2025/Invoices": [], "2026/Invoices": [] } });
    await expect(client.moveMessage("INBOX", 1, "Invoices")).rejects.toThrow(/several mailboxes named Invoices.*2025\/Invoices, 2026\/Invoices/);
    expect(changes()).toEqual([]);
  });

  it("is not one that is there only as the parent of others, until it is made", async () => {
    const { client, folders, changes } = await mailServer({ folders: { INBOX: [1], "Projects/Invoices": [] }, parents: ["Projects"] });
    await expect(client.moveMessage("INBOX", 1, "Projects")).rejects.toMatchObject({ status: 404, message: expect.stringMatching(/no mailbox Projects, so message INBOX#1 was not moved/) });
    expect(changes()).toEqual([]);
    await client.createMailbox("Projects");
    await expect(client.moveMessage("INBOX", 1, "Projects")).resolves.toEqual({ destination: "Projects" });
    expect(folders["Projects"]).toEqual([100]);
  });

  it("is no such parent for a deleted mail either", async () => {
    // The library takes "Papierkorb" for the trash: of two it knows by their name, the first in the alphabet.
    const { client } = await mailServer({ folders: { INBOX: [1], "Papierkorb/2025": [], Trash: [] }, parents: ["Papierkorb"] });
    await expect(client.deleteMessage("INBOX", 1)).resolves.toEqual({ deleted: true, movedToTrash: true, destination: "Trash" });
  });

  // Such as the paths from before a move to another server, which it takes for the sake of old programs.
  it("may be one the server takes and does not list, by its whole path", async () => {
    const { client, folders, changes } = await mailServer({ folders: { INBOX: [1], "Cold/2019": [] }, unlisted: ["Cold/2019"] });
    await expect(client.moveMessage("INBOX", 1, "2019")).rejects.toMatchObject({ status: 404 });
    expect(changes()).toEqual([]);
    await expect(client.moveMessage("INBOX", 1, "Cold/2019")).resolves.toEqual({ destination: "Cold/2019" });
    expect(folders["Cold/2019"]).toEqual([100]);
  });

  it("is not said to be missing when the connection was lost as the server was asked for it", async () => {
    const { client, changes } = await mailServer({ at: { STATUS: "hangs up" } });
    await expect(client.moveMessage("INBOX", 1, "Cold/2019")).rejects.toThrow("The connection to the mail server was lost before message INBOX#1 of work was moved: it is still where it was. Try again.");
    expect(changes()).toEqual([]);
  });

  it.each([
    ["Projects", "Projects", "INBOX.Projects"],
    ["Projects.2026", "Projects.2026", "INBOX.Projects.2026"],
    ["Projects.2026", "projects.2026", "INBOX.Projects.2026"],
    // The separator at the end is not part of the name. Sent along, it made a folder that takes no mail.
    ["Projects.", "Projects.", "INBOX.Projects"],
  ])("made as %s and asked for as %s is %s, below the prefix of the server", async (made, asked, path) => {
    const { client, folders } = await mailServer({ folders: { INBOX: [1], "INBOX.Trash": [] }, prefix: "INBOX." });
    await client.createMailbox(made);
    await expect(client.moveMessage("INBOX", 1, asked)).resolves.toEqual({ destination: path });
    expect(folders[path]).toEqual([100]);
  });

  it.each([
    ["INBOX", "INBOX"],
    ["inbox", "INBOX"],
    ["INBOX.INBOX", "INBOX.INBOX"],
  ])("asked for as %s is %s, on a server that has INBOX.INBOX beside INBOX", async (asked, path) => {
    const { client, folders } = await mailServer({ folders: { INBOX: [], "INBOX.INBOX": [], "INBOX.Archive": [1] }, prefix: "INBOX." });
    await expect(client.moveMessage("INBOX.Archive", 1, asked)).resolves.toEqual({ destination: path });
    expect(folders[path]).toEqual([100]);
  });
});

/** An account on a server where a colleague and the whole firm have a folder "Invoices", which others read. */
const amongOthers = {
  folders: { INBOX: [1, 2], "Public/Invoices": [], "Users/ann/Invoices": [], "Users/ann/Trash": [] } as Record<string, number[]>,
  others: { other: "Users/", shared: "Public/" },
};

describe("the folders of other people and the public ones", () => {
  it("are not meant by their name alone: a private mail would lie open there", async () => {
    const { client, changes } = await mailServer(structuredClone(amongOthers));
    await expect(client.moveMessage("INBOX", 1, "Invoices")).rejects.toMatchObject({
      status: 404,
      message: "The account work has no mailbox Invoices of its own, so message INBOX#1 was not moved. Name one it has, or set createDestination to have it made."
        + " Others can read what is in Public/Invoices, Users/ann/Invoices: name it by its whole path only when the message is meant for them too.",
    });
    expect(changes()).toEqual([]);
  });

  it("do not stand in the way of the account's own of that name", async () => {
    const { client } = await mailServer({ ...structuredClone(amongOthers), folders: { ...structuredClone(amongOthers.folders), "Archive/Invoices": [] } });
    await expect(client.moveMessage("INBOX", 1, "Invoices")).resolves.toEqual({ destination: "Archive/Invoices" });
  });

  it.each(["Public/Invoices", "users/ann/invoices"])("take a mail when named by the whole path: %s", async (path) => {
    const { client, folders } = await mailServer(structuredClone(amongOthers));
    const { destination } = (await client.moveMessage("INBOX", 1, path))!;
    expect(destination.toLowerCase()).toBe(path.toLowerCase());
    expect(folders[destination]).toEqual([100]);
  });

  it("are the account's own below a prefix that lies within theirs", async () => {
    const { client } = await mailServer({ folders: { INBOX: [1], "Users/me/2026/Invoices": [], "Users/ann/Invoices": [] }, prefix: "Users/me/", others: { other: "Users/" } });
    await expect(client.moveMessage("INBOX", 1, "Invoices")).resolves.toEqual({ destination: "Users/me/2026/Invoices" });
  });

  it.each([
    // The library takes "Users/ann/Trash" for the trash: of two it knows by their name, the first in the alphabet.
    ["known by its name", { "Users/ann/Trash": [], Papierkorb: [] }, undefined, "Papierkorb"],
    ["marked by the server", { "Users/ann/Bin": [], Weg: [] }, { "Users/ann/Bin": "\\Trash", Weg: "\\Trash" }, "Weg"],
  ])("are no trash for the account, whose own is %s", async (_how, trashes, marks, own) => {
    const { client } = await mailServer({ folders: { INBOX: [1], ...trashes }, others: amongOthers.others, marks });
    await expect(client.deleteMessage("INBOX", 1)).resolves.toEqual({ deleted: true, movedToTrash: true, destination: own });
  });

  it("stop a deletion that would be for good only because the one trash in sight is theirs", async () => {
    const { client, changes } = await mailServer(structuredClone(amongOthers));
    await expect(client.deleteMessage("INBOX", 1)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/^Message INBOX#1 was not deleted: .* only Users\/ann\/Trash, which others can read/) });
    expect(changes()).toEqual([]);
    await expect(client.deleteMessage("INBOX", 1, true)).resolves.toEqual({ deleted: true, movedToTrash: false });
  });

  it("get no copy of a sent mail", async () => {
    const { client } = await mailServer({ folders: { INBOX: [], "Users/ann/Sent": [] }, others: amongOthers.others });
    await expect(client.appendToSent(Buffer.from("x"))).resolves.toBeNull();
  });
});

describe("the folder a search names", () => {
  it.each([
    ["in:Projects", "Projects"],
    ["in:Trips", "Archive/Trips"],
    ["in:sent", "Sent"],
    // To look into a folder of others shows nobody anything.
    ["in:Invoices", "Public/Invoices"],
  ])("as %s is %s", async (query, mailbox) => {
    const folders = { INBOX: [], "Archive/Projects": [], "Archive/Trips": [], Projects: [], "Public/Invoices": [], Sent: [], "Users/ann/Sent": [] };
    const { client } = await mailServer({ folders, others: amongOthers.others });
    const counts: Array<{ mailbox: string }> = [];
    await client.searchSummaries(`${query} is:unread`, [], 5, counts as never);
    expect(counts.map((count) => count.mailbox)).toEqual([mailbox]);
  });
});

describe("a mail in the trash", () => {
  // The two names of it were taken for two folders, so it was moved from the trash into the trash.
  it("is deleted for good, also when the trash is named without the prefix of the server", async () => {
    const { client, folders } = await mailServer({ folders: { INBOX: [], "INBOX.Trash": [1, 2] }, prefix: "INBOX." });
    await expect(client.deleteMessage("Trash", 1)).resolves.toEqual({ deleted: true, movedToTrash: false });
    expect(folders["INBOX.Trash"]).toEqual([2]);
  });
});

describe("a server without MOVE", () => {
  it("deletes the original once the copy is there", async () => {
    const { client, folders, changes } = await mailServer({ move: false });
    await expect(client.moveMessage("INBOX", 1, "Archive")).resolves.toEqual({ destination: "Archive" });
    await expect(client.deleteMessage("INBOX", 2)).resolves.toEqual({ deleted: true, movedToTrash: true, destination: "Trash" });
    expect(folders).toEqual({ INBOX: [], Archive: [100], Trash: [101] });
    expect(changes()[0]).toBe("UID COPY 1 Archive");
  });

  it("keeps the original when the copy is refused, on the way to the trash too", async () => {
    const { client, folders, changes } = await mailServer({ move: false, at: { "UID COPY": "NO [OVERQUOTA] mailbox full" } });
    await expect(client.moveMessage("INBOX", 1, "Archive")).rejects.toThrow(/refused to copy message INBOX#1 of work to Archive, so it was not moved: it is still in INBOX/);
    await expect(client.deleteMessage("INBOX", 2)).rejects.toThrow(/refused to copy message INBOX#2 of work to Trash, so it was not moved: it is still in INBOX/);
    expect(folders).toEqual({ INBOX: [1, 2], Archive: [], Trash: [] });
    expect(changes()).toEqual(["UID COPY 1 Archive", "UID COPY 2 Trash"]);
  });

  it.each(["does it and hangs up", "answers unreadably"] as const)("keeps the original when nobody knows what became of the copy: the server %s", async (failure) => {
    const { client, folders, changes } = await mailServer({ move: false, at: { "UID COPY": failure } });
    await expect(client.moveMessage("INBOX", 1, "Archive")).rejects.toThrow(/being copied to Archive: it is still in INBOX, and a copy may be in Archive\. Look there before trying again/);
    expect(folders).toEqual({ INBOX: [1, 2], Archive: [100], Trash: [] });
    expect(changes()).toEqual(["UID COPY 1 Archive"]);
  });

  const unknown = /Message INBOX#1 of work was copied to Archive\. The .* while it was being deleted from INBOX: it may be in both\. Do not move it again/;
  const refused = /Message INBOX#1 of work was copied to Archive, but the mail server refused to delete it from INBOX: it is now in both/;
  it.each([
    ["the connection ends before the delete", "UID COPY", "answers and hangs up", unknown, [1, 2]],
    ["the connection is lost in the delete", "UID EXPUNGE", "hangs up", unknown, [1, 2]],
    ["the connection is lost once it is deleted", "UID EXPUNGE", "does it and hangs up", unknown, [2]],
    ["the delete is answered unreadably", "UID EXPUNGE", "answers unreadably", unknown, [2]],
    ["the connection is lost before anybody can look whether it is gone", "UID EXPUNGE", "answers and hangs up", unknown, [2]],
    ["the server refuses the delete", "UID STORE", "NO [NOPERM] not allowed", refused, [1, 2]],
    ["the server only says that it has deleted it", "UID EXPUNGE", "only says so", refused, [1, 2]],
  ] as const)("says that a copied mail may be in both folders when %s", async (_what, command, failure, said, left) => {
    const { client, folders } = await mailServer({ move: false, at: { [command]: failure } });
    await expect(client.moveMessage("INBOX", 1, "Archive")).rejects.toThrow(said);
    expect(folders).toEqual({ INBOX: left, Archive: [100], Trash: [] });
  });
});

/**
 * Asks the service with these accounts. A move or a delete is about the mails 1 and 2 of each, one account after
 * the other, unless the body names others.
 */
async function post(path: string, body: Record<string, unknown>, accountServers: Record<string, ServerOptions>): Promise<{ status: number; body: unknown }> {
  const accounts = await Promise.all(
    Object.entries(accountServers).map(async ([id, options]) => ({ ...(await mailServer(options)).account, id })),
  );
  const items = accounts.flatMap(({ id }) => [1, 2].map((uid) => ({ accountId: id, mailbox: "INBOX", uid })));
  const response = await createApp({ accounts, store: { getCategory: async () => undefined } as never }).request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ items, ...body }),
  });
  return { status: response.status, body: await response.json() };
}

describe("a search over several accounts", () => {
  const servers: Record<string, ServerOptions> = { home: { folders: { INBOX: [] } }, work: { at: { "UID SEARCH": "NO [UNAVAILABLE] try later" } }, club: { folders: { INBOX: [] } } };
  const refused = "The mail server refused to search INBOX of work, so it is not known which messages match.";

  it("says which one could not be searched, and how to search the others without it", async () => {
    await expect(post("/api/messages/search", { query: "is:unread" }, servers)).resolves.toEqual({
      status: 500,
      body: { error: `${refused} The account work could not be searched, so nothing is listed for the others either. To search them without it, name them in accountIds: home, club.` },
    });
    await expect(post("/api/messages/search", { query: "is:unread", accountIds: ["home", "club"] }, servers)).resolves.toEqual({ status: 200, body: [] });
  });

  it("speaks of no others when only that one is asked", async () => {
    await expect(post("/api/messages/search", { query: "is:unread", accountIds: ["work"] }, servers)).resolves.toEqual({ status: 500, body: { error: refused } });
  });

  // The library says "Command failed" for whatever a server refuses.
  it("gives the server's own words for the failure", async () => {
    const noLogin = { home: servers["home"]!, work: { at: { LOGIN: "NO [AUTHENTICATIONFAILED] Wrong password" } } } as const;
    await expect(post("/api/messages/search", { query: "is:unread" }, noLogin)).resolves.toEqual({
      status: 500,
      body: { error: expect.stringMatching(/^Wrong password\. The account work could not be searched/) },
    });
    await expect(post("/api/messages/search", { query: "is:unread", accountIds: ["work"] }, noLogin)).resolves.toEqual({ status: 500, body: { error: "Wrong password" } });
  });

  // The server got a search without a criterion, and the account was named as the one that could not be searched.
  it("blames no account for a date that cannot be read", async () => {
    await expect(post("/api/messages/search", { query: "newer_than:24h" }, servers)).resolves.toEqual({
      status: 400,
      body: { error: "The search term newer_than:24h cannot be read. Write a day as after:2026/12/24, or a time back from today as newer_than:7d, with d, w, m or y for days, weeks, months or years." },
    });
  });
});

// The end of today, of this month or of this year lies ahead. The server refused to search up to it, and the mails of the
// other accounts were not listed either.
describe("a search for days that lie ahead", () => {
  const day = (offset: number): string => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  it.each([`after:${day(-1)} before:${day(1)}`, `after:${day(1)}`, "older_than:0d", "newer_than:0d"])("is one the server takes: %s", async (query) => {
    const { client } = await mailServer();
    await expect(client.searchSummaries(query)).resolves.toHaveLength(2);
  });
});

describe("the folders a search looks into", () => {
  const folders = { INBOX: [1], Sent: [2], Work: [3] };
  it.each([
    ["the one the query names", { query: "in:sent" }, ["Sent"]],
    ["the inbox when neither names one", { query: "" }, ["INBOX"]],
    ["the inbox when the list of folders is empty", { query: "", mailboxes: [] }, ["INBOX"]],
    ["both those the query names and those listed", { query: "in:sent", mailboxes: ["Work"] }, ["Work", "Sent"]],
    // What Ben had written was missing, and nothing said so.
    ["the inbox too when only one alternative names a folder", { query: "from:ben OR (in:sent to:ben)" }, ["INBOX", "Sent"]],
    ["the inbox too when only one line names a folder", { query: "in:sent to:ben\nfrom:ben" }, ["INBOX", "Sent"]],
  ])("are %s", async (_what, request, searched) => {
    const { body } = await post("/api/messages/search", { ...request, withCounts: true }, { work: { folders: structuredClone(folders) } });
    expect((body as { counts: Array<{ mailbox: string }> }).counts.map((count) => count.mailbox)).toEqual(searched);
  });

  it("are each asked only for what the query wants from them", async () => {
    const { client, searches } = await mailServer({ folders: structuredClone(folders) });
    await client.searchSummaries("from:ben OR in:sent");
    expect(searches).toEqual(["INBOX: FROM ben", "Sent: ALL"]);
  });

  it("are asked for that also when the caller lists one without the prefix of the server", async () => {
    const { client, searches } = await mailServer({ folders: { INBOX: [1], "INBOX.Sent": [2] }, prefix: "INBOX." });
    await client.searchSummaries("in:inbox from:ben OR in:sent to:ben", ["Sent"]);
    expect(new Set(searches)).toEqual(new Set(["INBOX: FROM ben", "INBOX.Sent: TO ben"]));
  });

  // "in:Trash" is the one the server marks as the trash, "in:Trash/" the one at that path, as is "Trash" in the list.
  // The path was read as a name once more, and its folder was asked nothing, or what was meant for the marked one.
  it("are not mixed up when the server marks another folder as the trash than the one of that name", async () => {
    const { client, searches } = await mailServer({ folders: { INBOX: [1], Bin: [2], Trash: [3] }, marks: { Bin: "\\Trash" } });
    await client.searchSummaries("in:Trash/ from:ben");
    await client.searchSummaries("from:ben OR in:trash from:anna", ["Trash"]);
    expect(searches).toEqual(["Trash: FROM ben", "Trash: FROM ben", "Bin: OR FROM ben FROM anna"]);
  });
});

// Each mail logged in and out for itself: 20 to 40 of them took longer than the gateway waits for the answer.
describe("a batch", () => {
  it.each([
    ["move", "/api/messages/move", { destinationMailbox: "Projects", createDestination: true }, "Projects"],
    ["delete", "/api/messages/delete", {}, "Trash"],
  ])("does a %s of many mails on one connection for each account", async (_what, path, more, destination) => {
    const uids = Array.from({ length: 30 }, (_, i) => i + 1);
    const { account, commands, folders, connections } = await mailServer({ folders: { INBOX: [...uids], Trash: [] } });
    const response = await createApp({ accounts: [account], store: {} as never }).request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ items: uids.map((uid) => ({ accountId: "work", mailbox: "INBOX", uid })), ...more }),
    });
    expect(await response.json()).toMatchObject({ count: 30, missing: [] });
    expect(folders[destination]).toHaveLength(30);
    expect(commands.filter((line) => /^(?:LOGIN|AUTHENTICATE)/.test(line))).toHaveLength(1);
    expect(commands.filter((line) => line.startsWith("SELECT"))).toHaveLength(1);
    // It asks each time what has changed since: another connection may have moved the mail.
    expect(commands.filter((line) => line === "NOOP").length).toBeGreaterThanOrEqual(29);
    await vi.waitFor(() => expect(connections()).toBe(0));
  });

  it("goes on with a new connection when the server hangs up between two mails", async () => {
    const { account, commands, folders, connections } = await mailServer({ folders: { INBOX: [1, 2, 3], Trash: [] }, at: { "UID MOVE 2 ": "answers and hangs up" } });
    const response = await createApp({ accounts: [account], store: {} as never }).request("/api/messages/delete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ items: [1, 2, 3].map((uid) => ({ accountId: "work", mailbox: "INBOX", uid })) }),
    });
    expect(await response.json()).toMatchObject({ count: 3, missing: [] });
    expect(folders["INBOX"]).toEqual([]);
    expect(commands.filter((line) => /^(?:LOGIN|AUTHENTICATE)/.test(line))).toHaveLength(2);
    await vi.waitFor(() => expect(connections()).toBe(0));
  });
});

describe("a batch with a message that is gone", () => {
  const inbox = (...uids: number[]) => uids.map((uid) => ({ accountId: "work", mailbox: "INBOX", uid }));

  it("goes on with the others and names the missing one", async () => {
    const items = inbox(1, 9, 2);
    await expect(post("/api/messages/move", { destinationMailbox: "archive", items }, { work: {} })).resolves.toEqual({
      status: 200,
      body: { ok: true, count: 2, destinationMailbox: "archive", results: inbox(1, 2).map((item) => ({ ...item, destinationMailbox: "Archive" })), missing: inbox(9) },
    });
    await expect(post("/api/messages/delete", { items }, { work: {} })).resolves.toEqual({
      status: 200,
      body: { ok: true, count: 2, permanent: false, results: inbox(1, 2).map((item) => ({ ...item, movedToTrash: true, destinationMailbox: "Trash" })), missing: inbox(9) },
    });
  });

  it("does not take a message named twice for one that is gone, also when its account is named by its address", async () => {
    const items = [...inbox(1, 1, 2), { accountId: "me@example.com", mailbox: "INBOX", uid: 2 }];
    await expect(post("/api/messages/move", { destinationMailbox: "Archive", items }, { work: {} })).resolves.toMatchObject({ status: 200, body: { count: 2, missing: [] } });
  });

  it("answers 404 when not one of them is there", async () => {
    await expect(post("/api/messages/move", { destinationMailbox: "Archive", items: inbox(9) }, { work: {} })).resolves.toEqual({
      status: 404,
      body: { error: "INBOX#9 of work is not there: moved or deleted before, or in another mailbox. Nothing was moved." },
    });
    await expect(post("/api/messages/delete", { items: inbox(8, 9) }, { work: {} })).resolves.toEqual({
      status: 404,
      body: { error: "INBOX#8 of work, INBOX#9 of work are not there: moved or deleted before, or in another mailbox. Nothing was deleted." },
    });
  });

  it.each([
    [[9, 1, 2], " The remaining messages were not touched."],
    [[9, 1], ""],
  ])("names it too when a later one stops the batch: %s", async (uids, rest) => {
    const { body } = await post("/api/messages/delete", { permanent: true, items: inbox(...uids) }, { work: { at: { "UID EXPUNGE 1": "NO [NOPERM] not allowed" } } });
    expect(body).toEqual({
      error: `The mail server refused to delete message INBOX#1 of work: it is still there, perhaps marked as deleted. INBOX#9 of work is not there: moved or deleted before, or in another mailbox.${rest}`,
    });
  });
});

// A caller that gives up on a batch gives it again while the service is still at it.
describe("two requests for the same mails at once", () => {
  it.each([
    ["move", "/api/messages/move", { destinationMailbox: "Archive" }, "Archive"],
    ["delete", "/api/messages/delete", {}, "Trash"],
  ])("%s each mail once, also on a server without MOVE", async (_what, path, more, destination) => {
    const { account, folders } = await mailServer({ folders: { INBOX: [1, 2, 3], Archive: [], Trash: [] }, move: false });
    const app = createApp({ accounts: [account], store: {} as never });
    const body = JSON.stringify({ items: [1, 2, 3].map((uid) => ({ accountId: "work", mailbox: "INBOX", uid })), ...more });
    const request = async (): Promise<number> => {
      const response = await app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body });
      return ((await response.json()) as { count?: number }).count ?? 0;
    };
    const counts = await Promise.all([request(), request()]);
    expect(folders["INBOX"]).toEqual([]);
    expect(folders[destination]).toHaveLength(3);
    expect(counts[0]! + counts[1]!).toBe(3);
  });
});

describe("a move into a folder that is to be made", () => {
  const move = (destinationMailbox: string, server: ServerOptions) => post("/api/messages/move", { destinationMailbox, createDestination: true }, { work: server });

  it.each([
    ["one deeper down", { INBOX: [1, 2], "Archive/Projects": [] }],
    ["two deeper down", { INBOX: [1, 2], "Archive/Projects": [], "Work/Projects": [] }],
    ["that of a colleague", { INBOX: [1, 2], "Users/ann/Projects": [] }],
  ])("makes it beside %s of the same name", async (_what, folders: Record<string, number[]>) => {
    const { body } = await move("Projects", { folders, others: amongOthers.others });
    expect(body).toMatchObject({ results: [{ destinationMailbox: "Projects" }, { destinationMailbox: "Projects" }] });
    expect(folders["Projects"]).toEqual([100, 101]);
  });

  it("takes the one the server marks as the trash or the like, wherever it lies", async () => {
    const folders: Record<string, number[]> = { INBOX: [1, 2], "Mail/Trash": [], "Old/Trash": [] };
    const { body } = await move("Trash", { folders, marks: { "Mail/Trash": "\\Trash" } });
    expect(body).toMatchObject({ results: [{ destinationMailbox: "Mail/Trash" }, { destinationMailbox: "Mail/Trash" }] });
    expect(Object.keys(folders)).toEqual(["INBOX", "Mail/Trash", "Old/Trash"]);
  });
});

describe("a batch that stops at one message", () => {
  it("says what was done before it, and that the rest was not touched", async () => {
    const lost = "The connection to the mail server was lost while message INBOX#2 of work was being moved to Archive: it may or may not have been moved. Look in both mailboxes before trying again.";
    await expect(post("/api/messages/move", { destinationMailbox: "Archive" }, { work: { at: { "UID MOVE 2": "hangs up" } }, home: {} })).resolves.toEqual({
      status: 500,
      body: { error: `${lost} Before that, 1 of the 4 messages had been moved: INBOX#1 of work. The remaining messages were not touched.` },
    });
    const refused = "The mail server refused to delete message INBOX#2 of work: it is still there, perhaps marked as deleted.";
    await expect(post("/api/messages/delete", { permanent: true }, { work: { at: { "UID EXPUNGE 2": "NO [NOPERM] not allowed" } } })).resolves.toEqual({
      status: 500,
      body: { error: `${refused} Before that, 1 of the 2 messages had been deleted: INBOX#1 of work.` },
    });
  });

  it("says so too when the folder cannot be made in the next account", async () => {
    const servers = { work: {}, home: { at: { CREATE: "NO [NOPERM] not allowed" } } } as const;
    const { status, body } = await post("/api/messages/move", { destinationMailbox: "Invoices", createDestination: true }, servers);
    expect(status).toBe(500);
    expect(body).toEqual({ error: expect.stringMatching(/Before that, 2 of the 4 messages had been moved: INBOX#1 of work, INBOX#2 of work\. The remaining messages were not touched\.$/) });
  });

  it("says that no message was moved when the folder for them cannot be made", async () => {
    await expect(post("/api/messages/move", { destinationMailbox: "Invoices", createDestination: true }, { work: { at: { CREATE: "NO [NOPERM] not allowed" } } })).resolves.toEqual({
      status: 500,
      body: { error: "Creating the mailbox Invoices in the account work failed: not allowed. No message was moved." },
    });
  });

  it("answers 404 for a folder the account does not have", async () => {
    const missing = "The account work has no mailbox Invoices, so message INBOX#1 was not moved. Name one it has, or set createDestination to have it made.";
    await expect(post("/api/messages/move", { destinationMailbox: "Invoices" }, { work: {} })).resolves.toEqual({
      status: 404,
      body: { error: `${missing} The remaining messages were not touched.` },
    });
  });
});
