/**
 * The loop brake's replay over audit rows (agent/loop-replay.ts, `pnpm loops:replay`): synthetic
 * rows in the shape sub-agent.ts writes them. The rules are the shipped ones; what these pin is the
 * reconstruction around them — iterations, the reset at a write, whose stop a stop is, and that no
 * word from a row reaches the report.
 */
import { describe, expect, it } from "vitest";
import type { AuditRow } from "../agent/latency-attribution.js";
import { renderLoopReplayMarkdown, replayLoopBrake } from "../agent/loop-replay.js";
import { parseLoopsReplayArgs } from "../scripts/loops-replay.js";

const T0 = Date.parse("2026-09-26T01:00:00.000Z");
let rowId = 0;
function row(type: string, sessionId: string, atS: number, data: Record<string, unknown>): AuditRow {
  rowId += 1;
  return { id: `r${rowId}`, timestamp: new Date(T0 + atS * 1000).toISOString(), type, sessionId, data };
}

/** One iteration: the model call that asked for the tools, then their done rows. */
function iteration(session: string, atS: number, calls: Array<{ tool: string; args: Record<string, unknown>; preview: string; cached?: boolean; skipped?: string; outputPath?: string; outputChars?: number }>): AuditRow[] {
  return [
    row("provider_model_call", session, atS, { callSite: "sub_agent", toolCount: 12, durationMs: 2_000 }),
    ...calls.map((c, i) => row("sub_agent_tool_call", session, atS + 0.1 * (i + 1), {
      agentName: "content_writer",
      tool: c.tool,
      phase: "done",
      toolCallId: `c${rowId}`,
      args: c.args,
      success: c.skipped ? false : true,
      resultPreview: c.preview,
      ...(c.cached ? { cachedResult: true } : {}),
      ...(c.skipped ? { skippedReason: c.skipped } : {}),
      ...(c.outputPath ? { metadata: { outputPath: c.outputPath } } : {}),
      ...(c.outputChars !== undefined ? { outputChars: c.outputChars } : {}),
    })),
  ];
}

function run(session: string, body: AuditRow[], endS: number, outcome: string): AuditRow[] {
  return [
    row("sub_agent_started", session, 0, { agentName: "content_writer" }),
    ...body,
    row("sub_agent_completed", session, endS, { agentName: "content_writer", outcome }),
  ];
}

const SECRET = "Leuchtturm Roter Sand";
const grep = { tool: "grep_files", args: { pattern: SECRET, path: "deck.html" }, preview: `No matches for /${SECRET}/.` };

describe("loops:replay — the refusal rule over audit rows", () => {
  it("stops a straight loop at its 5th identical call, and not a run that ended in success", () => {
    const loop = "sub:turn-a:content_writer:1";
    const rows = run(loop, Array.from({ length: 10 }, (_, i) => iteration(loop, 10 + i * 5, [{ ...grep, cached: i > 0 }])).flat(), 100, "partial");
    const report = replayLoopBrake(rows);
    const replayed = report.runs[0]!;
    expect(replayed.refusal.firstAt).toMatchObject({ call: 4, tool: "grep_files" });
    expect(replayed.refusal.stopAt).toMatchObject({ call: 5 });
    // Stopped at 30.1 s instead of running to 100 s.
    expect(replayed.savedS).toBeCloseTo(100 - 30.1, 1);
    expect(report.summary).toMatchObject({ runsWithStop: 1, stopsOnSuccess: 0 });
  });

  it("restarts the count at every successful write", () => {
    const s = "sub:turn-b:content_writer:2";
    const write = { tool: "edit_file", args: { path: "deck.html" }, preview: "Edited deck.html.", outputPath: "deck.html" };
    const body = [
      ...iteration(s, 10, [grep]), ...iteration(s, 15, [grep]), ...iteration(s, 20, [grep]),
      ...iteration(s, 25, [write]),
      ...iteration(s, 30, [grep]), ...iteration(s, 35, [grep]), ...iteration(s, 40, [grep]),
    ];
    const replayed = replayLoopBrake(run(s, body, 50, "success")).runs[0]!;
    expect(replayed.refusal.firstAt).toBeNull();
    expect(replayed.refusal.stopAt).toBeNull();
  });

  it("counts the same arguments with a DIFFERENT result as a different call — a cache would have answered the first one", () => {
    const s = "sub:turn-c:content_writer:3";
    const body = Array.from({ length: 6 }, (_, i) => iteration(s, 10 + i * 5, [{ ...grep, preview: `result ${i}` }])).flat();
    expect(replayLoopBrake(run(s, body, 60, "success")).runs[0]!.refusal.firstAt).toBeNull();
  });

  it("leaves a stop the run made itself (two iterations blocked in the log) to the run", () => {
    const s = "sub:turn-d:content_writer:4";
    const capped = { tool: "read_file", args: { path: "x" }, preview: "cap", skipped: "per_tool_failure_cap" };
    const body = [
      ...iteration(s, 10, [capped]),
      ...iteration(s, 15, [capped]),
      row("sub_agent_tool_loop_detected", s, 15.5, { reason: "all_tool_calls_blocked" }),
    ];
    const replayed = replayLoopBrake(run(s, body, 40, "partial")).runs[0]!;
    expect(replayed.refusal.stopAt).toBeNull();
    expect(replayed.realStopS).toBe(15.5);
    expect(replayed.savedS).toBe(0);
  });

  it("answers a non-idempotent tool from the cache only when its last call had the same arguments", () => {
    // verify_page is not idempotent: the shipped loop replays it only when that tool's previous
    // executed call had the same arguments. A,B,A,B executes every call there and is never refused;
    // A,A,A,A,A is replayed, refused and stopped like any loop.
    const s = "sub:turn-h:web_coder:8";
    const page = (path: string) => ({ tool: "verify_page", args: { path }, preview: `FAIL: ${path} line 3` });
    const alternating = Array.from({ length: 10 }, (_, i) => iteration(s, 10 + i * 5, [page(i % 2 === 0 ? "a.html" : "b.html")])).flat();
    expect(replayLoopBrake(run(s, alternating, 70, "partial")).runs[0]!.refusal).toMatchObject({ firstAt: null, stopAt: null, refusals: 0 });
    const t = "sub:turn-i:web_coder:9";
    const straight = Array.from({ length: 6 }, (_, i) => iteration(t, 10 + i * 5, [{ ...page("a.html"), cached: i > 0 }])).flat();
    expect(replayLoopBrake(run(t, straight, 50, "partial")).runs[0]!.refusal).toMatchObject({ firstAt: { call: 4 }, stopAt: { call: 5 } });
  });

  it("counts a mailbox read as the loop does: refused at the 4th with the same answer, not when it changes or after a move", () => {
    const refusalOf = (id: string, rows: (i: number) => Parameters<typeof iteration>[2]) => {
      const s = `sub:turn-m:mail_agent:${id}`;
      const body = Array.from({ length: 6 }, (_, i) => iteration(s, 10 + i * 5, rows(i))).flat();
      return replayLoopBrake(run(s, body, 60, "partial")).runs[0]!.refusal;
    };
    const search = { tool: "mail_search", args: { mailboxes: "INBOX" }, preview: "No messages matched the query." };
    expect(refusalOf("same", () => [search])).toMatchObject({ firstAt: { call: 4, tool: "mail_search" }, stopAt: { call: 5 } });
    expect(refusalOf("changing", (i) => [{ ...search, preview: `${i} matched` }])).toMatchObject({ firstAt: null, refusals: 0 });
    // Every move is reported in the same words, so only the tool says that the mailbox may have changed.
    const move = (i: number) => ({ tool: "mail_move", args: { uid: i }, preview: "Moved 1 message(s) to Archive." });
    expect(refusalOf("moves", (i) => [search, move(i)])).toMatchObject({ firstAt: null, refusals: 0 });
  });

  it("counts a command on a linked computer the same, and only the screen makes its next look a new one", () => {
    const refusalOf = (id: string, rows: (i: number) => Parameters<typeof iteration>[2]) => {
      const s = `sub:turn-n:computer_use_agent:${id}`;
      const body = Array.from({ length: 6 }, (_, i) => iteration(s, 10 + i * 5, rows(i))).flat();
      return replayLoopBrake(run(s, body, 60, "partial")).runs[0]!.refusal;
    };
    const command = (line: string) => ({ tool: "computer_run_command", args: { computer: "werkstatt", command: line }, preview: `answer to ${line}` });
    expect(refusalOf("same", () => [command("who")])).toMatchObject({ firstAt: { call: 4, tool: "computer_run_command" }, stopAt: { call: 5 } });
    // Two in one response, six times over: the 8th call is the 4th "uptime -p". The first of them was still
    // new after the first "who", whose count therefore begins with its second.
    expect(refusalOf("turns", () => [command("who"), command("uptime -p")])).toMatchObject({ firstAt: { call: 8 } });
    const click = { tool: "computer_click", args: { x: 40, y: 12 }, preview: "Clicked." };
    expect(refusalOf("clicks", () => [command("cat notiz.txt"), click])).toMatchObject({ firstAt: null, refusals: 0 });
  });

  it("answers no failed call to the mail service from memory, as the loop does not", () => {
    // Beside each failing call a new one, so that no iteration is blocked and the count alone decides.
    const firstRefusal = (tool: string) => {
      const s = `sub:turn-n:mail_agent:${tool}`;
      const failing = { tool, args: { uid: 1 }, preview: "Error: The connection to the mail server was lost. Try again." };
      const body = Array.from({ length: 6 }, (_, i) => iteration(s, 10 + i * 5, [failing, { tool: "grep_files", args: { pattern: `p${i}` }, preview: `found ${i}` }])).flat()
        .map((r) => (r.data["tool"] === tool ? { ...r, data: { ...r.data, success: false } } : r));
      return replayLoopBrake(run(s, body, 60, "partial")).runs[0]!.refusal.firstAt?.call;
    };
    expect(firstRefusal("mail_move")).toBeUndefined();
    expect(firstRefusal("mail_send_draft")).toBe(7);
  });

  it("counts from one again for a call that worked, failed later and then worked once more, as the loop runs it", () => {
    // Another mail in between, or the consecutive cache answers the third call. The first success after the failed
    // one ran, two repeats of it are answered from memory, and the next is refused.
    const s = "sub:turn-o:mail_agent:20";
    const lost = "Error: The connection to the mail server was lost. Try again.";
    const move = (uid: number, preview = "Moved 1 message(s) to Archive.") => ({ tool: "mail_move", args: { uid }, preview });
    const body = [move(1), move(2), move(1, lost), move(1), move(1), move(1), move(1)].flatMap((sent, i) => iteration(s, 10 + i * 5, [sent]))
      .map((r) => (r.data["resultPreview"] === lost ? { ...r, data: { ...r.data, success: false } } : r));
    expect(replayLoopBrake(run(s, body, 60, "partial")).runs[0]!.refusal.firstAt).toMatchObject({ call: 7, tool: "mail_move" });
  });

  it("an idempotent tool alternating between two calls is the A→B→A cache's loop, and is refused", () => {
    const s = "sub:turn-j:content_writer:10";
    const grepB = { ...grep, args: { pattern: "other", path: "deck.html" }, preview: "No matches for /other/." };
    const body = Array.from({ length: 10 }, (_, i) => iteration(s, 10 + i * 5, [{ ...(i % 2 === 0 ? grep : grepB), cached: i > 1 }])).flat();
    // A,B,A,B,A,B then the 4th A (call 7) is refused, the 4th B (call 8) too: two blocked iterations.
    expect(replayLoopBrake(run(s, body, 70, "partial")).runs[0]!.refusal).toMatchObject({ firstAt: { call: 7 }, stopAt: { call: 8 } });
  });

  it("an iteration of cached failures is blocked, as in the loop: with a refusal before it, that is the brake's stop", () => {
    const s = "sub:turn-k:content_writer:11";
    const failing = { tool: "read_file", args: { path: "missing.md" }, preview: "Error: not found" };
    const body = [
      ...iteration(s, 10, [{ ...failing }]),
      ...iteration(s, 15, [grep]), ...iteration(s, 20, [{ ...grep, cached: true }]), ...iteration(s, 25, [{ ...grep, cached: true }]),
      ...iteration(s, 30, [{ ...grep, cached: true }]), // refused
      ...iteration(s, 35, [{ ...failing, cached: true }]), // a cached failure: blocked
    ].map((r) => (r.data["resultPreview"] === "Error: not found" ? { ...r, data: { ...r.data, success: false } } : r));
    const replayed = replayLoopBrake(run(s, body, 60, "partial")).runs[0]!;
    expect(replayed.refusal.firstAt).toMatchObject({ call: 5 });
    expect(replayed.refusal.stopAt).toMatchObject({ call: 6 });
  });

  it("a page loaded again by its address is refused as in the loop: the cycle of sub-agent-loop-brake.test.ts P1", () => {
    // index, page 2, page 3, round and round: the 4th load of page 3 in a row of nothing new (call 12)
    // and of the index (call 13) are refused, as the shipped loop refuses them.
    const s = "sub:turn-p:browser_agent:12";
    const cycle = ["index.html", "page-2.html", "page-3.html"];
    const load = (page: string) => {
      const url = `https://shop.example.test/sorten/${page}`;
      return { tool: "browser_navigate", args: { url }, preview: `### Ran Playwright code await page.goto('${url}'); ### Page - Page URL: ${url}`, outputChars: 2_400 };
    };
    const body = Array.from({ length: 16 }, (_, i) => iteration(s, 10 + i * 5, [load(cycle[i % 3]!)])).flat();
    expect(replayLoopBrake(run(s, body, 100, "partial")).runs[0]!.refusal).toMatchObject({ firstAt: { call: 12 }, stopAt: { call: 13 } });

    // A list page between new detail pages is never refused.
    const t = "sub:turn-q:browser_agent:13";
    const browse = Array.from({ length: 14 }, (_, i) => iteration(t, 10 + i * 5, [load(i % 2 === 0 ? "index.html" : `detail-${i}.html`)])).flat();
    expect(replayLoopBrake(run(t, browse, 90, "success")).runs[0]!.refusal).toMatchObject({ firstAt: null, refusals: 0 });

    // A new page between the loads lets the 4th load run.
    const v = "sub:turn-v:browser_agent:16";
    const detour = ["index.html", "index.html", "index.html", "page-2.html", "index.html"].map((page, i) => iteration(v, 10 + i * 5, [load(page)])).flat();
    expect(replayLoopBrake(run(v, detour, 40, "success")).runs[0]!.refusal).toMatchObject({ firstAt: null, refusals: 0 });

    // A call without an address (a snapshot re-polled while the page loads) is never refused.
    const u = "sub:turn-r:browser_agent:14";
    const polls = Array.from({ length: 8 }, (_, i) => iteration(u, 10 + i * 5, [{ tool: "browser_snapshot", args: {}, preview: "page: loading…" }])).flat();
    expect(replayLoopBrake(run(u, polls, 60, "success")).runs[0]!.refusal).toMatchObject({ firstAt: null, refusals: 0 });
  });

  it("a page loaded again after a digest that could have cut it is a re-read, and the count starts over", () => {
    const s = "sub:turn-s:browser_agent:15";
    const url = "https://shop.example.test/sorten/index.html";
    const load = (outputChars: number) => ({ tool: "browser_navigate", args: { url }, preview: `### Page - Page URL: ${url}`, outputChars });
    const body = (outputChars: number) => [
      ...iteration(s, 10, [load(outputChars)]), ...iteration(s, 15, [load(outputChars)]), ...iteration(s, 20, [load(outputChars)]),
      row("sub_agent_history_digested", s, 22, { digested: 3 }),
      ...iteration(s, 25, [load(outputChars)]), ...iteration(s, 30, [load(outputChars)]), ...iteration(s, 35, [load(outputChars)]),
    ];
    // Over the page bound: taken away, so loads 4-6 run (load 7 would be refused).
    expect(replayLoopBrake(run(s, body(20_000), 40, "partial")).runs[0]!.refusal.firstAt).toBeNull();
    // Under it the page text stays whole through the digest: the 4th load is refused.
    expect(replayLoopBrake(run(s, body(6_000), 40, "partial")).runs[0]!.refusal.firstAt).toMatchObject({ call: 4 });
  });

  it("replays in full once a trim took the earlier answer away", () => {
    const s = "sub:turn-e:content_writer:5";
    const body = [
      ...iteration(s, 10, [grep]), ...iteration(s, 15, [grep]), ...iteration(s, 20, [grep]),
      row("sub_agent_history_trimmed", s, 22, { droppedMessages: 6 }),
      ...iteration(s, 25, [grep]),
    ];
    expect(replayLoopBrake(run(s, body, 30, "partial")).runs[0]!.refusal.firstAt).toBeNull();
  });
});

describe("loops:replay — the busy stall over audit rows", () => {
  it("adds a looping wind-down for a run that wrote a file and then kept asking with nothing new coming back", () => {
    const s = "sub:turn-f:content_writer:6";
    const write = { tool: "edit_file", args: { path: "deck.html" }, preview: "Edited deck.html.", outputPath: "deck.html" };
    // Fresh arguments every call (no cache, no refusal), the same empty answer every time.
    let n = 0;
    const burst = (atS: number) => iteration(s, atS, Array.from({ length: 6 }, () => ({ tool: "grep_files", args: { pattern: `p${++n}` }, preview: "No matches." })));
    const body = [...iteration(s, 10, [write]), ...[60, 200, 260, 400, 460, 600].flatMap(burst)];
    const replayed = replayLoopBrake(run(s, body, 700, "partial")).runs[0]!;
    // As it was: every call succeeded, so every window made "progress".
    expect(replayed.supervisor.before).toBeNull();
    expect(replayed.supervisor.after).toMatchObject({ action: "wind_down", verdict: "looping" });
    expect(replayed.supervisor.brakeWindDownS).toBe(540);
    expect(replayed.refusal.stopAt).toBeNull();
  });
});

describe("loops:replay — the report", () => {
  it("carries ids, names, counts and seconds, and no word from a row", () => {
    const s = "sub:turn-g:content_writer:7";
    const rows = run(s, Array.from({ length: 6 }, (_, i) => iteration(s, 10 + i * 5, [grep])).flat(), 60, "partial");
    const report = replayLoopBrake(rows);
    const markdown = renderLoopReplayMarkdown(report, { files: ["audit.jsonl"], rows: rows.length });
    expect(JSON.stringify(report)).not.toContain("Leuchtturm");
    expect(markdown).not.toContain("Leuchtturm");
    expect(markdown).toContain("| 7 | content_writer | partial |");
  });

  it("takes several audit logs and a session prefix", () => {
    const args = parseLoopsReplayArgs(["--audit", "a.jsonl", "--audit", "/abs/b.jsonl", "--session", "c297c5ea", "--json"], "/repo");
    expect(args.audits).toHaveLength(2);
    expect(args.session).toBe("c297c5ea");
    expect(args.json).toBe(true);
    expect(() => parseLoopsReplayArgs(["--bogus"], "/repo")).toThrow(/unknown argument/);
  });
});

describe("loops:replay — what a digest takes away", () => {
  // A digest rewrites a stale file read over 2,000 chars, so a call after it is the re-read the
  // digest asks for; a fetched page keeps its text up to 8,000 chars (agent/sub-agent-history.ts
  // STALE_PAGE_TEXT_CHARS), so a 5,000-char page is still in front of the model after one.
  const firstRefusal = (call: { tool: string; args: Record<string, unknown> }): number | undefined => {
    const s = `sub:turn-d:researcher:${call.tool}`;
    const body = [
      ...iteration(s, 10, [{ ...call, preview: "the answer", outputChars: 5_000 }]),
      row("sub_agent_history_digested", s, 12, { agentName: "researcher", digested: 1 }),
      ...Array.from({ length: 6 }, (_, i) => iteration(s, 15 + i * 5, [{ ...call, preview: "the answer", outputChars: 5_000, cached: true }])).flat(),
    ];
    return replayLoopBrake(run(s, body, 60, "partial")).runs[0]!.refusal.firstAt?.call;
  };

  it("counts a page's repeat through a digest, and starts a file read's count over at it", () => {
    const page = firstRefusal({ tool: "web_fetch", args: { url: "https://tee.example/sorten.html" } });
    const file = firstRefusal({ tool: "read_file", args: { path: "notes.md" } });
    expect(page).toBe(4);
    expect(file).toBeGreaterThan(page!);
  });
});
