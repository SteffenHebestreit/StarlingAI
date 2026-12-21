import { describe, expect, it } from "vitest";
import { dropUnaskedComfyUiRouteFromVideoTask } from "../agent/sub-agent-prompt-guidance.js";

// The tools image_creator holds that matter here.
const IMAGE_CREATOR = ["generate_image", "generate_video", "comfyui_catalog", "comfyui_workflow", "comfyui_run"];
const words = (opening: string, ...midTurn: string[]) => ({ opening, midTurn });
const FOX = "Mach mir ein kurzes Video (2 Sekunden): ein Fuchs läuft durch frischen Schnee bei Sonnenaufgang, die Kamera fährt seitlich mit.";

describe("a ComfyUI route the user never asked for, dropped from a video task", () => {
  it("drops the route the orchestrator wrote into the live video turns of 2026-12-21", () => {
    expect(dropUnaskedComfyUiRouteFromVideoTask(IMAGE_CREATOR, "Video per ComfyUI generieren und als Datei ablegen", words(FOX)))
      .toBe("Video generieren und als Datei ablegen");
    expect(dropUnaskedComfyUiRouteFromVideoTask(
      IMAGE_CREATOR,
      "Generate the 2-second paper-boat video via ComfyUI and save it to the workspace.",
      words("Make a 2-second video of a paper boat drifting down a rain gutter."),
    )).toBe("Generate the 2-second paper-boat video and save it to the workspace.");
    expect(dropUnaskedComfyUiRouteFromVideoTask(IMAGE_CREATOR, "Erzeuge den Clip mit einem ComfyUI-Workflow.", words("Erstelle einen kurzen Clip von Wellen.")))
      .toBe("Erzeuge den Clip.");
  });

  it("keeps the other ComfyUI words and says behind them that the video is generate_video's", () => {
    const task = "Erstelle einen ComfyUI-Workflow für das Fuchs-Video.";
    const out = dropUnaskedComfyUiRouteFromVideoTask(IMAGE_CREATOR, task, words(FOX));
    expect(out.startsWith(task)).toBe(true);
    expect(out).toContain("make the video with generate_video, without a ComfyUI step");
  });

  it("leaves the task alone when the user named ComfyUI or a workflow, also later in the turn", () => {
    const task = "Video per ComfyUI generieren";
    expect(dropUnaskedComfyUiRouteFromVideoTask(IMAGE_CREATOR, task, words("Bau mir einen ComfyUI-Workflow, der ein kurzes Video erzeugt."))).toBe(task);
    expect(dropUnaskedComfyUiRouteFromVideoTask(IMAGE_CREATOR, task, words("Bau mir einen Workflow, der ein Video erzeugt."))).toBe(task);
    expect(dropUnaskedComfyUiRouteFromVideoTask(IMAGE_CREATOR, task, words(FOX, "(asked \"Wie?\") bitte mit comfy"))).toBe(task);
  });

  it("leaves a task alone that is not a video, a run without generate_video, and a turn without the user's words", () => {
    const upscale = "Bild per ComfyUI hochskalieren";
    expect(dropUnaskedComfyUiRouteFromVideoTask(IMAGE_CREATOR, upscale, words("Mach das Bild größer und schärfer."))).toBe(upscale);
    const task = "Video per ComfyUI generieren";
    expect(dropUnaskedComfyUiRouteFromVideoTask(["comfyui_catalog", "comfyui_run"], task, words(FOX))).toBe(task);
    expect(dropUnaskedComfyUiRouteFromVideoTask(IMAGE_CREATOR, task, undefined)).toBe(task);
    expect(dropUnaskedComfyUiRouteFromVideoTask(IMAGE_CREATOR, task, words("  "))).toBe(task);
  });

  it("drops a route at the start of a line with the space after it", () => {
    expect(dropUnaskedComfyUiRouteFromVideoTask(IMAGE_CREATOR, "Schritt 1:\n  Per ComfyUI ein Video erzeugen.", words(FOX)))
      .toBe("Schritt 1:\n  ein Video erzeugen.");
  });

  it("reads clips, animations and compound video words as a video request", () => {
    for (const ask of ["Ein Kurzvideo vom Meer", "Animiere dieses Bild", "animate the logo", "a short clip of rain", "Ein Videoclip bitte"]) {
      expect(dropUnaskedComfyUiRouteFromVideoTask(IMAGE_CREATOR, "Via ComfyUI erzeugen", words(ask)), ask).toBe("erzeugen");
    }
    // "Clipart" is a picture.
    expect(dropUnaskedComfyUiRouteFromVideoTask(IMAGE_CREATOR, "Via ComfyUI erzeugen", words("Ein Clipart von einer Katze"))).toBe("Via ComfyUI erzeugen");
  });
});
