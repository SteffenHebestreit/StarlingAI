# Blender: 3D models after they are made

A model from ComfyUI (docs/comfyui.md, "3D models") is a textured GLB at whatever scale the
generator chose. Before it can go to a 3D printer or another 3D program it needs repairing, a
real size and the right file format. Two parts of StarlingAI do this:

- **The Blender worker** (`docker/blender-worker`, tools `model3d_check` and `model3d_process`):
  a headless Blender 5.3 that repairs, sizes and exports models and renders previews. It runs
  only its own fixed operations, with values it checks, never code from a request.
- **The Blender on your own computer** (`docker/blender-mcp`, tools `mcp__blender__*` and
  `model3d_open_in_blender`): the Blender Foundation's MCP server connects to the Blender you
  have open, so an agent can put a model into your scene, read what is open, and run Python you
  approve first.

`image_creator` holds the tools. `model3d_check` and `model3d_process` can also be granted to
temporary agents.

## Turning it on

| | How | Needs |
|---|---|---|
| Worker | `pnpm sai start --blender` (or `--all`), or `SAI_ENABLE_BLENDER=1` in `.env` | CPU only, about 2.2 GB of image |
| Your Blender | `SAI_BLENDER_DESKTOP=1` in `.env`, then start StarlingAI | Blender 5.1 or later with the MCP add-on from the Blender Lab extensions repository (`https://lab.blender.org/`), running, listening on port 9876 |

`sai start` passes the worker's address (`SAI_BLENDER_URL`) and the project folder's place on
this computer (`SAI_HOST_PROJECT_DIR`) to the gateway. Without the worker the `model3d_*` tools
are off, and without `SAI_BLENDER_DESKTOP` no `mcp__blender__*` tool exists. The MCP server that
reaches your Blender runs from an image built on this computer, which the gateway never
downloads: the start builds it when `SAI_BLENDER_DESKTOP` is on, `pnpm sai start` when it is
missing or with `--build`, the one-click launchers each time.

## The worker

`model3d_process` takes a workspace model (`.glb .gltf .stl .obj .ply .fbx`) and the formats to
write:

| Format | For |
|---|---|
| `3mf` | A 3D printer's slicer (PrusaSlicer, Bambu Studio, OrcaSlicer, Cura). It keeps the size in millimetres. |
| `stl` | Every slicer. It stores bare numbers, which slicers read as millimetres. |
| `glb` | The web, AR and the chat's viewer, in metres. |
| `fbx` | Game engines and DCC programs, with the textures embedded. |
| `usdz` | Apple's AR Quick Look. |
| `obj` | A zip of the OBJ, its material file and its textures. |
| `ply` | Point and mesh tools. |

What it can do, in this order:

1. **Repair**, always: merges duplicate points, drops loose ones, fills small holes and points the normals outwards.
2. **Turn** the model (`rotate_x_deg` and the y and z versions).
3. **Size** it to `height_mm`, `width_mm`, `depth_mm` or `max_mm`. A print export needs a size. Without one, the agent uses 100 mm on the longest side and says so.
4. **Watertight:** one closed shell. On by default for 3MF and STL. A model that is already closed and in one piece after the repair is kept as it is, so a 12-triangle cube stays a 684-byte STL. An open or split one, or any model when `detail_mm` is given, is rebuilt by a voxel remesh, and the loose crumbs it leaves are removed. The rebuild drops the texture, which a print does not have anyway.
5. **Flat base** (`flat_base_mm`): cuts the bottom off so the model stands on a flat face.
6. **Reduce** to `max_triangles` (keeps the texture). Print exports are held to 600,000 triangles by default.
7. **Quads** (`quad_faces`): rebuilt with QuadriFlow for editing or rigging; the texture goes.

It also renders a preview: front, side, top and three-quarter views in one picture, with Cycles on the CPU.

The answer reports the result:

- size and triangle count;
- whether the model is watertight, with its volume and about how many grams of PLA it takes when printed solid;
- separate pieces;
- wall thickness, sampled with rays from the surface inwards. Walls under 0.8 mm get a warning, since an FDM nozzle of 0.4 mm lays two lines;
- the share of the surface overhanging by more than 45°, above 15% a hint to use supports;
- the flat area the model stands on.

`model3d_check` gives the same report for a model without changing it. For the analysis it welds the points a GLB splits along texture seams, which would otherwise count as holes.

STL and 3MF open in the chat's 3D viewer too, standing upright in matte grey.

### Measured (toy robot, 700k triangles in, Core i7-13700K, 24 threads for Docker)

- Repair, 120 mm, watertight rebuild at 0.2 mm (`detail_mm`), 1 mm flat base, 3MF + STL, preview: 32 s. The result: 600,000 triangles, one piece, 63.7 cm³, thinnest sampled wall 0.15 mm (one spot; 5% under 2.9 mm), STL 30 MB, 3MF 7.5 MB.
- The same without `detail_mm`: the generated model is closed after the repair, so it keeps its own geometry. 1 mm flat base and 3MF: 28 s, still one closed piece of 63.7 cm³.
- A closed 20 mm cube scaled to 40 mm, 3MF + STL: 2.8 s, 12 triangles, an STL of 684 bytes and a volume of 63,998.5 mm³ (40³ = 64,000).
- Reduce to 100,000 triangles with the texture, then GLB, FBX, USDZ, OBJ and PLY: 17 s.
- QuadriFlow to 8,000 quads: 18 s.

### Safety

- **Its own container:** each job runs in a fresh Blender process with factory settings, so no add-ons or startup scripts of a user run.
- **Its own folder:** each job uses a folder on a tmpfs that is gone afterwards.
- **No network:** only `starlingai-internal`.
- **Read-only:** the container's file system is read-only, and memory is held to 8 GB.
- **Fixed operations only:** the request carries numbers and format names, and `server.py` checks each one. Unknown settings, other file types and names that are no plain file name are refused.

## The Blender on your own computer

The Blender Foundation's MCP server (pinned to v1.0.3) runs in its own small container. The gateway starts it per session, as it does the Playwright server. It reaches the add-on's socket through `host.docker.internal:9876`.

The server is used over stdio only. Its HTTP mode has no login, no DNS-rebinding protection and allows every CORS origin, so any web page you visited could drive your Blender with it.

`image_creator` gets:

| Tool | What | Approval |
|---|---|---|
| `model3d_open_in_blender` | Imports a workspace model into your open scene. The code is the tool's own; only the file path varies, embedded as a string literal. | no |
| `mcp__blender__get_objects_summary`, `…get_object_detail_summary`, `…get_screenshot_of_window_as_image` | Read what is open | no |
| `mcp__blender__search_api_docs` | Blender's Python API documentation | no |
| `mcp__blender__execute_blender_code` | Any Python in your Blender | **every time** |

The window screenshot is saved as a picture in the workspace (`generated/mcp/`). The answer names the file, `analyze_image` tells the agent what it shows, and the chat shows it too. This holds for every MCP server that answers with a picture. A screenshot of the browser is written only after the check of the page it shows ([security.md](security.md)). A picture of one flat colour says so in the answer.

The screenshot shows what the window last drew, and a minimized Blender draws nothing. So its screenshot was either empty or an old picture without the model that had just been imported. Before a window or area screenshot the gateway therefore checks that Blender draws (`mcp/blender-window.ts`):

1. It puts a draw handler on every kind of editor the window shows and asks every area to redraw.
2. 0.6 s later it asks whether a handler ran, and takes the handlers off again.
3. If the window drew, the screenshot is taken, and it shows what the last step changed. If not, no screenshot is taken, and the agent asks you to bring the window up.

A Blender behind other windows draws and counts as up. The check costs about 1 s. If it cannot tell (an older add-on), the screenshot is taken as before.

The desktop Blender's tools read a scene that changes, so the agent's loop never answers a repeated call from its cache. A second screenshot is always a new one.

Measured against Blender 5.3 on this computer:

- Importing a 35 MB generated GLB (one mesh, its material, three textures) took 2.5 s. The scene was back as it was after the test removed exactly what the import added.
- `image_creator`, asked to open the model and show it with a screenshot: import, draw check, screenshot, `analyze_image`, 35 s in all. The model was in the screenshot, inside the default cube, which is larger than it.
- The same with Blender minimized: the screenshot was refused, and nothing was left in Blender by the check.

The server's other tools are there too:

- the render tools write a file wherever their path says, so they ask first;
- the other summaries and the view switching do not ask;
- the `*_for_cli` variants need a Blender inside the bridge container, which it does not have.

Your Blender runs code with your rights on your computer. So under login (`auth.enabled`) only an admin account may use any of these tools (`guardrails/desktop-blender.ts`). This is checked before an approval card is shown, so no other account can approve code for itself. Without login there is one person, the owner.
