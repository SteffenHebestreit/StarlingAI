/**
 * 3D models after they are made: model3d_check reports on one, model3d_process repairs, sizes
 * and exports it (STL and 3MF for a 3D printer's slicer, GLB, FBX, USDZ, OBJ, PLY) and renders a
 * preview. Both run on the headless Blender worker (docker/blender-worker), which takes only its
 * own fixed operations with checked values: the agent sets numbers, it never writes Blender code.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, extname } from "node:path";
import { childLogger } from "../logger.js";
import {
  BlenderWorkerError,
  blenderEndpoint,
  runBlenderJob,
  type BlenderJobSpec,
  type BlenderMeshReport,
} from "../multimodal/blender-client.js";
import "../guardrails/desktop-blender.js";
import { publishImageArtifact, readWorkspaceBinaryFile } from "./multimodal.js";
import { getTool, registerTool, type ToolContext, type ToolResult } from "./registry.js";
import { resolveWorkspaceWritePath } from "./workspace-path.js";

const log = childLogger("tools:model3d");

const MODEL_INPUTS = [".glb", ".gltf", ".stl", ".obj", ".ply", ".fbx"];
export const MODEL3D_EXPORTS = ["3mf", "stl", "glb", "obj", "fbx", "usdz", "ply"] as const;
const PRINT_EXPORTS = new Set(["3mf", "stl"]);
const MAX_MODEL_BYTES = 300 * 1024 * 1024;
const NOT_CONFIGURED = "The Blender worker is not set up (multimodal.blender.baseUrl is empty; `sai start --blender` runs it).";
/** An FDM printer with a 0.4 mm nozzle lays walls of about two lines. */
const THIN_WALL_MM = 0.8;

function fail(error: string, extra: Partial<ToolResult> = {}): ToolResult {
  return { success: false, output: "", error, ...extra };
}

function positive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** A model the agent names by where it is, the place a write puts it, or the folders tools save in. */
async function readModel(path: string, ctx: ToolContext) {
  const names = [
    () => path,
    () => resolveWorkspaceWritePath(path, ctx.workspacePath).relativePath,
    () => resolveWorkspaceWritePath(`comfyui/${path}`, ctx.workspacePath).relativePath,
    () => resolveWorkspaceWritePath(`models/${path}`, ctx.workspacePath).relativePath,
  ];
  for (const [index, name] of names.entries()) {
    try {
      return await readWorkspaceBinaryFile(name(), ctx.workspacePath, index === names.length - 1 ? ctx.sessionId : undefined);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
  }
  return null;
}

function round(value: number, digits = 1): string {
  return Number(value.toFixed(digits)).toLocaleString("en-US");
}

/** A mesh report as the agent reads it, with what a slicer would trip over said first. */
export function describeMesh(report: BlenderMeshReport): string[] {
  const mm = report.units === "mm";
  const unit = mm ? " mm" : ` ${report.units}`;
  const { width, depth, height } = report.size;
  const lines = [
    `Size: ${round(width)} × ${round(depth)} × ${round(height)}${unit} (width × depth × height); ${report.triangles.toLocaleString("en-US")} triangles${report.has_texture ? ", textured" : ""}.`,
    report.watertight
      ? `Watertight: yes${report.volume !== null && mm ? `; volume ${round(report.volume / 1000, 1)} cm³ (about ${round((report.volume / 1000) * 1.24, 0)} g of PLA when printed solid)` : ""}.`
      : `Watertight: NO, ${report.open_edges.toLocaleString("en-US")} open and ${report.non_manifold_edges.toLocaleString("en-US")} non-manifold edges: a slicer may refuse it or print it wrong (watertight: true closes it).`,
  ];
  if (report.separate_parts > 1) lines.push(`${report.separate_parts} separate pieces.`);
  const wall = report.wall_thickness;
  if (wall && mm) {
    lines.push(wall.p5 < THIN_WALL_MM
      ? `Thin walls: 5% of the sampled walls are under ${round(wall.p5, 2)} mm (thinnest ${round(wall.thinnest, 2)} mm); a 0.4 mm FDM nozzle needs about ${THIN_WALL_MM} mm: print it larger or accept that those parts may fail.`
      : `Walls: thinnest sampled ${round(wall.thinnest, 2)} mm, median ${round(wall.median, 1)} mm.`);
  }
  if (report.overhang_share > 0.15) {
    lines.push(`About ${Math.round(report.overhang_share * 100)}% of the surface hangs over by more than 45°: print with supports.`);
  }
  if (mm) {
    const footprint = Math.max(width * depth, 1e-6);
    lines.push(report.flat_base_area < footprint * 0.02
      ? `Stands on ${round(report.flat_base_area, 0)} mm² only: flat_base_mm cuts a flat bottom, or print with a brim.`
      : `Flat base: ${round(report.flat_base_area, 0)} mm².`);
  }
  return lines;
}

function failFrom(error: unknown, what: string): ToolResult {
  if (error instanceof BlenderWorkerError) return fail(`${what}: ${error.message}`, error.status === 400 ? { rejectedBeforeEffect: true } : {});
  log.error({ err: error }, `${what} failed`);
  return fail(`${what} failed: ${error instanceof Error ? error.message : String(error)}`);
}

async function loadInput(args: Record<string, unknown>, ctx: ToolContext) {
  const path = typeof args["path"] === "string" ? args["path"].trim() : "";
  if (!path) return fail("path is required: the workspace model file", { rejectedBeforeEffect: true });
  if (!MODEL_INPUTS.includes(extname(path).toLowerCase())) {
    return fail(`path takes a ${MODEL_INPUTS.join(", ")} file`, { rejectedBeforeEffect: true });
  }
  const file = await readModel(path, ctx);
  if (!file) return fail(`there is no model ${path} in the workspace; comfyui_run saves models under generated/comfyui/ and names each one in its answer`, { rejectedBeforeEffect: true });
  if (file.bytes.byteLength > MAX_MODEL_BYTES) return fail(`${file.relativePath} is larger than ${MAX_MODEL_BYTES / (1024 * 1024)} MB`, { rejectedBeforeEffect: true });
  return file;
}

registerTool({
  name: "model3d_check",
  description:
    "Report on a 3D model in the workspace (.glb .gltf .stl .obj .ply .fbx): size, triangles, whether it is watertight"
    + " (one closed shell, which a 3D printer needs), separate pieces, wall thickness, overhangs and how it stands. Changes nothing.",
  parameters: {
    type: "object",
    properties: { path: { type: "string", description: "Workspace path of the model, e.g. generated/comfyui/robot.glb" } },
    required: ["path"],
  },
  execute: async (args, ctx) => {
    const endpoint = blenderEndpoint();
    if (!endpoint) return fail(NOT_CONFIGURED, { rejectedBeforeEffect: true });
    const file = await loadInput(args, ctx);
    if ("success" in file) return file;
    try {
      const { report } = await runBlenderJob(endpoint, { bytes: file.bytes, filename: file.filename }, { check_only: true });
      return {
        success: true,
        output: [`${file.relativePath}:`, ...describeMesh(report.before)].join("\n"),
        metadata: { path: file.relativePath, report: report.before },
      };
    } catch (error) {
      return failFrom(error, "Checking the model");
    }
  },
});

registerTool({
  name: "model3d_process",
  description:
    "Prepare a 3D model in the workspace and export it: for a 3D printer as 3MF or STL (what slicers open), and as GLB, FBX,"
    + " USDZ, OBJ or PLY. A print export needs the print size in millimetres (height_mm, width_mm, depth_mm or max_mm) and"
    + " makes the model one closed shell (watertight) on its own. It also repairs the mesh, can turn it (rotate_*_deg), cut a"
    + " flat base, lower the triangle count or rebuild it as quads, and renders a preview. The answer reports size,"
    + " watertightness, wall thickness and overhangs of the result.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Workspace path of the model, e.g. generated/comfyui/robot.glb" },
      exports: {
        type: "array",
        items: { type: "string", enum: [...MODEL3D_EXPORTS] },
        description: "Formats to write: 3mf and stl for printing (3mf keeps the size for the slicer), glb, fbx, usdz, obj (a zip with its textures), ply",
      },
      height_mm: { type: "number", description: "Scale so the model is this tall (one size setting only)" },
      width_mm: { type: "number", description: "Scale so the model is this wide" },
      depth_mm: { type: "number", description: "Scale so the model is this deep" },
      max_mm: { type: "number", description: "Scale so its longest side is this long" },
      rotate_x_deg: { type: "number", description: "Turn it around the x axis first, e.g. 90 to stand a lying model up" },
      rotate_y_deg: { type: "number" },
      rotate_z_deg: { type: "number" },
      watertight: { type: "boolean", description: "Rebuild the surface as one closed shell (default: true for 3mf/stl, else false); drops the texture" },
      detail_mm: { type: "number", description: "Smallest detail the watertight shell keeps (voxel size); default from the size" },
      flat_base_mm: { type: "number", description: "Cut this much off the bottom so it stands on a flat face" },
      max_triangles: { type: "number", description: "Lower the triangle count to at most this (keeps the texture)" },
      quad_faces: { type: "number", description: "Rebuild as quads with about this many faces, for editing or rigging (drops the texture)" },
      previews: { type: "boolean", description: "Render front, side, top and three-quarter views into one picture (default true)" },
      output_name: { type: "string", description: "Base name of the saved files" },
    },
    required: ["path", "exports"],
  },
  execute: async (args, ctx) => {
    const endpoint = blenderEndpoint();
    if (!endpoint) return fail(NOT_CONFIGURED, { rejectedBeforeEffect: true });
    const exports = Array.isArray(args["exports"]) ? [...new Set(args["exports"].map(String))] : [];
    if (exports.length === 0) return fail("exports is required: at least one format", { rejectedBeforeEffect: true });
    const bad = exports.filter((kind) => !(MODEL3D_EXPORTS as readonly string[]).includes(kind));
    if (bad.length) return fail(`exports takes ${MODEL3D_EXPORTS.join(", ")}, not ${bad.join(", ")}`, { rejectedBeforeEffect: true });
    const sizes = (["height", "width", "depth", "max"] as const)
      .map((axis) => ({ axis, mm: positive(args[`${axis}_mm`]) }))
      .filter((entry): entry is { axis: "height" | "width" | "depth" | "max"; mm: number } => entry.mm !== undefined);
    if (sizes.length > 1) return fail("give one size: height_mm, width_mm, depth_mm or max_mm", { rejectedBeforeEffect: true });
    if (sizes.length === 0 && exports.some((kind) => PRINT_EXPORTS.has(kind))) {
      return fail("a 3mf or stl export needs the print size: height_mm, width_mm, depth_mm or max_mm (in millimetres). Use the size the user named; if they named none, max_mm 100, and say so (a slicer can scale it)", { rejectedBeforeEffect: true });
    }
    const file = await loadInput(args, ctx);
    if ("success" in file) return file;
    const rawName = typeof args["output_name"] === "string" ? args["output_name"] : basename(file.filename, extname(file.filename));
    const name = rawName.replace(/\.[a-z0-9]+$/i, "").replace(/[^\w.-]+/g, "_").replace(/^[._-]+|[._-]+$/g, "").slice(0, 60) || "model";
    const rotation = { x: Number(args["rotate_x_deg"] ?? 0) || 0, y: Number(args["rotate_y_deg"] ?? 0) || 0, z: Number(args["rotate_z_deg"] ?? 0) || 0 };
    const spec: BlenderJobSpec = {
      name,
      exports,
      previews: args["previews"] !== false,
      ...(sizes[0] ? { size: sizes[0] } : {}),
      ...(rotation.x || rotation.y || rotation.z ? { rotate: rotation } : {}),
      ...(typeof args["watertight"] === "boolean" ? { watertight: args["watertight"] } : {}),
      ...(positive(args["detail_mm"]) ? { detail_mm: positive(args["detail_mm"]) } : {}),
      ...(positive(args["flat_base_mm"]) ? { flat_base_mm: positive(args["flat_base_mm"]) } : {}),
      ...(positive(args["max_triangles"]) ? { max_triangles: Math.round(positive(args["max_triangles"])!) } : {}),
      ...(positive(args["quad_faces"]) ? { quad_faces: Math.round(positive(args["quad_faces"])!) } : {}),
    };
    const started = Date.now();
    try {
      const { report, files } = await runBlenderJob(endpoint, { bytes: file.bytes, filename: file.filename }, spec);
      const saved: Array<Record<string, unknown>> = [];
      for (const item of files) {
        const target = item.name === report.preview ? `models/${name}_preview.png` : `models/${item.name}`;
        const { resolved, relativePath } = resolveWorkspaceWritePath(target, ctx.workspacePath);
        await mkdir(dirname(resolved), { recursive: true });
        await writeFile(resolved, item.bytes);
        saved.push({ outputPath: relativePath, filename: basename(relativePath), contentType: item.contentType, bytes: item.bytes.byteLength });
      }
      const preview = saved.find((entry) => String(entry["contentType"]).startsWith("image/"));
      if (preview) await publishImageArtifact(ctx.sessionId, String(preview["outputPath"]));
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      const lines = [
        `Processed ${file.relativePath} in ${seconds} s: ${report.steps.join("; ") || "no changes"}.`,
        ...(report.after ? describeMesh(report.after) : []),
        `Saved: ${saved.map((entry) => `${String(entry["outputPath"])} (${(Number(entry["bytes"]) / (1024 * 1024)).toFixed(1)} MB)`).join(", ")}.`,
        ...(exports.some((kind) => PRINT_EXPORTS.has(kind)) ? ["3MF and STL open in any slicer (PrusaSlicer, Bambu Studio, OrcaSlicer, Cura) at this size, in millimetres."] : []),
      ];
      const [first, ...rest] = saved;
      return {
        success: true,
        output: lines.join("\n"),
        metadata: {
          ...(first ?? {}),
          ...(rest.length ? { artifacts: rest } : {}),
          report: report.after ?? report.before,
          elapsedMs: Date.now() - started,
          files: saved.length,
        },
      };
    } catch (error) {
      return failFrom(error, "Processing the model");
    }
  },
});

// ── The Blender someone has open on this computer ─────────────────────────────────────────────

const DESKTOP_NOT_CONNECTED =
  "The Blender on this computer is not connected: start Blender with the MCP add-on running (Blender Lab extension) and"
  + " StarlingAI with SAI_BLENDER_DESKTOP=1 in .env. The image it needs is built once with"
  + " `docker compose --profile blender build blender-mcp`.";
const DESKTOP_FORMATS: Record<string, string> = {
  ".glb": "bpy.ops.import_scene.gltf(filepath=path)",
  ".gltf": "bpy.ops.import_scene.gltf(filepath=path)",
  ".stl": "bpy.ops.wm.stl_import(filepath=path)",
  ".obj": "bpy.ops.wm.obj_import(filepath=path)",
  ".ply": "bpy.ops.wm.ply_import(filepath=path)",
  ".fbx": "(bpy.ops.wm.fbx_import if hasattr(bpy.ops.wm, 'fbx_import') else bpy.ops.import_scene.fbx)(filepath=path)",
  ".usdz": "bpy.ops.wm.usd_import(filepath=path)",
};

/**
 * Where a workspace file is on the computer Blender runs on: the gateway sees the project folder
 * at /workspace (docker-compose.yml), `sai start` passes where that folder is on the host.
 */
export function hostPathFor(containerPath: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const host = env["SAI_HOST_PROJECT_DIR"]?.trim();
  const mount = (env["SAI_CONTAINER_PROJECT_DIR"]?.trim() || "/workspace").replace(/\\/g, "/").replace(/\/+$/, "");
  const path = containerPath.replace(/\\/g, "/");
  if (!host || !path.startsWith(`${mount}/`)) return null;
  return `${host.replace(/\\/g, "/").replace(/\/+$/, "")}/${path.slice(mount.length + 1)}`;
}

/** The fixed code that imports one file into the open scene; only the path varies, as a JSON string. */
export function importCode(hostPath: string): string {
  const extension = extname(hostPath).toLowerCase();
  const call = DESKTOP_FORMATS[extension];
  if (!call) throw new Error(`Blender opens ${Object.keys(DESKTOP_FORMATS).join(", ")} here, not ${extension}`);
  return [
    "import bpy",
    `path = ${JSON.stringify(hostPath)}`,
    "before = {o.name for o in bpy.data.objects}",
    call,
    "result = {'imported': sorted({o.name for o in bpy.data.objects} - before)}",
  ].join("\n");
}

registerTool({
  name: "model3d_open_in_blender",
  description:
    "Open a 3D model from the workspace (.glb .gltf .stl .obj .ply .fbx .usdz) in the Blender the user has open on this"
    + " computer: it is imported into their current scene. Needs their Blender running with the MCP add-on.",
  parameters: {
    type: "object",
    properties: { path: { type: "string", description: "Workspace path of the model, e.g. generated/models/robot.3mf's GLB or STL" } },
    required: ["path"],
  },
  execute: async (args, ctx) => {
    const bridge = getTool("mcp__blender__execute_blender_code");
    if (!bridge) return fail(DESKTOP_NOT_CONNECTED, { rejectedBeforeEffect: true });
    const path = typeof args["path"] === "string" ? args["path"].trim() : "";
    if (!DESKTOP_FORMATS[extname(path).toLowerCase()]) {
      return fail(`path takes a ${Object.keys(DESKTOP_FORMATS).join(", ")} file`, { rejectedBeforeEffect: true });
    }
    const file = await readModel(path, ctx);
    if (!file) return fail(`there is no model ${path} in the workspace`, { rejectedBeforeEffect: true });
    const host = hostPathFor(file.resolvedPath);
    if (!host) return fail("The workspace's place on this computer is unknown (SAI_HOST_PROJECT_DIR; `sai start` sets it).", { rejectedBeforeEffect: true });
    // The code is this tool's own, not the model's: called directly, not through the approval
    // that execute_blender_code asks for when an agent writes the code itself.
    const answer = await bridge.execute({ code: importCode(host) }, ctx);
    if (!answer.success) return fail(`Blender did not open it: ${answer.error ?? answer.output}`);
    const imported = /"imported":\s*\[([^\]]*)\]/.exec(answer.output)?.[1]?.replace(/\s+/g, " ").trim();
    if (/"status":\s*"error"/.test(answer.output)) return fail(`Blender did not open it: ${answer.output.slice(0, 600)}`);
    return {
      success: true,
      output: `Opened ${file.relativePath} in the user's Blender${imported ? `: ${imported}` : ""}.`,
      metadata: { path: file.relativePath, hostPath: host },
    };
  },
});
