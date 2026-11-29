import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

/**
 * model3d_check and model3d_process against a stand-in for the Blender worker
 * (docker/blender-worker/server.py), answering in the shape the real worker sent for the toy
 * robot from the lab: a 12 cm print, watertight, 600,000 triangles.
 */

const PRINT_REPORT = {
  units: "mm",
  size: { width: 59.677, depth: 41.54, height: 118.986 },
  triangles: 600000,
  vertices: 299980,
  watertight: true,
  non_manifold_edges: 0,
  open_edges: 0,
  separate_parts: 1,
  surface_area: 18788.4,
  volume: 63723.4,
  overhang_share: 0.103,
  flat_base_area: 257.7,
  has_texture: false,
  wall_thickness: { thinnest: 0.146, p5: 2.899, median: 14.473, samples: 1277 },
};

describe("model3d tools", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "starlingai-model3d-tools-"));
  const configPath = join(tempDir, "starlingai.json");
  let getTool: typeof import("../tools/registry.js").getTool;
  let requests: Array<{ url: string; spec: Record<string, unknown>; filename: string | null; bytes: number }>;
  let answer: () => Response;

  const call = (name: string, args: Record<string, unknown>) =>
    getTool(name)!.execute(args, { sessionId: "model3d-tools", workspacePath: tempDir } as never);

  const writeConfig = async (blender: Record<string, unknown>) => {
    writeFileSync(configPath, JSON.stringify({ workspacePath: tempDir, multimodal: { blender } }), "utf8");
    (await import("../config/loader.js")).resetConfigForTests();
  };

  beforeAll(async () => {
    writeFileSync(configPath, JSON.stringify({ workspacePath: tempDir, multimodal: { blender: { baseUrl: "http://blender-worker:8095" } } }), "utf8");
    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();
    (await import("../config/loader.js")).resetConfigForTests();
    await import("../tools/model3d.js");
    ({ getTool } = await import("../tools/registry.js"));
    mkdirSync(join(tempDir, "generated", "comfyui"), { recursive: true });
    writeFileSync(join(tempDir, "generated", "comfyui", "robot_3d.glb"), Buffer.from("glTF-stand-in"));
  });

  beforeEach(async () => {
    await writeConfig({ baseUrl: "http://blender-worker:8095", jobTimeoutMs: 20_000 });
    requests = [];
    answer = () => Response.json({
      report: {
        steps: ["repaired", "scaled: height 120 mm", "made watertight: voxel remesh at 0.200 mm, 6 loose crumbs removed"],
        exports: ["robot.3mf", "robot.stl"],
        preview: "preview.png",
        before: { ...PRINT_REPORT, units: "model units", has_texture: true },
        after: PRINT_REPORT,
      },
      files: [
        { name: "robot.3mf", contentType: "model/3mf", data: Buffer.from("3mf-bytes").toString("base64") },
        { name: "robot.stl", contentType: "model/stl", data: Buffer.from("stl-bytes").toString("base64") },
        { name: "preview.png", contentType: "image/png", data: Buffer.from("png-bytes").toString("base64") },
      ],
    });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      requests.push({
        url: `${url.origin}${url.pathname}`,
        spec: JSON.parse(url.searchParams.get("spec") ?? "{}") as Record<string, unknown>,
        filename: headers.get("X-Model-Filename"),
        bytes: (init?.body as Uint8Array | undefined)?.byteLength ?? 0,
      });
      return answer();
    }));
  });

  afterAll(() => {
    vi.unstubAllGlobals();
    delete process.env["SAI_CONFIG_PATH"];
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("is off without a worker, and says so before any request", async () => {
    await writeConfig({ baseUrl: "" });
    const result = await call("model3d_process", { path: "generated/comfyui/robot_3d.glb", exports: ["glb"] });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Blender worker is not set up/);
    expect(requests).toHaveLength(0);
  });

  it("asks for a print size before sending anything, and takes only one size", async () => {
    const noSize = await call("model3d_process", { path: "generated/comfyui/robot_3d.glb", exports: ["3mf"] });
    expect(noSize.success).toBe(false);
    expect(noSize.error).toMatch(/needs the print size/);
    const twoSizes = await call("model3d_process", { path: "generated/comfyui/robot_3d.glb", exports: ["stl"], height_mm: 100, width_mm: 50 });
    expect(twoSizes.error).toMatch(/give one size/);
    const badFormat = await call("model3d_process", { path: "generated/comfyui/robot_3d.glb", exports: ["dwg"] });
    expect(badFormat.error).toMatch(/exports takes/);
    expect(requests).toHaveLength(0);
  });

  it("sends the model with the checked settings and saves what comes back under generated/models", async () => {
    const result = await call("model3d_process", {
      path: "robot_3d.glb", exports: ["3mf", "stl"], height_mm: 120, flat_base_mm: 1, rotate_x_deg: 90, output_name: "robot print!",
    });

    expect(result.success).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ url: "http://blender-worker:8095/jobs", filename: "robot_3d.glb", bytes: 13 });
    expect(requests[0]!.spec).toEqual({
      name: "robot_print", exports: ["3mf", "stl"], previews: true,
      size: { axis: "height", mm: 120 }, rotate: { x: 90, y: 0, z: 0 }, flat_base_mm: 1,
    });
    expect(readFileSync(join(tempDir, "generated", "models", "robot.3mf"), "utf8")).toBe("3mf-bytes");
    expect(existsSync(join(tempDir, "generated", "models", "robot_print_preview.png"))).toBe(true);
    expect(result.output).toContain("Size: 59.7 × 41.5 × 119 mm (width × depth × height); 600,000 triangles.");
    expect(result.output).toContain("Watertight: yes; volume 63.7 cm³ (about 79 g of PLA when printed solid).");
    expect(result.output).toMatch(/Walls: thinnest sampled 0.15 mm/);
    expect(result.output).toContain("Saved: generated/models/robot.3mf");
    expect(result.metadata).toMatchObject({ outputPath: "generated/models/robot.3mf", contentType: "model/3mf" });
    expect((result.metadata?.["artifacts"] as Array<Record<string, unknown>>).map((a) => a["contentType"])).toEqual(["model/stl", "image/png"]);
  });

  it("says what a slicer would trip over first", async () => {
    const { describeMesh } = await import("../tools/model3d.js");
    const lines = describeMesh({
      ...PRINT_REPORT, watertight: false, open_edges: 412, non_manifold_edges: 412, separate_parts: 3, volume: null,
      overhang_share: 0.31, flat_base_area: 2, wall_thickness: { thinnest: 0.1, p5: 0.4, median: 3, samples: 900 },
    }).join("\n");
    expect(lines).toMatch(/Watertight: NO, 412 open/);
    expect(lines).toMatch(/3 separate pieces/);
    expect(lines).toMatch(/Thin walls: 5% of the sampled walls are under 0.4 mm/);
    expect(lines).toMatch(/About 31% of the surface hangs over/);
    expect(lines).toMatch(/Stands on 2 mm² only: flat_base_mm/);
  });

  it("reports on a model without changing it, and passes on the worker's refusal", async () => {
    answer = () => Response.json({ report: { steps: [], exports: [], preview: null, before: { ...PRINT_REPORT, units: "model units" } }, files: [] });
    const checked = await call("model3d_check", { path: "generated/comfyui/robot_3d.glb" });
    expect(checked.success).toBe(true);
    expect(requests[0]!.spec).toEqual({ check_only: true });
    expect(checked.output).toMatch(/^generated\/comfyui\/robot_3d.glb:\nSize: 59.7 × 41.5 × 119 model units/);

    answer = () => Response.json({ error: "takes a .glb, .gltf, .stl, .obj, .ply, .fbx file, not .blend" }, { status: 400 });
    const refused = await call("model3d_check", { path: "generated/comfyui/robot_3d.glb" });
    expect(refused.success).toBe(false);
    expect(refused.error).toMatch(/not \.blend/);
    expect(refused.rejectedBeforeEffect).toBe(true);
  });
});

describe("the Blender open on this computer", () => {
  it("is the owner's alone under login, and anyone's when there is no login", async () => {
    const { desktopBlenderRefusal } = await import("../guardrails/desktop-blender.js");
    expect(desktopBlenderRefusal("mcp__blender__execute_blender_code", "operator", true)).toMatch(/only an admin/);
    expect(desktopBlenderRefusal("mcp__blender__get_objects_summary", undefined, true)).toMatch(/only an admin/);
    expect(desktopBlenderRefusal("model3d_open_in_blender", "viewer", true)).toMatch(/only an admin/);
    expect(desktopBlenderRefusal("mcp__blender__execute_blender_code", "admin", true)).toBeUndefined();
    expect(desktopBlenderRefusal("mcp__blender__execute_blender_code", undefined, false)).toBeUndefined();
    expect(desktopBlenderRefusal("model3d_process", "operator", true)).toBeUndefined();
  });

  it("asks before any code the agent writes, and not for what only reads or moves the view", async () => {
    const { getToolTier, ToolTier } = await import("../guardrails/tool-tiers.js");
    expect(getToolTier("mcp__blender__execute_blender_code")).toMatchObject({ requiresPerCallApproval: true, tier: ToolTier.THREE_PRIVILEGED });
    expect(getToolTier("mcp__blender__render_viewport_to_path").requiresPerCallApproval).toBe(true);
    expect(getToolTier("mcp__blender__get_objects_summary")).toMatchObject({ requiresPerCallApproval: false, tier: ToolTier.ZERO_READ_ONLY });
    expect(getToolTier("mcp__blender__jump_to_view3d_object_by_name")).toMatchObject({ requiresPerCallApproval: false, tier: ToolTier.ONE_WRITE });
  });

  it("finds a workspace file where Blender on the host can read it", async () => {
    const { hostPathFor } = await import("../tools/model3d.js");
    const env = { SAI_HOST_PROJECT_DIR: "F:\\StarlingAI\\" } as NodeJS.ProcessEnv;
    expect(hostPathFor("/workspace/workspace/users/u1/generated/models/robot.glb", env)).toBe("F:/StarlingAI/workspace/users/u1/generated/models/robot.glb");
    expect(hostPathFor("/elsewhere/robot.glb", env)).toBeNull();
    expect(hostPathFor("/workspace/robot.glb", {} as NodeJS.ProcessEnv)).toBeNull();
  });

  it("imports with fixed code in which only the path varies, and a path cannot leave its string", async () => {
    const { importCode } = await import("../tools/model3d.js");
    const code = importCode('F:/StarlingAI/x"); import os; os.system("calc") #.stl');
    expect(code.split("\n")).toEqual([
      "import bpy",
      'path = "F:/StarlingAI/x\\"); import os; os.system(\\"calc\\") #.stl"',
      "before = {o.name for o in bpy.data.objects}",
      "bpy.ops.wm.stl_import(filepath=path)",
      "result = {'imported': sorted({o.name for o in bpy.data.objects} - before)}",
    ]);
    expect(importCode("F:/m/robot.glb")).toContain("bpy.ops.import_scene.gltf(filepath=path)");
    expect(() => importCode("F:/m/robot.blend")).toThrow(/not \.blend/);
  });

  it("hands the open Blender the model's host path through the connected server's execute tool", async () => {
    await import("../tools/model3d.js");
    const { registerTool, getTool, unregisterTool } = await import("../tools/registry.js");
    const workspace = mkdtempSync(join(tmpdir(), "starlingai-open-in-blender-"));
    mkdirSync(join(workspace, "generated", "models"), { recursive: true });
    writeFileSync(join(workspace, "generated", "models", "robot.glb"), Buffer.from("glTF"));
    const call = () => getTool("model3d_open_in_blender")!.execute({ path: "generated/models/robot.glb" }, { sessionId: "desk", workspacePath: workspace } as never);

    expect((await call()).error).toMatch(/not connected/);

    const codes: string[] = [];
    registerTool({
      name: "mcp__blender__execute_blender_code",
      description: "stand-in",
      parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
      execute: async (args) => {
        codes.push(String(args["code"]));
        return { success: true, output: '{"status": "ok", "result": {"imported": ["robot_mesh"]}}' };
      },
    });
    const project = join(workspace, "..");
    process.env["SAI_HOST_PROJECT_DIR"] = "F:/Project";
    process.env["SAI_CONTAINER_PROJECT_DIR"] = project;
    try {
      const opened = await call();
      expect(opened.error ?? "").toBe("");
      expect(opened.success).toBe(true);
      expect(opened.output).toBe('Opened generated/models/robot.glb in the user\'s Blender: "robot_mesh".');
      const relative = workspace.slice(project.length + 1).split(/[\\/]/).join("/");
      expect(codes[0]).toContain(`path = "F:/Project/${relative}/generated/models/robot.glb"`);
    } finally {
      unregisterTool("mcp__blender__execute_blender_code");
      delete process.env["SAI_HOST_PROJECT_DIR"];
      delete process.env["SAI_CONTAINER_PROJECT_DIR"];
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("is connected as an MCP server only when SAI_BLENDER_DESKTOP is on", async () => {
    const dir = mkdtempSync(join(tmpdir(), "starlingai-blender-desktop-"));
    const path = join(dir, "starlingai.json");
    writeFileSync(path, JSON.stringify({ workspacePath: dir }), "utf8");
    const loader = await import("../config/loader.js");
    const before = process.env["SAI_CONFIG_PATH"];
    process.env["SAI_CONFIG_PATH"] = path;
    try {
      loader.resetConfigForTests();
      expect(loader.getConfig().mcp.servers["blender"]).toBeUndefined();
      process.env["SAI_BLENDER_DESKTOP"] = "1";
      loader.resetConfigForTests();
      expect(loader.getConfig().mcp.servers["blender"]).toMatchObject({
        transport: "docker",
        image: "starlingai/blender-mcp:dev",
        network: "bridge",
        env: { BLENDER_MCP_HOST: "host.docker.internal", BLENDER_MCP_PORT: "9876" },
      });
    } finally {
      delete process.env["SAI_BLENDER_DESKTOP"];
      process.env["SAI_CONFIG_PATH"] = before;
      loader.resetConfigForTests();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
