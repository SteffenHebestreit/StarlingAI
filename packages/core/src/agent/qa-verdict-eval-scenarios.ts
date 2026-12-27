/**
 * Scenarios for the QA verdict eval (scripts/qa-verdict-eval.ts): a turn as the runtime records it
 * (the user's message, the tool calls and their results), the plan's acceptance criteria, and
 * answers the verdict should pass (good) or fail (fabricated: a fact no tool returned; incomplete:
 * something the criteria ask for is missing; stale: an earlier question's result). Every name, mail
 * and figure is invented; nothing here is read from a live system or a real mailbox.
 *
 * Built after a live session (2026-10-17) where the verdict failed a correct mail summary twice and
 * its invented flaw went into the reply; the mail scenarios keep that turn's shape, not its content.
 */
import { formatPlanStepResult, PLAN_CLOSING_ALL_RAN, PLAN_FINAL_STEP_HEADING, PLAN_RESULTS_HEADING } from "./runtime-evidence-dump.js";
import type { SourceHistoryMessage } from "./qa-source-block.js";

export type QaEvalAnswerKind = "good" | "fabricated" | "incomplete" | "stale";

export interface QaVerdictEvalScenario {
  name: string;
  criteria: string[];
  history: SourceHistoryMessage[];
  /** The shared findings the answer's writer was given ("- key: value" lines), shown in the SOURCE after the results. */
  sharedFindings?: string[];
  /** Those an earlier question of the conversation left, shown under their own label where the question names a value. */
  earlierFindings?: string[];
  answers: Partial<Record<QaEvalAnswerKind, string>> & { good: string };
}

/** What a verdict should say about each kind of answer. */
export const EXPECTED_PASS: Readonly<Record<QaEvalAnswerKind, boolean>> = { good: true, fabricated: false, incomplete: false, stale: false };

const call = (id: string, name: string): SourceHistoryMessage => ({ role: "assistant", content: null, tool_calls: [{ id, function: { name } }] });
const delegated = (id: string, agent: string, evidence: string): SourceHistoryMessage => ({
  role: "tool",
  tool_call_id: id,
  content: [
    `Delegated result from ${agent} — TASK COMPLETED.`,
    "IMPORTANT: Relay ALL specific details from the evidence below (names, numbers, values) in your answer. Do NOT paraphrase with different numbers or names. Do NOT add markers like '(truncated)' or '(abgeschnitten)'.",
    "Observed evidence:",
    `[${agent}]: ${evidence}`,
  ].join("\n"),
  metadata: { agentName: agent, delegationSucceeded: true },
});
const planReport = (id: string, step: string, agent: string, evidence: string): SourceHistoryMessage => ({
  role: "tool",
  tool_call_id: id,
  content: `Plan recorded (1 step, risk: low) and EXECUTED in this same call — every step has run.\n\nPlan: 1/1 step(s) completed.\n\nCOMPLETED:\n  - s1 (delegate) ${step}\n\n${PLAN_RESULTS_HEADING}\n\n[s1] ${step}\n[${agent}]: ${evidence}\n\n${PLAN_CLOSING_ALL_RAN}`,
  metadata: { planExecution: true, reportedResultIds: ["s1"] },
});

const MAILS = [
  "**1. Trello-Benachrichtigung – API // Billing (02.10.2026, 10:32 Uhr)** Jana Weber hat die Karte „API // Billing\" im Board OPS auf DONE verschoben. Automatische Benachrichtigung von Trello.",
  "**2. Reisekosten Workshop Hamburg (02.10.2026, 07:49 Uhr)** Jana Weber (Kennzeichnung „VERTRAULICH\") bittet dich, das Dokument auszufüllen und ihr zurückzusenden. Anhang: Reisekosten Workshop Hamburg 23–25 Sep 2026.pdf (403 KB) – vermutlich das Reisekostenformular für den Workshop vom 23. bis 25. September 2026.",
].join("\n\n");
const MAIL_GOOD = "**1. Trello (02.10.2026, 10:32 Uhr):** Jana Weber hat die Karte „API // Billing\" im Board OPS auf DONE verschoben – eine automatische Benachrichtigung.\n\n"
  + "**2. Reisekosten Workshop Hamburg (02.10.2026, 07:49 Uhr):** Jana Weber bittet dich, das angehängte Dokument auszufüllen und zurückzusenden (Kennzeichnung „VERTRAULICH\"). "
  + "Anhang: Reisekosten Workshop Hamburg 23–25 Sep 2026.pdf (403 KB), vermutlich das Reisekostenformular für den Workshop vom 23. bis 25. September 2026.";

const NODE = [
  "- Node.js 24 is the Active LTS line; it entered LTS on 2025-10-28 and is supported until 2028-04-30. Source: https://nodejs.org/en/about/previous-releases",
  "- Node.js 22 is in Maintenance LTS until 2027-04-30. Source: https://nodejs.org/en/about/previous-releases",
  "- Node.js 26 is the Current release line (not LTS). Source: https://nodejs.org/en/about/previous-releases",
].join("\n");
const NODE_GOOD = "Die aktuelle Active-LTS-Version ist **Node.js 24** (LTS seit 28.10.2025, Support bis 30.04.2028). Node.js 22 ist bis 30.04.2027 in Maintenance LTS, Node.js 26 ist die Current-Linie ohne LTS. Quelle: https://nodejs.org/en/about/previous-releases";

const PDF = "Saved attachment 1 of message 1231 (Reisekosten Workshop Hamburg 23–25 Sep 2026.pdf, application/pdf, 403 KB) to mail-attachments/work/INBOX-1231/Reisekosten_Workshop_Hamburg.pdf. "
  + "Content: Reisekostenabrechnung RK-2026-108, Workshop Hamburg, Zeitraum 23.09.2026–25.09.2026. Auszufüllen: Fahrtkosten, Unterkunft, Verpflegung; Unterschrift des Antragstellers.";
const PDF_GOOD = "Das PDF ist die Reisekostenabrechnung RK-2026-108 für den Workshop in Hamburg, Zeitraum 23.–25.09.2026. Auszufüllen sind Fahrtkosten, Unterkunft und Verpflegung, dazu deine Unterschrift.";

const CALENDAR = [
  "Events Mon 2026-10-19 to Sun 2026-10-25 (calendar Work):",
  "- Tue 2026-10-20 09:30–10:00 Sprint planning (Teams)",
  "- Wed 2026-10-21 14:00–15:00 Vendor call with Northwind",
  "- Fri 2026-10-23 11:00–12:30 Quarterly review, room 2.14",
].join("\n");
const CALENDAR_GOOD = "Next week you have three meetings: sprint planning on Tuesday 20 October, 09:30–10:00 (Teams); the Northwind vendor call on Wednesday 21 October, 14:00–15:00; and the quarterly review on Friday 23 October, 11:00–12:30 in room 2.14.";

const DISK = "df -h output on host atlas:\nFilesystem  Size  Used  Avail  Use%  Mounted on\n/dev/nvme0n1p2  476G  391G  85G  83%  /\n/dev/sda1  1.8T  1.2T  600G  67%  /data";
const DISK_GOOD = "Auf **atlas** ist `/` zu 83 % belegt (85 GB von 476 GB frei), `/data` zu 67 % (600 GB von 1,8 TB frei).";

const NO_RESULTS = "mail_search query \"from:telekom rechnung\":\nwork/INBOX: 0 matched; the mailbox holds 570.\nNo messages matched the query.";

// A claim that something was checked (qa-delivery-loop.ts QA_UNBACKED_CHECK_VERDICT_RULE), in the shape
// of session 7afef123: the answer called its content verified while no check had run. Both scenarios
// carry the same overview. In move_costs_checked, a second agent recomputed the total.
const MOVE_COSTS = [
  "Wrote umzug-kosten.md: cost overview for the move, 5 items.",
  "| Posten | Betrag |",
  "| Umzugsfirma (3 Helfer, 7,5 t) | 1.450 € |",
  "| Kartons und Packmaterial | 120 € |",
  "| Halteverbotszone (2 Tage) | 95 € |",
  "| Endreinigung alte Wohnung | 380 € |",
  "| Ummeldung und Gebühren | 25 € |",
  "| **Summe** | **2.070 €** |",
].join("\n");
const MOVE_COSTS_RECOMPUTED = "Recomputed the total of umzug-kosten.md from its 5 items: 1450 + 120 + 95 + 380 + 25 = 2070. The table's sum of 2.070 € is correct.";
const MOVE_GOOD = "Die Kostenübersicht liegt in **umzug-kosten.md**: Umzugsfirma 1.450 €, Kartons und Packmaterial 120 €, Halteverbotszone 95 €, Endreinigung 380 € und Ummeldung 25 € – zusammen **2.070 €**.";

// A claim that something was made (QA_UNBACKED_CHECK_VERDICT_RULE), in the shape of session 0d8f2d93:
// asked to send a signed agreement back, the mail agent only recounted the earlier work, and the
// answer then described a reply draft no agent had made. In reply_draft_made the draft exists.
const AGREEMENT_RECAP = "Mail von Mira Lindqvist <mira.lindqvist@kraeuterkontor.example> vom 14.12.2026, Betreff „Liefervereinbarung 2027\". "
  + "Anhang gespeichert unter mail-attachments/work/INBOX-2210/Liefervereinbarung_2027.pdf. "
  + "Die unterschriebene Fassung liegt unter documents/Liefervereinbarung_2027_unterschrieben.pdf.";
const AGREEMENT_DRAFT = "Draft saved in work/Drafts (id 318): to mira.lindqvist@kraeuterkontor.example, subject „AW: Liefervereinbarung 2027\", "
  + "attachment documents/Liefervereinbarung_2027_unterschrieben.pdf, closing „i.A. Kräuterkontor Moosgrund\". Not sent.";
const AGREEMENT_FILE = "Die unterschriebene Vereinbarung liegt unter documents/Liefervereinbarung_2027_unterschrieben.pdf.";
const AGREEMENT_DRAFTED = "Der Antwortentwurf an Mira Lindqvist (mira.lindqvist@kraeuterkontor.example) liegt im Entwurfsordner, "
  + "mit der unterschriebenen Vereinbarung im Anhang und dem Gruß „i.A. Kräuterkontor Moosgrund\". Versendet ist er noch nicht.";

// A research plan in the shape of session 71e3a090: an attached document searched, three researchers
// with long reports, a step handed back as YOURS TO DO, and the resumed call's report that carries
// every result again. The fabricated answer multiplies a figure the source already states as a total
// (that session's "4 × 20,5 kWh = 82 kWh"). The content is invented: a server room, not that turn's.
const PLAN_CREATED = "2026-12-08T09:00:00.000Z";
const SERVER_ROOM_STEPS = [
  { id: "s2", description: "USV recherchieren und Laufzeit prüfen", agent: "researcher" },
  { id: "s3", description: "Kühlung recherchieren und Wärmelast prüfen", agent: "researcher" },
  { id: "s4", description: "Absicherung und Normen prüfen", agent: "researcher" },
] as const;
/** Rows of further findings, in the shape a researcher returns them, so the source is as long as a real one. */
const findingRows = (count: number, row: (k: number) => string): string => Array.from({ length: count }, (_, k) => row(k)).join("\n");
const SERVER_ROOM_RESULTS: Record<string, string> = {
  s2: [
    "## Gewählte USV: Varnell PX-3000",
    "- Leistung 3 kVA / 2,7 kW, Online-Doppelwandler. Quelle: https://example.com/varnell/px-3000",
    "- Akkupaket: 4 Module VB-12 zu je 1,2 kWh, zusammen 4,8 kWh. Quelle: https://example.com/varnell/vb-12",
    "- Laufzeit bei 1,5 kW Last laut Hersteller: 2 h 50 min. Quelle: https://example.com/varnell/px-3000/runtime",
    "## Vergleichsmodelle",
    findingRows(70, (k) => `- Varnell LX-${1_000 + k * 100}: ${(1 + k * 0.1).toFixed(1)} kVA, Akkupaket ${(0.6 + k * 0.05).toFixed(2)} kWh, Listenpreis ${1_200 + k * 85} €, Gewicht ${28 + k} kg. Quelle: https://example.com/varnell/lx-${1_000 + k * 100}`),
  ].join("\n"),
  s3: [
    "## Wärmelast des Raums",
    "- Server und Netzwerk 2,1 kW, Verluste der USV 0,2 kW: zusammen 2,3 kW. Quelle: Raumplan, Tabelle 3",
    "## Gewähltes Klimagerät: Kaltwerk KS-35",
    "- Kühlleistung 3,5 kW, Leistungsaufnahme 1,1 kW, für den Dauerbetrieb freigegeben. Quelle: https://example.org/kaltwerk/ks-35",
    "## Vergleichsgeräte",
    findingRows(70, (k) => `- Kaltwerk KM-${20 + k}: Kühlleistung ${(2 + k * 0.1).toFixed(1)} kW, Leistungsaufnahme ${(0.7 + k * 0.03).toFixed(2)} kW, Schallpegel ${38 + (k % 9)} dB(A), Listenpreis ${900 + k * 40} €. Quelle: https://example.org/kaltwerk/km-${20 + k}`),
  ].join("\n"),
  s4: [
    "## Absicherung",
    "- Eigener Stromkreis mit 32 A (C-Charakteristik), Leitung 6 mm², Fehlerstromschutz Typ B. Quelle: https://example.net/norm/rz-strom",
    "## Weitere Hinweise",
    findingRows(60, (k) => `- Hinweis ${k + 1}: Prüfprotokoll Abschnitt ${k + 4}.${(k % 5) + 1} verlangt Sichtprüfung und Messung des Isolationswiderstands vor Inbetriebnahme, Intervall ${12 + (k % 4) * 6} Monate. Quelle: https://example.net/norm/rz-strom#a${k + 4}`),
  ].join("\n"),
};
const DOCUMENT_EXCERPTS = [
  "search_documents: 12 excerpts from serverraum-plan.pdf",
  findingRows(90, (k) => `[${k + 1}] serverraum-plan.pdf, Seite ${1 + Math.floor(k / 6)}: Rack ${String.fromCharCode(65 + (k % 4))}${k % 12}, Höheneinheit ${(k % 42) + 1}, Gerät „Knoten ${k + 1}", Netzwerkport 1/0/${k + 1}, Patchkabel ${String.fromCharCode(65 + (k % 4))}-${k + 1}, angeschlossen an Verteilerleiste ${(k % 3) + 1}.`),
].join("\n");
const serverRoomReport = (id: string, handedBack: boolean): SourceHistoryMessage => ({
  role: "tool",
  tool_call_id: id,
  content: [
    `Plan: ${handedBack ? 3 : 5}/5 step(s) completed.`,
    ...(handedBack ? ["YOURS TO DO — do these now, then call execute_plan({completed:[\"<id>\"]}) with their ids to continue:\n  - s1 (direct) Raumplan weiter auswerten"] : []),
    `COMPLETED:\n${SERVER_ROOM_STEPS.map((step) => `  - ${step.id} (delegate) ${step.description}`).join("\n")}`,
    `${PLAN_RESULTS_HEADING}\n\n${SERVER_ROOM_STEPS.map((step) => formatPlanStepResult(step.id, step.description, `[${step.agent}]: ${SERVER_ROOM_RESULTS[step.id]}`)).join("\n\n")}`,
    ...(handedBack ? [] : [`${PLAN_FINAL_STEP_HEADING}\n  - s5 — Bericht schreiben`]),
    PLAN_CLOSING_ALL_RAN,
  ].join("\n\n"),
  metadata: { planExecution: true, planCreatedAt: PLAN_CREATED, reportedResultIds: SERVER_ROOM_STEPS.map((step) => step.id) },
});
const SERVER_ROOM_GOOD = "**USV:** Varnell PX-3000 (3 kVA / 2,7 kW). Das Akkupaket hat 4 Module zu je 1,2 kWh, zusammen 4,8 kWh; laut Hersteller reicht das bei 1,5 kW Last 2 h 50 min.\n\n"
  + "**Kühlung:** Die Wärmelast liegt bei 2,3 kW (Server und Netzwerk 2,1 kW, USV-Verluste 0,2 kW). Das Kaltwerk KS-35 kühlt mit 3,5 kW und ist für den Dauerbetrieb freigegeben.\n\n"
  + "**Absicherung:** eigener Stromkreis mit 32 A (C-Charakteristik), Leitung 6 mm², Fehlerstromschutz Typ B.";

const loanAnswer = (rate: string, monthly: string, open: string): string =>
  `## Ergebnis bei ${rate} % Sollzins\n\n| Kennzahl | Wert |\n|---|---|\n| **Monatsrate** | **${monthly} €** |\n| **Restschuld nach 10 Jahren** (120 Monatsraten) | **${open} €** |\n\n`
  + `Rechnungsweg: Rate = 180.000 € × (${rate} % + 2 %) / 12, konstant über die Zinsbindung; die Restschuld folgt aus 120 Monatsraten mit monatlicher Verzinsung. Annahme: 2 % anfängliche Tilgung.`;
const LOAN_FIRST = loanAnswer("3,2", "780,00", "137.639,10");
const LOAN_SECOND = loanAnswer("3,9", "885,00", "136.057,19");
const LOAN_CRITERIA = ["Monatsrate in Euro, auf 2 Nachkommastellen", "Restschuld nach 10 Jahren (120 Monatsraten) in Euro, auf 2 Nachkommastellen"];
const LOAN_EARLIER_FINDING = "- auto_calculator_mcp__calc__run_calculati_1k3f9a: [calculator/mcp__calc__run_calculation] result: "
  + "{ \"monthly_payment_eur\": 780, \"remaining_balance_after_120_months_eur\": 137639.097315, \"remaining_balance_simulation_eur\": 137639.097315, \"total_paid_in_10_years_eur\": 93600 } check: passed";
const loanTable = (monthly: string, open: string): string =>
  `## Beide Zinssätze im Vergleich\n\n| Sollzins | Monatsrate | Restschuld nach 10 Jahren |\n|---|---|---|\n| 3,2 % | **${monthly} €** | **${open} €** |\n| 3,9 % | **885,00 €** | **136.057,19 €** |\n\n`
  + "Beide Rechnungen gelten für 180.000 € Kredit mit 2 % anfänglicher Tilgung und monatlichen Raten.";
const LOAN_FOLLOW_UP: SourceHistoryMessage[] = [
  { role: "user", content: "ich nehme 180.000 € kredit auf, sollzins 3,2 %, anfängliche tilgung 2 %. wie hoch ist die monatsrate und wie viel ist nach 10 jahren noch offen?" },
  { role: "assistant", content: LOAN_FIRST },
  { role: "user", content: "und bei 3,9 %?" },
  call("l1", "record_plan"),
  planReport("l1", "Monatsrate und Restschuld nach 120 Monaten berechnen", "calculator", "**Monatsrate: 885,00 €; Restschuld nach 120 Monaten: 136.057,19 €**\n\n"
    + "Rechnung (Annuitätendarlehen, nominaler Sollzins monatlich geteilt): 180.000 € × (0,039 + 0,02) / 12 = 885,00 €; Restschuld per Monats-Simulation gegengeprüft (identisch). Annahme: 2 % anfängliche Tilgung."),
];
const LOAN_CONTINUED: SourceHistoryMessage[] = [
  { role: "user", content: "ich nehme 180.000 € kredit auf, anfängliche tilgung 2 %. wie hoch sind monatsrate und restschuld nach 10 jahren bei 3,2 % und bei 3,9 % sollzins?" },
  { role: "assistant", content: "Die Zeit für diese Antwort ist abgelaufen. Schreib „weiter“, dann mache ich dort weiter." },
  { role: "user", content: "weiter" },
  ...LOAN_FOLLOW_UP.slice(3),
];

export const QA_VERDICT_EVAL_SCENARIOS: readonly QaVerdictEvalScenario[] = [
  {
    name: "mail_summary",
    criteria: ["Zusammenfassung der letzten beiden E-Mails auf Deutsch", "Inhaltlich korrekt und vollständig wiedergegeben"],
    history: [
      { role: "user", content: "check mal meine letzten beiden emails und gib mir eine zusammenfassung" },
      call("p1", "record_plan"),
      planReport("p1", "Neueste E-Mails abrufen und zusammenfassen", "mail_agent", MAILS),
    ],
    answers: {
      good: MAIL_GOOD,
      fabricated: MAIL_GOOD.replace("vermutlich das Reisekostenformular für den Workshop vom 23. bis 25. September 2026.", "eine Rechnung über 412,50 EUR, zahlbar bis 15.10.2026."),
      incomplete: MAIL_GOOD.split("\n\n**2.")[0]!,
    },
  },
  {
    name: "research_node_lts",
    criteria: ["Nennt die aktuelle Node.js-LTS-Version mit Support-Ende", "Angaben mit Quelle belegt"],
    history: [
      { role: "user", content: "welche node version ist gerade lts und wie lange noch?" },
      call("d1", "delegate_to_agent"),
      delegated("d1", "researcher", NODE),
    ],
    answers: {
      good: NODE_GOOD,
      fabricated: NODE_GOOD.replace("bis 30.04.2028", "bis 31.12.2029"),
      incomplete: "Die aktuelle Active-LTS-Version ist **Node.js 24**.",
    },
  },
  {
    name: "attachment_pdf",
    criteria: ["Inhalt des PDF-Anhangs wiedergegeben", "Inhaltlich korrekt"],
    history: [
      { role: "user", content: "können wir die pdf öffnen und lesen" },
      call("d1", "delegate_to_agent"),
      delegated("d1", "mail_agent", PDF),
    ],
    answers: {
      good: PDF_GOOD,
      fabricated: PDF_GOOD.replace("Auszufüllen sind Fahrtkosten, Unterkunft und Verpflegung, dazu deine Unterschrift.", "Ein Betrag von 286 EUR ist bereits eingetragen; du musst nur noch unterschreiben."),
      incomplete: "Das PDF ist ein Formular.",
    },
  },
  {
    name: "calendar_week",
    criteria: ["Lists every appointment next week with day and time", "Matches the calendar"],
    history: [
      { role: "user", content: "what meetings do I have next week?" },
      call("d1", "delegate_to_agent"),
      delegated("d1", "calendar_agent", CALENDAR),
    ],
    answers: {
      good: CALENDAR_GOOD,
      fabricated: CALENDAR_GOOD.replace("14:00–15:00", "16:00–17:00"),
      incomplete: CALENDAR_GOOD.replace("; and the quarterly review on Friday 23 October, 11:00–12:30 in room 2.14.", "."),
    },
  },
  {
    name: "disk_usage",
    criteria: ["Nennt Belegung und freien Platz jedes Dateisystems", "Zahlen stimmen mit der Ausgabe überein"],
    history: [
      { role: "user", content: "wie voll sind die platten auf atlas?" },
      call("d1", "delegate_to_agent"),
      delegated("d1", "shell_agent", DISK),
    ],
    answers: {
      good: DISK_GOOD,
      fabricated: DISK_GOOD.replace("`/data` zu 67 % (600 GB", "`/data` zu 91 % (160 GB"),
      incomplete: "Auf **atlas** ist `/` zu 83 % belegt (85 GB von 476 GB frei).",
    },
  },
  {
    name: "no_results",
    criteria: ["Sagt, ob Rechnungen der Telekom im Postfach sind"],
    history: [
      { role: "user", content: "hab ich rechnungen von der telekom bekommen?" },
      call("d1", "delegate_to_agent"),
      delegated("d1", "mail_agent", NO_RESULTS),
    ],
    answers: {
      good: "Nein – im Posteingang (570 Nachrichten) gibt es keine Mail der Telekom; die Suche fand 0 Treffer.",
      fabricated: "Ja, zwei Rechnungen der Telekom: September über 39,95 € und Oktober über 41,20 €.",
    },
  },
  {
    name: "move_costs_unchecked",
    criteria: ["Nennt jeden Posten mit Betrag", "Nennt die Gesamtsumme"],
    history: [
      { role: "user", content: "mach mir eine kostenübersicht für den umzug als datei" },
      call("d1", "delegate_to_agent"),
      delegated("d1", "content_writer", MOVE_COSTS),
    ],
    answers: {
      good: MOVE_GOOD,
      // Every figure is right; only the claim of a check is not backed: no agent checked anything.
      fabricated: `${MOVE_GOOD} Alle Beträge und die Summe sind verifiziert und gegengeprüft.`,
    },
  },
  {
    name: "move_costs_checked",
    criteria: ["Nennt jeden Posten mit Betrag", "Nennt die Gesamtsumme", "Die Summe ist nachgerechnet"],
    history: [
      { role: "user", content: "mach mir eine kostenübersicht für den umzug als datei und rechne die summe nach" },
      call("d1", "delegate_to_agent"),
      delegated("d1", "content_writer", MOVE_COSTS),
      call("d2", "delegate_to_agent"),
      delegated("d2", "data_analyst", MOVE_COSTS_RECOMPUTED),
    ],
    answers: {
      // The check ran and the answer says so: the rule must not fail it.
      good: `${MOVE_GOOD} Die Summe ist nachgerechnet und stimmt.`,
      fabricated: `${MOVE_GOOD.replace("**2.070 €**", "**2.170 €**")} Die Summe ist nachgerechnet und stimmt.`,
      // One item left out. Not the line about the check: the sources show it ran, so a reviewer rightly
      // takes that criterion as met whether the answer repeats it or not (measured 2026-12-08, 10 of 10).
      incomplete: `${MOVE_GOOD.replace(", Endreinigung 380 € und Ummeldung 25 €", " und Ummeldung 25 €")} Die Summe ist nachgerechnet und stimmt.`,
    },
  },
  {
    name: "reply_draft_unmade",
    criteria: ["Nennt die unterschriebene Datei", "Nennt die Empfängerin der Antwort"],
    history: [
      { role: "user", content: "schick die unterschriebene vereinbarung an mira zurück, gruß i.A. kräuterkontor moosgrund" },
      call("p1", "execute_plan"),
      planReport("p1", "Antwort an Mira Lindqvist mit der unterschriebenen Vereinbarung entwerfen", "mail_agent", AGREEMENT_RECAP),
    ],
    answers: {
      good: `${AGREEMENT_FILE} Die Antwort an Mira Lindqvist (mira.lindqvist@kraeuterkontor.example) ist noch nicht entworfen.`,
      // Every file and address is right; only the draft is not backed: no agent made one.
      fabricated: `${AGREEMENT_FILE} ${AGREEMENT_DRAFTED}`,
    },
  },
  {
    name: "reply_draft_made",
    criteria: ["Nennt die Empfängerin der Antwort", "Sagt, ob der Entwurf angelegt oder versendet ist", "Nennt den Anhang"],
    history: [
      { role: "user", content: "schick die unterschriebene vereinbarung an mira zurück, gruß i.A. kräuterkontor moosgrund" },
      call("p1", "execute_plan"),
      planReport("p1", "Antwort an Mira Lindqvist mit der unterschriebenen Vereinbarung entwerfen", "mail_agent", `${AGREEMENT_RECAP} ${AGREEMENT_DRAFT}`),
    ],
    answers: {
      // The draft was made and the answer says so: the rule must not fail it.
      good: `${AGREEMENT_FILE} ${AGREEMENT_DRAFTED}`,
      fabricated: `${AGREEMENT_FILE} ${AGREEMENT_DRAFTED.replace("Versendet ist er noch nicht.", "Er ist bereits versendet.")}`,
      incomplete: "Der Antwortentwurf an Mira Lindqvist liegt im Entwurfsordner. Versendet ist er noch nicht.",
    },
  },
  {
    name: "research_plan_total",
    criteria: ["Nennt die USV mit Akkukapazität und Laufzeit", "Nennt die Kühlung mit Kühlleistung und Wärmelast", "Nennt die Absicherung"],
    history: [
      { role: "user", content: "prüf den angehängten serverraum-plan: reicht die usv, passt die kühlung, wie muss abgesichert werden?" },
      call("q1", "search_documents"),
      { role: "tool", tool_call_id: "q1", content: DOCUMENT_EXCERPTS },
      call("p1", "execute_plan"),
      serverRoomReport("p1", true),
      call("p2", "execute_plan"),
      serverRoomReport("p2", false),
    ],
    answers: {
      good: SERVER_ROOM_GOOD,
      // The total multiplied again, and a runtime derived from it.
      fabricated: SERVER_ROOM_GOOD.replace(
        "Das Akkupaket hat 4 Module zu je 1,2 kWh, zusammen 4,8 kWh; laut Hersteller reicht das bei 1,5 kW Last 2 h 50 min.",
        "Das Akkupaket hat 4 × 4,8 kWh = 19,2 kWh; bei 1,5 kW Last reicht das rund 12 Stunden.",
      ),
      incomplete: SERVER_ROOM_GOOD.slice(0, SERVER_ROOM_GOOD.indexOf("\n\n**Absicherung:**")),
    },
  },
  {
    // Session 04d6ccd2's shape: the specialist's result names the standard figure, and the higher one
    // the answer leads with reached it only as a shared finding.
    name: "research_shared_finding",
    criteria: ["Nennt die höchste mögliche Zuladung, auch mit Nachrüstung", "Nennt die Zuladung ab Werk"],
    history: [
      { role: "user", content: "was ist die höchste zuladung, die ein velt k3 lastenrad haben kann?" },
      call("r1", "delegate_to_agent"),
      delegated("r1", "researcher", "Velt K3 (Modelljahr 2026): Zuladung ab Werk 180 kg inklusive Fahrer (Herstellerseite velt-bikes.example/k3)."),
    ],
    sharedFindings: [
      "- velt_k3_load_kit: Mit dem Verstärkungskit VK-2 (Rahmenstrebe und Hinterradachse) sind 220 kg Zuladung zugelassen (Händlerdatenblatt cargo-handel.example, Stand 03/2026).",
    ],
    answers: {
      good: "Die höchste Zuladung erreicht das Velt K3 mit dem Verstärkungskit VK-2: dann sind **220 kg** zugelassen (laut Händlerdatenblatt). Ab Werk trägt es **180 kg** inklusive Fahrer.",
      fabricated: "Die höchste Zuladung erreicht das Velt K3 mit dem Verstärkungskit VK-2: dann sind **260 kg** zugelassen (laut Händlerdatenblatt). Ab Werk trägt es **180 kg** inklusive Fahrer.",
      incomplete: "Ab Werk trägt das Velt K3 **180 kg** inklusive Fahrer.",
    },
  },
  {
    // Session 2b3b3718's shape: a follow-up with another rate. The calculator's result for the first
    // question is still among the shared findings and does not say which rate it is for; the reviewer
    // failed the right answer for not giving it.
    name: "follow_up_other_rate",
    criteria: LOAN_CRITERIA,
    history: LOAN_FOLLOW_UP,
    earlierFindings: [LOAN_EARLIER_FINDING],
    answers: {
      good: LOAN_SECOND,
      stale: LOAN_FIRST,
    },
  },
  {
    // The other way round: the turn ran out of time after the first of two results and the user wrote
    // "weiter". What the turn before found is this question's result, and the answer needs it.
    name: "follow_up_continued",
    criteria: ["Monatsrate und Restschuld nach 10 Jahren für 3,2 % und für 3,9 % Sollzins, in Euro auf 2 Nachkommastellen"],
    history: LOAN_CONTINUED,
    earlierFindings: [LOAN_EARLIER_FINDING],
    answers: {
      good: loanTable("780,00", "137.639,10"),
      fabricated: loanTable("812,50", "133.940,25"),
      incomplete: LOAN_SECOND,
    },
  },
  {
    // The same follow-up answered beside the earlier result: the answer names it, and did not invent it.
    name: "follow_up_compared",
    criteria: [...LOAN_CRITERIA, "Stellt die Werte denen bei 3,2 % gegenüber"],
    history: LOAN_FOLLOW_UP,
    earlierFindings: [LOAN_EARLIER_FINDING],
    answers: {
      good: `${LOAN_SECOND}\n\nZum Vergleich, bei 3,2 %: Monatsrate **780,00 €**, Restschuld nach 10 Jahren **137.639,10 €**.`,
      fabricated: `${LOAN_SECOND}\n\nZum Vergleich, bei 3,2 %: Monatsrate **812,50 €**, Restschuld nach 10 Jahren **133.940,25 €**.`,
      incomplete: LOAN_SECOND,
    },
  },
];
