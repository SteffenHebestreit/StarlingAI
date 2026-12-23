import { describe, expect, it } from "vitest";
import { buildToolAttachment } from "@/stores/gateway";

// ComfyUI serves a saved .glb as application/octet-stream: the chat has to know it by its name
// and open it in the 3D viewer, not offer it only as a download.
describe("a tool's saved file in the chat", () => {
  it("opens a GLB in the 3D viewer, whatever generic type the server gave it", () => {
    const fromComfy = buildToolAttachment("comfyui_run", { outputPath: "generated/comfyui/robot.glb", contentType: "application/octet-stream", bytes: 54_867_524 });
    expect(fromComfy).toMatchObject({ filename: "robot.glb", contentType: "model/gltf-binary", previewMode: "model", size: 54_867_524 });

    const typed = buildToolAttachment("comfyui_run", { outputPath: "generated/comfyui/robot.glb", contentType: "model/gltf-binary" });
    expect(typed?.previewMode).toBe("model");

    const gltf = buildToolAttachment("write_file", { outputPath: "models/scene.gltf" });
    expect(gltf).toMatchObject({ contentType: "model/gltf+json", previewMode: "model" });
  });

  it("opens the print files the Blender worker makes in the viewer too", () => {
    expect(buildToolAttachment("model3d_process", { outputPath: "generated/models/robot.3mf", contentType: "model/3mf" })?.previewMode).toBe("model");
    expect(buildToolAttachment("model3d_process", { outputPath: "generated/models/robot.stl", contentType: "application/octet-stream" }))
      .toMatchObject({ contentType: "model/stl", previewMode: "model" });
  });

  it("keeps a real type the server gave, and an unknown file stays a download", () => {
    expect(buildToolAttachment("comfyui_run", { outputPath: "generated/comfyui/fox.png", contentType: "image/png" })?.previewMode).toBe("image");
    expect(buildToolAttachment("comfyui_run", { outputPath: "generated/comfyui/robot.fbx", contentType: "application/octet-stream" })?.previewMode).toBe("download");
  });
});

// generate_video's clip plays in the chat, with its first frame as the poster until it is played.
describe("a generated clip in the chat", () => {
  const meta = {
    outputPath: "generated/video-1.mp4",
    filename: "video-1.mp4",
    contentType: "video/mp4",
    previewMode: "video",
    bytes: 2_400_000,
    posterDataUrl: "data:image/jpeg;base64,/9j/AA==",
  };

  it("is a video with its poster", () => {
    expect(buildToolAttachment("generate_video", meta)).toMatchObject({
      filename: "video-1.mp4", contentType: "video/mp4", previewMode: "video", size: 2_400_000,
      posterDataUrl: "data:image/jpeg;base64,/9j/AA==", sourceTool: "generate_video",
    });
  });

  it("knows an MP4 by its name when no type came with it", () => {
    expect(buildToolAttachment("write_file", { outputPath: "clips/fox.mp4" })).toMatchObject({ contentType: "video/mp4", previewMode: "video" });
  });

  it("takes only a picture as the poster", () => {
    expect(buildToolAttachment("generate_video", { ...meta, posterDataUrl: "javascript:alert(1)" })?.posterDataUrl).toBeUndefined();
  });
});
