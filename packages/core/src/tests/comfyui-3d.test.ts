import { describe, expect, it } from "vitest";
import { validateArtifactBytes } from "../agent/artifact-validators.js";
import { applyEditorDrawnWidgetValues, checkGraph, keyInputs, setPrompt, type ApiGraph, type NodeCatalog } from "../multimodal/comfyui-graph.js";
import { outputContentType } from "../tools/comfyui.js";

// The 3D save node as ComfyUI v0.44's /object_info declares it: its viewport input has a type of
// its own (LOAD_3D) that the editor draws, between the file name and the size.
const catalog: NodeCatalog = {
  MeshToFile3D: { input: { required: { mesh: ["MESH", {}] } }, output: ["FILE_3D_GLB"] },
  Save3DAdvanced: {
    output_node: true,
    input: {
      required: {
        model_3d: ["FILE_3D_GLB,FILE_3D_GLTF,FILE_3D", {}],
        filename_prefix: ["STRING", { default: "3d/ComfyUI" }],
        viewport_state: ["LOAD_3D", {}],
        width: ["INT", { default: 1024, min: 1, max: 4096 }],
        height: ["INT", { default: 1024, min: 1, max: 4096 }],
      },
      optional: { model_3d_info: ["LOAD3D_MODEL_INFO", {}], camera_info: ["LOAD3D_CAMERA", {}] },
    },
    input_order: { required: ["model_3d", "filename_prefix", "viewport_state", "width", "height"], optional: ["model_3d_info", "camera_info"] },
    output: ["FILE_3D", "LOAD3D_MODEL_INFO", "LOAD3D_CAMERA", "INT", "INT"],
  },
  KSampler: {
    input: { required: { seed: ["INT", { default: 0, control_after_generate: true }], steps: ["INT", { default: 20 }], extra: ["LOAD_3D", {}] } },
    output: ["LATENT"],
  },
};

// What the workflow-to-API converter made of the official Pixal3D template's save node: it
// counted only the plain widget types, so the values after the viewport moved up one place.
const converted = (): ApiGraph => ({
  "285": { class_type: "MeshToFile3D", inputs: { mesh: ["4", 0] } },
  "322": { class_type: "Save3DAdvanced", inputs: { model_3d: ["285", 0], filename_prefix: "3d/ComfyUI", width: "", height: 1024 } },
});

const editor = (widgets: unknown[], extraNodes: unknown[] = []) => ({
  nodes: [
    {
      id: 322,
      type: "Save3DAdvanced",
      inputs: [
        { name: "model_3d", link: 1295 },
        { name: "model_3d_info", link: null },
        { name: "camera_info", link: null },
      ],
      widgets_values: widgets,
    },
    ...extraNodes,
  ],
});

describe("a 3D save node from an editor workflow", () => {
  it("gets its viewport, width and height back where the converter shifted them, and then passes the check", () => {
    const graph = converted();
    expect(checkGraph(graph, catalog).errors.join("\n")).toMatch(/viewport_state/);

    const fixed = applyEditorDrawnWidgetValues(editor(["3d/ComfyUI", "", 1024, 1024]), graph, catalog);

    expect(graph["322"]!.inputs).toEqual({ model_3d: ["285", 0], filename_prefix: "3d/ComfyUI", viewport_state: {}, width: 1024, height: 1024 });
    expect(fixed).toEqual(["322.viewport_state", "322.width"]);
    expect(checkGraph(graph, catalog).errors.filter((error) => error.includes("322"))).toEqual([]);
  });

  it("keeps a viewport the editor saved as an object", () => {
    const graph = converted();
    const state = { camera_info: { position: [1, 2, 3] } };
    applyEditorDrawnWidgetValues(editor(["models/robot", state, 640, 480]), graph, catalog);
    expect(graph["322"]!.inputs).toMatchObject({ filename_prefix: "models/robot", viewport_state: state, width: 640, height: 480 });
  });

  it("leaves a node alone when the editor's values do not line up with its inputs", () => {
    const graph = converted();
    expect(applyEditorDrawnWidgetValues(editor(["3d/ComfyUI", 1024, 1024]), graph, catalog)).toEqual([]);
    expect(graph["322"]!.inputs["width"]).toBe("");
  });

  it("counts the editor's control value after a seed", () => {
    const graph: ApiGraph = { "3": { class_type: "KSampler", inputs: { seed: 5, steps: "randomize" } } };
    const workflow = { nodes: [{ id: 3, type: "KSampler", inputs: [], widgets_values: [42, "randomize", 30, {}] }] };
    // seed, its control value, steps, the drawn input: four values for three inputs.
    applyEditorDrawnWidgetValues(workflow, graph, catalog);
    expect(graph["3"]!.inputs).toEqual({ seed: 42, extra: {}, steps: 30 });
  });

  it("reaches a save node inside a subgraph under its joined id", () => {
    const graph: ApiGraph = { "459:322": { class_type: "Save3DAdvanced", inputs: { model_3d: ["459:285", 0], filename_prefix: "3d/ComfyUI", width: "", height: 1024 } } };
    const workflow = {
      nodes: [{ id: 459, type: "sg-1", inputs: [], widgets_values: [] }],
      definitions: { subgraphs: [{ id: "sg-1", nodes: editor(["3d/ComfyUI", "", 1024, 1024]).nodes }] },
    };
    applyEditorDrawnWidgetValues(workflow, graph, catalog);
    expect(graph["459:322"]!.inputs).toMatchObject({ viewport_state: {}, width: 1024, height: 1024 });
  });

  it("still asks for a link where a socket of that type holds a list", () => {
    const graph = converted();
    graph["322"]!.inputs["viewport_state"] = ["nope"];
    graph["322"]!.inputs["width"] = 1024;
    expect(checkGraph(graph, catalog).errors.join("\n")).toMatch(/viewport_state takes a LOAD_3D link/);
  });
});

describe("words for a workflow that starts from a picture", () => {
  it("are refused with the way on: the picture first, then this workflow with it", () => {
    const withUpload: NodeCatalog = {
      ...catalog,
      LoadImage: { input: { required: { image: [["robot.png"], { image_upload: true }] } }, output: ["IMAGE", "MASK"] },
    };
    const graph: ApiGraph = { ...converted(), "122": { class_type: "LoadImage", inputs: { image: "robot.png" } } };
    expect(() => setPrompt(graph, withUpload, "a ceramic teapot")).toThrow(/starts from a picture, not from words\. Make the picture first/);
    // Without a picture input it says only that there is no prompt.
    expect(() => setPrompt(converted(), catalog, "a ceramic teapot")).toThrow(/none of its texts becomes conditioning$/);
  });
});

describe("a workflow that starts from a 3D model", () => {
  // Load 3D (Advanced) as v0.48 declares it: a V3 combo over input/3d with ComfyUI's file upload.
  const withLoader: NodeCatalog = {
    ...catalog,
    Load3DAdvanced: {
      input: { required: { model_file: ["COMBO", { options: ["none", "3d/starlingai/robot.glb"], file_upload: true }], viewport_state: ["LOAD_3D", {}], width: ["INT", { default: 1024 }], height: ["INT", { default: 1024 }] } },
      output: ["FILE_3D", "LOAD3D_MODEL_INFO", "LOAD3D_CAMERA", "INT", "INT"],
    },
  };
  const graph = (file: string): ApiGraph => ({
    "4": { class_type: "Load3DAdvanced", inputs: { model_file: file, viewport_state: {}, width: 1024, height: 1024 } },
    "322": { class_type: "Save3DAdvanced", inputs: { model_3d: ["4", 0], filename_prefix: "3d/ComfyUI", viewport_state: {}, width: 1024, height: 1024 } },
  });

  it("names where its model goes, and how a workspace model gets there", () => {
    expect(keyInputs(graph("3d/starlingai/robot.glb"), withLoader)).toContain("3D models (comfyui_run models): 4.model_file");
    expect(checkGraph(graph("teapot.glb"), withLoader).errors.join(" | ")).toMatch(/node 4 \(Load3DAdvanced\)\.model_file: .*send a workspace 3D model to it with comfyui_run's models/);
  });
});

describe("a saved 3D file", () => {
  it("is typed by its name when ComfyUI serves it as octet-stream, and keeps a real type it was given", () => {
    expect(outputContentType("robot_00001_.glb", "application/octet-stream")).toBe("model/gltf-binary");
    expect(outputContentType("robot.gltf", "")).toBe("model/gltf+json");
    expect(outputContentType("robot.glb", "model/gltf-binary")).toBe("model/gltf-binary");
    expect(outputContentType("picture.png", "image/png")).toBe("image/png");
    expect(outputContentType("picture.bin", "application/octet-stream")).toBe("application/octet-stream");
  });

  const glb = (json: object, declaredExtra = 0): Uint8Array => {
    let text = JSON.stringify(json);
    while (text.length % 4) text += " ";
    const chunk = Buffer.from(text, "utf8");
    const header = Buffer.alloc(20);
    header.write("glTF", 0, "latin1");
    header.writeUInt32LE(2, 4);
    header.writeUInt32LE(20 + chunk.length + declaredExtra, 8);
    header.writeUInt32LE(chunk.length, 12);
    header.write("JSON", 16, "latin1");
    return new Uint8Array(Buffer.concat([header, chunk]));
  };

  it("passes the artifact check as a GLB with a mesh, and fails cut short, empty or not a GLB", async () => {
    const model = { asset: { version: "2.0" }, meshes: [{ primitives: [] }] };
    expect(await validateArtifactBytes("generated/comfyui/robot.glb", glb(model))).toMatchObject({ status: "pass", probe: "model_structure" });
    expect((await validateArtifactBytes("robot.glb", glb(model, 4096))).detail).toMatch(/cut short/);
    expect((await validateArtifactBytes("robot.glb", glb({ asset: { version: "2.0" } }))).detail).toMatch(/no mesh/);
    expect((await validateArtifactBytes("robot.glb", new Uint8Array(Buffer.from("PK\u0003\u0004not a model at all")))).detail).toMatch(/not a GLB/);
  });
});
