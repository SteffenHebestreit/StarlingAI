# ComfyUI workflows

The swarm can build, change, run and export [ComfyUI](https://github.com/Comfy-Org/ComfyUI) node workflows. ComfyUI runs as its own container on an NVIDIA GPU. Three tools drive it, and a person can open the same workflows in ComfyUI's editor and keep working there.

This sits beside `generate_image`, which renders one picture on the configured image backend. Use ComfyUI for what one render cannot do: upscaling, LoRAs, edits with several reference images, chains of steps, and any workflow you want to keep and edit.

## Turning it on

```bash
node scripts/sai.mjs start --comfyui      # or SAI_ENABLE_COMFYUI=1 in .env
```

`--all` includes ComfyUI only on a machine with an NVIDIA GPU (detected with `nvidia-smi`, or forced with `SAI_GPU=1`). Without a GPU it starts on the CPU, which works but is far too slow for real use.

Starting it also hands the gateway its address. `SAI_COMFYUI_URL` (default `http://comfyui:8188`) fills `multimodal.comfyui.baseUrl`, and `SAI_COMFYUI_EDITOR_URL` (default `http://localhost:8188`) fills `multimodal.comfyui.editorUrl`. When `baseUrl` is empty the tools say ComfyUI is not set up, and nothing else changes. To use a ComfyUI that runs elsewhere, set `multimodal.comfyui.baseUrl` in config instead.

| Setting | Default | Meaning |
|---|---|---|
| `multimodal.comfyui.baseUrl` | `""` | Where the gateway reaches ComfyUI's API. Empty turns the tools off. |
| `multimodal.comfyui.editorUrl` | `""` | The address a person's browser opens the editor at. It is given to the user with an exported workflow. |
| `multimodal.comfyui.runTimeoutMs` | `900000` | How long one run may take, from submission to its last file, queue included. |

## The container (`docker/comfyui`)

- ComfyUI is pinned to a release tag (`COMFYUI_REF`, currently `v0.48.0`) and uses PyTorch cu130.
- One custom node is baked in: [workflow-to-api-converter-endpoint](https://github.com/SethRobinson/comfyui-workflow-to-api-converter-endpoint), pinned to a reviewed commit. It turns a workflow saved in the editor into the API format that `/prompt` runs. ComfyUI has no server-side converter of its own. The node is a pure data transform with no file, network or process access.
- Our own workflows ship in `docker/comfyui/starlingai-node`, copied to `custom_nodes/starlingai`. The folder has no nodes. ComfyUI lists the files in its `example_workflows/` at `/workflow_templates`, and the editor shows them among its templates. The tools offer them as `template:<name>` next to the official ones; an official template of the same name wins. Each file says what it is in `extra.template` (title, description, category, models), and its loaders name their files in `properties.models`, which is how the catalogue tells whether it runs here.
- ComfyUI-Manager is not installed, so nothing installs nodes or pulls code at run time.
- The server runs with `--offline`. Paid partner (API) nodes are off, and the editor fetches nothing from the internet.
- The editor is published on the host's loopback only (`127.0.0.1:${SAI_COMFYUI_PORT:-8188}`), because ComfyUI has no login of its own. The gateway reaches it over the internal network.
- Two volumes hold its data: `gc-comfyui-models` for the model files and `gc-comfyui-data` for outputs, inputs and the editor's saved workflows.

### Models

`docker/comfyui/fetch_models.py` downloads the files listed in `docker/comfyui/models.json` at each start. Files already in place are skipped. Each file lands under a temporary name and is renamed only when complete, so ComfyUI never lists half a model. The downloads run in the background, so the server answers at once. A second run, such as one started by hand with `docker exec`, waits until the first has finished.

| Set | Files | Size | Licence |
|---|---|---|---|
| `qwen-image-2.1` | Qwen-Image 2.1 int8 DiT, Qwen3-VL-8B int8 text encoder, VAE (Comfy-Org) | ~17 GB | Qwen licence |
| `flux-3-klein` | FLUX 3 Image Klein int8 distilled DiT + Qwen3-VL-4B int8 (black-forest-labs), FLUX.2 VAE | ~11 GB | FLUX Kommunity License, **gated** |
| `upscale` | Real-ESRGAN x4plus | 67 MB | BSD-3-Clause |
| `3d` | Pixal3D int8 (Comfy-Org), its DINOv3 encoder, the TRELLIS.2 shape and texture VAEs, MoGe and BiRefNet: one picture to a textured 3D model | ~10 GB | MIT |
| `3d-trellis2` | TRELLIS.2 4B int8: the other model behind the same template's switch. Optional: loads only when named | ~5 GB | MIT |
| `3d-multiview` | Pixal3D multi-view int8: front, back, left and right pictures to one model. Optional: loads only when named | ~6 GB | MIT |
| `3d-refine` | Direct3D-V3 int8, its 512 and 1024 stages and their DINOv3 ViT-H encoder: a model and a picture of its front to finer geometry, our template `3d_refine_model_direct3d_v3`. Needs the `3d` set. Optional: loads only when named | ~4.4 GB | MIT; the encoder under the DINOv3 License |

The file names match ComfyUI's official templates, so those templates run unchanged. Direct3D-V3 is the 1.0 release: the 1.1 files in the same repository need ComfyUI code that came after v0.48.0.

- `COMFYUI_MODEL_SETS` picks sets by name, comma separated. Empty means every set not marked optional, `none` means nothing.
- `COMFYUI_FETCH_MODELS=0` turns the download off.
- The gated FLUX files need `HF_TOKEN` from a Hugging Face account that has accepted the model's licence. Without a token they are skipped with a note and the other sets still load.

## The tools

| Tool | Tier | What it does |
|---|---|---|
| `comfyui_catalog` | 0 | Looks up node types (a search, whose best hits show their inputs and outputs, or one type in full), model files (a folder or a word from a file name), the official templates this server can run, and the editor's saved workflows. |
| `comfyui_workflow` | 1 | Creates or changes a workflow kept as an API-format JSON file in the workspace. It starts from a template, an editor workflow or a PNG ComfyUI made, applies `insert` / `add` / `set` / `remove` / `title` operations, and checks the result against the server's nodes and model files. It can also save the workflow to the editor's library (`save_to_editor`) or write an editor-format file (`editor_file`). |
| `comfyui_run` | 1 | Runs a workflow file, `editor:<name>` or `template:<name>`. `set` overrides inputs for this run only, `images` uploads workspace pictures to LoadImage inputs, and `models` uploads workspace 3D models (GLB, glTF, OBJ, FBX, STL) to Load 3D inputs, into the `3d/` folder that Load 3D lists. The input decides where a file goes, so a model named under `images` still lands there. A file an earlier run saved is found by its file name alone. The outputs are saved under `generated/comfyui/`. |

`image_creator` holds all three, and they are grantable to ephemeral agents. `researcher` also holds `comfyui_catalog`. A question about what the server has installed is usually flagged as needing outside facts, and a step on such a turn that names an agent working only from the text it is handed is redirected to `researcher`. The installed models are on the ComfyUI server, so the researcher reads them from there. Because they reach a configured service, an agent holding them runs in-process. `comfyui_run` is never answered from a turn's replay cache, since the workflow file it names can change between two identical calls.

### What happens to a workflow on the way

- **Templates and editor workflows** are converted to the API format by the converter node. The converter leaves out the values typed on a subgraph's own node: the official templates show prompt, seed, steps and model files there. Those values are written into the flattened inner nodes afterwards (`applySubgraphWidgetValues`). There is one value per widget input of the subgraph, and socket inputs have none.
- **Inputs the editor draws itself** are put back too. A 3D save or preview node (`Save3DAdvanced`, `Preview3DAdvanced`) has a required viewport input of its own type (`LOAD_3D`). The editor draws the 3D view there and saves its value between the file name and the size. The converter counts only the plain widget types, so every value after the viewport moved up one place. The official Pixal3D template's save node then got an empty width and no viewport. ComfyUI refused it, and the run saved the texture pictures but never the model. Such a node's values are read again from the editor workflow, but only when their number matches its inputs (`applyEditorDrawnWidgetValues`). A viewport that holds no object becomes `{}`, which is all the node needs when it runs headless.
- **Before a run**, a switch set to a fixed value is replaced by the branch it picks, and nodes no output needs are left out (`runnableGraph`). ComfyUI checks every reachable node, a switched-off branch included. The Qwen-Image 2.1 template keeps a 9 GB prompt enhancer behind a switch that is off, and without this step the whole run was refused for that missing file. A fixed value is a plain true or false, or a link from a constant (ComfyUI's category `utilities/primitive`) holding one: the Pixal3D template sets its three model switches from one "Switch to Trellis2" Boolean. Read as unset, those switches kept the TRELLIS.2 loader, whose file is the optional `3d-trellis2` set, so the catalogue called the template not ready and ComfyUI refused the GLB. A node that computes its boolean is left for ComfyUI to decide. An editor-drawn required input with no saved value, such as ImageCompare's view, gets an empty value.
- **ComfyUI's check is the final word.** A refused part is reported per node and input, together with the closest valid choice (for example the right model file name). When ComfyUI refuses some outputs but runs others (HTTP 200 with `node_errors`), the run fails if nothing that saves a result ran: what came back are previews (ComfyUI's type `temp`), and they are not kept. The 3D template with its GLB save refused ran only its background mask and cropped picture, and kept as the result they were reported to the user as "the 3D model". The failure names the refused nodes and the outputs that did not run. When a result was saved, it carries a note instead.
- **Export to the editor** writes the workflow as it runs, with switches resolved and unused branches left out. The editor resolves no switch, so the full template opened with its switched-off enhancer flagged for a missing model, and Run would have been refused. The export is laid out left to right, with seeds set to `fixed` so that pressing Run reproduces the result. The copy is then read back through the converter and compared with the workflow, and any difference is reported. Checked in a real browser: for the exported Qwen template, what the editor would send on Run is identical to the workflow.
- **Every saved PNG carries its workflow as it ran.** Dragged onto the ComfyUI page, it opens the workflow behind it. The tool's answer gives each PNG's pixel size, which is how an added stage shows that it ran.
- **While a run is in progress** a poll ComfyUI does not answer within 15 s is repeated. A heavy job can starve its HTTP side for minutes, and the job goes on: only the run's own time limit (`runTimeoutMs`) ends the wait.

Node ids change on the way through the editor: flattened subgraph ids such as `459:458` become plain numbers. Operations, links and `set` keys therefore also take a node type or title that only one node has (`"KSampler.steps"`, `["VAEDecode", 0]`), or part of one (`"SaveImage"` for `SaveImageAdvanced`). Each `comfyui_workflow` answer starts with where the prompt, seed, settings, model files and picture inputs of the running nodes are. If an operation names no node, nothing is applied, but a workflow loaded with `start_from` is still saved, so the next call can change it without loading it again.

### Adding a stage to a workflow

A value written as part of exactly one of an input's choices is taken as that choice (`3:2` for `3:2 (Photo)`), and a link to a node that is not there, on an input only one node of the workflow can feed, is taken as the link to that node. Both are named in the answer.

`insert` puts a new node on a connection that exists. `before` names the node that should receive its output (`"KSampler"`, or `"<node>.<input>"` when several inputs fit). Left out, the stage goes in front of the workflow's output, if only one output fits. The old connection then feeds the new node, matched by type, and `inputs` supplies only what else it needs. An upscaler, a LoRA or a filter goes in this way without looking up ids.

`remove` takes a stage out of its chain the way ComfyUI's bypass does: what the stage was given goes on to the inputs it fed, where exactly one of its inputs carries that type. A loader, a decoder or a node blending two pictures leaves its inputs unconnected instead, and the answer names them. An `insert` without `before` in the same call takes the removed stage's place and feeds everything it fed: removing the official upscale template's `ImageScaleBy` and inserting `ImageUpscaleWithModel` keeps both the saved picture and the comparison on the new stage.

A node added by an operation that nothing reads from is reported as not connected, by `comfyui_workflow` and again by `comfyui_run`, because ComfyUI never runs it. Unused nodes a template brought along are not reported: 22 of the 265 official templates have some.

`prompt`, on `comfyui_workflow` and on `comfyui_run`, writes what the picture should show to the place the workflow keeps its prompt, so a template can be run without knowing its node ids: `comfyui_run` with `workflow: "template:image_qwen_image_2_1_t2i"` and `prompt: "a red fox in snow"`. Where a workflow has several prompt texts, the answer lists them and `set` writes the ones meant.

A template renders its authors' example until its prompt is changed. The prompt texts a template arrives with are marked, and while none of the workflow's prompts says anything else, `comfyui_workflow` reports the prompt as unchanged and `comfyui_run` opens its answer with a note naming that text. A prompt here is a text that becomes positive conditioning: of the 265 official templates 189 arrive with one, while the math expressions, patterns and shader code many keep in the same kind of text box are left alone. A `set` that names an input the node type does not have is refused with the node's inputs: ComfyUI would ignore it, and the change would silently go nowhere.

A template whose models are not installed is refused as a starting point, and the answer names templates that run here. `allow_unready: true` starts from it anyway, for a workflow meant to be kept or used once the models are there.

### Sharper patches in `generate_image` edits

An edit of a photo larger than the image engines draw is made at about one megapixel. The regions it changed are then laid back onto the full-size original (`multimodal/image-edit-composite.ts`). When ComfyUI is set up and has a model in `upscale_models`, the changed region alone is enlarged with that model (`multimodal/comfyui-upscale.ts`). Without one, the region is interpolated, which is three to four times softer than the photo around it on a phone picture.

The run uses one input file, `starlingai/edit-patch.png`, and a preview node, so nothing accumulates in ComfyUI's output folder. Runs go one at a time. The upscale is limited to 60 s, and on any failure the edit still comes back with the interpolated patch. The tool output says which way the patch was made.

The patch also gets the grain of the photo around it, measured on both sides of the mask. A picture with no grain gets none.

On this stack's ComfyUI, with the model already loaded, a 640×480 region was upscaled in 2.9 s and a 1000×750 region in 6.2 s. The first run after a start loads the model, and a 320×240 region took 6.2 s. The rebuilt flower edit of a 3072×4096 photo took 1.4 s longer with the model than with interpolation.

### 3D models

ComfyUI 0.34 and later run Pixal3D and TRELLIS.2 natively, with no extra node packs and no CUDA extensions to build. The `3d` model set makes the official template `3d_pixal3d_trellis2_image_to_model` ready: its "Switch to Trellis2" Boolean is off, so it runs Pixal3D, and setting that Boolean to true runs TRELLIS.2 (the `3d-trellis2` set). In one run that template:

1. removes the background;
2. estimates the camera with MoGe;
3. builds shape and texture;
4. remeshes and decimates the result;
5. unwraps UVs, bakes the PBR maps and saves a GLB.

`image_creator` uses it like any other template:

- **From a picture**, the user's upload or one it made, it calls `comfyui_run` with the picture in `images`.
- **From words alone**, it first makes a picture of the object by itself (whole object, plain background, even light), then turns that picture into the model.
- **More than one view:** the `3d-multiview` set makes `3d_pixal3d_multi_views` ready, which takes front, back, left and right pictures.

The saved `.glb` is typed `model/gltf-binary` (ComfyUI serves it as octet-stream). The chat opens it in a 3D viewer: drag to turn, scroll to zoom. The viewer is a three.js canvas that exists only while the preview is open. The artifact check accepts a GLB only with a valid header, the length it declares, a glTF 2.0 JSON chunk and at least one mesh.

**Refining a model's shape.** The `3d-refine` set makes our template `3d_refine_model_direct3d_v3` ready. The image ships it in `starlingai-node/example_workflows`. A 3D model and a picture of its front go in through `comfyui_run`'s `models` and `images`. The same model comes out with finer geometry, but without colours. In one run the template:

1. turns the picture into a normal map with MoGe and takes the outline with BiRefNet;
2. samples the shape in two Direct3D-V3 stages, 512 and 1024;
3. remeshes the result, decimates it to 2 million triangles and gives it smooth normals.

Without those normals, every glTF viewer shades the faces one by one, and a smooth surface shows speckle and contour lines.

The template is made for coarse or low-poly models. A detailed model, such as one from the Pixal3D template, comes back with smoother surfaces and cleaner edges, but its small details (lettering, ornaments) are redrawn rather than kept. It is therefore no step to add after every Pixal3D run. The model also has a 1536 stage, which the official example uses; the template leaves it out (see the numbers below).

The weights are MIT. Hunyuan3D, which ComfyUI also runs, is left out on purpose: its licence excludes the EU, the UK and South Korea.

For a 3D printer or another 3D program the model goes on to the Blender worker (docs/blender.md): print size in millimetres, one closed shell, a flat base, 3MF or STL, FBX, USDZ, OBJ.

### Measured on an RTX 4080 (16 GB), ComfyUI 0.44.0

- Official Qwen-Image 2.1 text-to-image template, 1 MP, 25 steps: 25 s cold (model load included), 12–14 s warm.
- Official Qwen-Image 2.1 image-edit template with two uploaded references: 26–35 s.
- Official Pixal3D template, one 1024×1024 picture to a textured model: 120 s. The whole GPU peaked at 13.8 of 16 GB, with the reranker and the Laya sidecar loaded. The GLB was 55 MB: 700k triangles and three 4096 px PNG maps (base colour, metal/roughness/occlusion, normal), about 27 MB of it textures. Text to picture to model, both through `comfyui_run`, took 166 s + 120 s. The picture step was slow because the 3D weights were downloading at the same time.
- The text-to-image template with a Real-ESRGAN x4 stage inserted, 4096×4096 output: 20 s warm.
- The same at 4992×3328 while the reranker and the Laya sidecar also hold the GPU (15.8 of 16.4 GB in use): 371 s, with no answer to a status poll for over two minutes of it.
- "Mach mit ComfyUI ein Foto von einem roten Fuchs im Schnee und skaliere es danach auf die vierfache Größe", A/B with the local Qwen model, 6 runs per arm: 6 of 6 real 4096×4096 pictures once `image_creator` is told that a picture and its upscaled version are one workflow and one run, against 4 of 6 without. Without it the coordinator's "generate, then upscale separately" sent the agent through a second workflow built from the interpolation template, where both failures happened.
- "Welche Modelle hat ComfyUI gerade installiert?" through the whole swarm, with the local Qwen model as orchestrator: 4 of 5 answered with the server's own file list in 26–40 s. Before `image_creator`'s description opened with ComfyUI and `researcher` held `comfyui_catalog`, it was 0 of 10: the question went to agents that searched a filesystem. The miss left the agent open, and routing picked `computer_use_agent`.
- On ComfyUI 0.48.0, Direct3D-V3 refine of the official low-poly example (60k triangles, with its clay render as the picture): 93 s, the GPU peaking at 12.5 GB. The GLB had 2.0 million triangles and was 46 MB. With the official example's third stage (1536) it took 900 s, just under the run's 15-minute limit, and peaked at 16.0 GB, past the card's memory. Its edges were barely sharper.
- The same template on a Pixal3D model (700k triangles) with the picture it was made from: 46 s, peaking at 10.5 GB. A MoGe normal map and the plain picture as the front view gave about the same shape. The Pixal3D template itself took 126 s on 0.48.0.
- Export round trip (template → editor format → converter → compare), over 127 sampled official templates: 104 come back identical, including every Qwen-Image 2.1 and FLUX 3 Klein template. Most of the rest are video templates. The tool's comparison skips the hidden `codec` input of SaveVideo, and for the remainder its read-back check reports the difference.

## Multi-user

The ComfyUI server, its GPU queue, its output folder and its editor library are shared by every account. Results are copied into each caller's own workspace. Exports go to `starlingai/<account segment>/` in the editor library, and uploaded inputs to the same subfolder of ComfyUI's input folder. The editor itself has no accounts: anyone who can open its page sees every saved workflow.
