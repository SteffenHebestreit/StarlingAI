import { describe, expect, it } from "vitest";
import { createSSRApp } from "vue";
import { renderToString } from "vue/server-renderer";
import SurfaceCard from "./SurfaceCard.vue";
import type { StageSurface } from "./stageModel";

const draw = (surface: Partial<StageSurface>, more: Record<string, unknown> = {}): Promise<string> =>
  renderToString(createSSRApp(SurfaceCard, { surface: { id: "st1", kind: "statement", title: "Titel", ...surface }, language: "de", ...more }));

describe("a surface on the page", () => {
  const MARKUP = "<img src=x onerror=alert(1)> [hier](https://example.org) **fett**";

  it("draws what it holds as text, whoever wrote it, never as HTML or Markdown", async () => {
    const drawn = await Promise.all([
      draw({ title: MARKUP, text: "x" }), draw({ text: MARKUP }), draw({ kind: "output", text: MARKUP }),
      draw({ kind: "draft", text: MARKUP }), draw({ kind: "draft", text: "x", to: MARKUP }), draw({ kind: "draft", text: "x", subject: MARKUP }),
      draw({ kind: "table", columns: [MARKUP], rows: [["x"]] }), draw({ kind: "table", rows: [[MARKUP]] }),
    ]);
    for (const html of drawn) {
      expect(html).toContain("&lt;img src=x onerror=alert(1)&gt; [hier](https://example.org) **fett**");
      expect(html).not.toMatch(/<img|<a |<strong/);
    }
  });

  it("says whose words it is, and when it is not whole", async () => {
    expect(await draw({ text: "x" })).toContain("Von der KI geschrieben");
    const taken = await draw({ kind: "table", rows: [["a"], ["b"]], cutFrom: 90, source: { tool: "mail_search", agent: "mail_agent" } });
    expect(taken).toContain("Übernommen aus: ");
    expect(taken).toMatch(/2[^<]*90/);
    const written = { tool: "delegate_to_agent", agent: "mail_agent", written: true } as const;
    const report = await draw({ kind: "output", text: "x", source: written });
    expect(report).toContain("Geschrieben von ");
    expect(report).not.toContain("Übernommen aus");
    expect(await draw({ kind: "output", text: "x", source: { ...written, agent: undefined } })).toContain("Von Spezialisten geschrieben");
    expect(await draw({ kind: "table", rows: [["a", "b"]], columns: ["1", "2"], columnsCutFrom: 20 })).toContain("2 von 20 Spalten");
  });

  it("lets a draft be sent only while it stands there, no turn runs, and it says to whom", async () => {
    const draft = { kind: "draft", text: "Hallo", to: "ada@example.org" } as const;
    const send = /<button[^>]*st-button--main[^>]*>/;
    expect((await draw(draft, { live: true })).match(send)?.[0]).not.toContain("disabled");
    expect((await draw(draft, { live: true, busy: true })).match(send)?.[0]).toContain("disabled");
    expect(await draw(draft)).not.toMatch(send);
    expect(await draw(draft, { live: true, side: true })).not.toMatch(send);
    expect(await draw({ ...draft, to: undefined }, { live: true })).not.toMatch(send);
  });
});
