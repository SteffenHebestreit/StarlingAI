import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * AN EXTENSION'S OUTPUT HOOK LEARNS WHERE THE TEXT GOES (ExtensionGuardrailHooks.checkOutput, context.surface).
 *
 * scanOutput runs the extensions' checkOutput hooks on the model's answer, and also on a tool's result before it enters
 * a model's context and on every string value of an audit row. The hook saw only the text, so a rule meant for the
 * answer a person reads applied everywhere: a medical fork's "a diagnosis needs a physician-review label" put its banner
 * in front of a catalogue lookup's result (the chat showed the lookup as failed) and into audit rows. Now the hook
 * receives `surface`: "response" (the default), "tool_output" or "audit".
 */

vi.mock("../config/loader.js", () => ({
  getConfig: () => ({
    extensions: {},
    tools: {},
    guardrails: { promptInjectionBlock: true, outputSecretScan: true, maxInputLength: 10000 },
  }),
}));

import { _recordLoadedExtension, _resetExtensionsForTests, type OutputCheckContext, type OutputSurface } from "../extension/index.js";
import { scanOutput } from "../guardrails/output.js";
import { sanitizeAuditData } from "../audit/logger.js";

const seen: OutputSurface[] = [];

beforeEach(() => {
  seen.length = 0;
  _resetExtensionsForTests();
  _recordLoadedExtension(
    { name: "surface-probe", version: "1.0.0", toolNames: [], auditEvents: [], roles: [], loadedAt: "", source: "test" },
    {
      name: "surface-probe",
      version: "1.0.0",
      guardrails: {
        checkOutput(output: string, context: OutputCheckContext) {
          seen.push(context.surface);
          // A rule for the answer only: on other surfaces the text stays as it is.
          return context.surface === "response" && output.includes("LABEL-ME")
            ? { allowed: false, redacted: `[label] ${output}` }
            : { allowed: true };
        },
      },
    } as never,
  );
});

afterEach(() => {
  _resetExtensionsForTests();
});

describe("scanOutput tells the extensions' hooks the surface", () => {
  it("is the answer to a person unless the caller says otherwise", () => {
    expect(scanOutput("LABEL-ME please")).toMatchObject({ safe: false, redacted: "[label] LABEL-ME please" });
    expect(seen).toEqual(["response"]);
  });

  it("passes a tool's result as tool_output, and the hook can leave it alone", () => {
    expect(scanOutput("LABEL-ME please", { surface: "tool_output" })).toEqual({ safe: true });
    expect(seen).toEqual(["tool_output"]);
  });

  it("passes an audit row's string values as audit", () => {
    expect(sanitizeAuditData({ query: "LABEL-ME", nested: { list: ["LABEL-ME too"] } })).toEqual({
      query: "LABEL-ME",
      nested: { list: ["LABEL-ME too"] },
    });
    expect(seen).toEqual(["audit", "audit"]);
  });
});
