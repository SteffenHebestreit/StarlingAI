"""One Blender job: import a 3D model, run the fixed operations a job file asks for, report on the
result and write the exports and a preview. Runs inside Blender, started by server.py as

    blender -b --factory-startup -noaudio --python-exit-code 1 --python ops.py -- job.json

It never runs code from the request: the job file holds only checked values (server.py validates
them). Units: after a size is set, one Blender unit is one millimetre, which is what STL and 3MF
mean by their numbers; a GLB export is written in metres again.

job.json:
  input        the model file (.glb .gltf .stl .obj .ply .fbx)
  out_dir      where exports, preview.png and report.json go
  name         base name of the exports
  check_only   report only, nothing changed or written but the report (and a preview if asked)
  repair       merge duplicate points, drop loose ones, fill small holes, point normals outwards
  rotate       {"x","y","z"} degrees, applied before the size
  size         {"axis": height|width|depth|max, "mm": number}: scaled so that axis is that long
  watertight   rebuild the surface as one closed shell (voxel remesh), as a 3D printer needs
  detail_mm    voxel size for watertight; empty = from the size (finer for small models)
  flat_base_mm cut this much off the bottom so the model stands on a flat face
  max_triangles reduce to at most this many triangles (keeps the texture where there is one)
  quad_faces   rebuild as quads with about this many faces (QuadriFlow); drops the texture
  exports      any of stl 3mf obj glb fbx usdz ply
  previews     render front, side, top and a three-quarter view into one picture
"""

import json
import math
import os
import sys
import time
import zipfile
from xml.sax.saxutils import escape

import bmesh
import bpy
from mathutils import Euler, Matrix, Vector
from mathutils.bvhtree import BVHTree

started = time.time()
log = []


def note(message):
    log.append(f"{time.time() - started:6.1f}s {message}")


def load_job():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    with open(argv[0], encoding="utf-8") as handle:
        return json.load(handle)


# ── import ────────────────────────────────────────────────────────────────────────────────────

def clear_scene():
    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj, do_unlink=True)


def import_model(path):
    ext = os.path.splitext(path)[1].lower()
    if ext in (".glb", ".gltf"):
        bpy.ops.import_scene.gltf(filepath=path)
    elif ext == ".stl":
        bpy.ops.wm.stl_import(filepath=path)
    elif ext == ".obj":
        bpy.ops.wm.obj_import(filepath=path)
    elif ext == ".ply":
        bpy.ops.wm.ply_import(filepath=path)
    elif ext == ".fbx":
        if hasattr(bpy.ops.wm, "fbx_import"):
            bpy.ops.wm.fbx_import(filepath=path)
        else:
            bpy.ops.import_scene.fbx(filepath=path)
    else:
        raise ValueError(f"cannot import {ext} files")


def single_mesh_object():
    """Every mesh in the scene as one object with its transforms applied; everything else removed."""
    meshes = [o for o in bpy.context.scene.objects if o.type == "MESH"]
    if not meshes:
        raise ValueError("the file holds no mesh")
    for obj in meshes:
        world = obj.matrix_world.copy()
        obj.parent = None
        obj.data = obj.data.copy() if obj.data.users > 1 else obj.data
        obj.data.transform(world)
        obj.matrix_world = Matrix.Identity(4)
    for obj in [o for o in bpy.context.scene.objects if o.type != "MESH"]:
        bpy.data.objects.remove(obj, do_unlink=True)
    target = meshes[0]
    if len(meshes) > 1:
        with bpy.context.temp_override(
            active_object=target, object=target, selected_objects=meshes, selected_editable_objects=meshes
        ):
            bpy.ops.object.join()
    target.name = "model"
    return target


# ── geometry ──────────────────────────────────────────────────────────────────────────────────

def bounds(obj):
    xs, ys, zs = zip(*(v.co[:] for v in obj.data.vertices)) if len(obj.data.vertices) else ((0,), (0,), (0,))
    return Vector((min(xs), min(ys), min(zs))), Vector((max(xs), max(ys), max(zs)))


def dimensions(obj):
    low, high = bounds(obj)
    return high - low


def edit_bmesh(obj, change):
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    change(bm)
    bm.to_mesh(obj.data)
    bm.free()
    obj.data.update()


def apply_modifier(obj, kind, **settings):
    modifier = obj.modifiers.new(name=kind.lower(), type=kind)
    for key, value in settings.items():
        setattr(modifier, key, value)
    depsgraph = bpy.context.evaluated_depsgraph_get()
    evaluated = obj.evaluated_get(depsgraph)
    mesh = bpy.data.meshes.new_from_object(evaluated)
    old = obj.data
    obj.modifiers.remove(modifier)
    obj.data = mesh
    if old.users == 0:
        bpy.data.meshes.remove(old)


def triangle_count(obj):
    return sum(len(p.vertices) - 2 for p in obj.data.polygons)


def repair(obj):
    size = max(dimensions(obj)) or 1.0

    def change(bm):
        bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=size * 1e-6)
        bmesh.ops.dissolve_degenerate(bm, edges=bm.edges, dist=size * 1e-7)
        loose = [v for v in bm.verts if not v.link_faces]
        if loose:
            bmesh.ops.delete(bm, geom=loose, context="VERTS")
        boundary = [e for e in bm.edges if e.is_boundary]
        if boundary:
            bmesh.ops.holes_fill(bm, edges=boundary, sides=64)
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)

    edit_bmesh(obj, change)


def rotate(obj, degrees):
    rotation = Euler(tuple(math.radians(degrees.get(axis, 0.0)) for axis in ("x", "y", "z")), "XYZ")
    obj.data.transform(rotation.to_matrix().to_4x4())


def scale_to(obj, axis, millimetres):
    dims = dimensions(obj)
    length = {"width": dims.x, "depth": dims.y, "height": dims.z, "max": max(dims)}[axis]
    if length <= 0:
        raise ValueError(f"the model has no {axis} to scale")
    obj.data.transform(Matrix.Scale(millimetres / length, 4))


def to_floor(obj):
    """Centred on x and y, standing on z = 0."""
    low, high = bounds(obj)
    obj.data.transform(Matrix.Translation((-(low.x + high.x) / 2, -(low.y + high.y) / 2, -low.z)))


def watertight(obj, detail_mm):
    """One closed shell: a voxel remesh. Voxels finer than about 1/1200 of the largest side cost
    memory without detail a printer can show, so the size is held above that."""
    largest = max(dimensions(obj))
    voxel = detail_mm or max(largest / 600.0, 0.05)
    voxel = max(voxel, largest / 1200.0)
    apply_modifier(obj, "REMESH", mode="VOXEL", voxel_size=voxel, use_smooth_shade=False)
    return voxel


def flat_base(obj, cut_mm):
    """Cut the lowest cut_mm off and close the cut, so the model stands on a flat face."""
    to_floor(obj)

    def change(bm):
        bmesh.ops.bisect_plane(
            bm, geom=bm.verts[:] + bm.edges[:] + bm.faces[:],
            plane_co=(0, 0, cut_mm), plane_no=(0, 0, 1), clear_inner=True,
        )
        boundary = [e for e in bm.edges if e.is_boundary]
        if boundary:
            bmesh.ops.holes_fill(bm, edges=boundary, sides=0)
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)

    edit_bmesh(obj, change)
    to_floor(obj)


def reduce_to(obj, max_triangles):
    current = triangle_count(obj)
    if current <= max_triangles:
        return current
    apply_modifier(obj, "DECIMATE", decimate_type="COLLAPSE", ratio=max_triangles / current, use_collapse_triangulate=True)
    return triangle_count(obj)


def quad_remesh(obj, faces):
    before = len(obj.data.polygons)
    with bpy.context.temp_override(active_object=obj, object=obj, selected_objects=[obj], selected_editable_objects=[obj]):
        result = bpy.ops.object.quadriflow_remesh(
            mode="FACES", target_faces=faces, use_mesh_symmetry=False, use_preserve_sharp=False,
            use_preserve_boundary=False, preserve_attributes=False, smooth_normals=False,
        )
    after = len(obj.data.polygons)
    quads = sum(1 for p in obj.data.polygons if len(p.vertices) == 4)
    return {"result": sorted(result), "faces_before": before, "faces_after": after, "quads": quads}


# ── report ────────────────────────────────────────────────────────────────────────────────────

def components(bm):
    """The mesh's separate pieces, each as a list of its vertices."""
    bm.verts.ensure_lookup_table()
    seen = set()
    pieces = []
    for start in bm.verts:
        if start.index in seen:
            continue
        piece = [start]
        stack = [start]
        seen.add(start.index)
        while stack:
            vert = stack.pop()
            for edge in vert.link_edges:
                other = edge.other_vert(vert)
                if other.index not in seen:
                    seen.add(other.index)
                    stack.append(other)
                    piece.append(other)
        pieces.append(piece)
    return pieces


def drop_debris(obj):
    """Remove pieces with under 0.2% of the largest piece's points: the crumbs a voxel remesh
    leaves around fine detail, which a printer would lay down as loose bits."""
    removed = []

    def change(bm):
        pieces = components(bm)
        if len(pieces) < 2:
            return
        largest = max(len(piece) for piece in pieces)
        crumbs = [piece for piece in pieces if len(piece) < largest * 0.002]
        for piece in crumbs:
            bmesh.ops.delete(bm, geom=piece, context="VERTS")
        removed.append(len(crumbs))

    edit_bmesh(obj, change)
    return removed[0] if removed else 0


def report(obj, millimetres):
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    # glTF splits a vertex wherever the texture has a seam: welded only for this count, those
    # seams read as holes (98,000 "open edges" on a generated model that has none).
    size = max(dimensions(obj)) or 1.0
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=size * 1e-6)
    bm.verts.ensure_lookup_table()
    bm.faces.ensure_lookup_table()
    low, high = bounds(obj)
    dims = high - low
    non_manifold = sum(1 for e in bm.edges if not e.is_manifold)
    boundary = sum(1 for e in bm.edges if e.is_boundary)
    closed = non_manifold == 0 and len(bm.faces) > 0

    parts = len(components(bm))

    area = sum(f.calc_area() for f in bm.faces)
    floor = low.z
    down = math.cos(math.radians(45))
    overhang = sum(f.calc_area() for f in bm.faces if f.normal.z < -down and f.calc_center_median().z > floor + max(dims.z * 0.01, 0.5))
    base = sum(f.calc_area() for f in bm.faces if f.normal.z < -0.98 and f.calc_center_median().z < floor + max(dims.z * 0.002, 0.2))

    # Wall thickness: from sampled faces, the distance inward to the next surface.
    thickness = []
    if closed and bm.faces:
        tree = BVHTree.FromBMesh(bm)
        faces = bm.faces[:]
        step = max(1, len(faces) // 1500)
        for face in faces[::step]:
            origin = face.calc_center_median() - face.normal * (max(dims) * 1e-5)
            hit = tree.ray_cast(origin, -face.normal)
            # The far side of a wall faces back (normals opposed); a neighbouring facet of a
            # rough, remeshed surface hit at a grazing angle is no wall and read as 0 mm.
            if hit[0] is not None and hit[3] > 0 and hit[1].dot(face.normal) < -0.5:
                thickness.append(hit[3])
    thickness.sort()

    unit = "mm" if millimetres else "model units"
    result = {
        "units": unit,
        "size": {"width": round(dims.x, 3), "depth": round(dims.y, 3), "height": round(dims.z, 3)},
        "triangles": sum(len(f.verts) - 2 for f in bm.faces),
        "vertices": len(bm.verts),
        "watertight": closed,
        "non_manifold_edges": non_manifold,
        "open_edges": boundary,
        "separate_parts": parts,
        "surface_area": round(area, 3),
        "volume": round(bm.calc_volume(signed=False), 3) if closed else None,
        "overhang_share": round(overhang / area, 3) if area else 0.0,
        "flat_base_area": round(base, 3),
        "has_texture": bool(obj.data.uv_layers) and any(
            node.type == "TEX_IMAGE" and node.image
            for mat in obj.data.materials if mat and mat.use_nodes
            for node in mat.node_tree.nodes
        ),
    }
    if thickness:
        result["wall_thickness"] = {
            "thinnest": round(thickness[0], 3),
            "p5": round(thickness[max(0, len(thickness) // 20 - 1)], 3),
            "median": round(thickness[len(thickness) // 2], 3),
            "samples": len(thickness),
        }
    bm.free()
    return result


# ── exports ───────────────────────────────────────────────────────────────────────────────────

def only(obj):
    for other in bpy.context.scene.objects:
        other.select_set(other == obj)
    bpy.context.view_layer.objects.active = obj


def write_3mf(obj, path):
    """A 3MF with one mesh object, in millimetres: what slicers read with its size intact. (A
    print export always comes with a size, server.py makes sure, so the numbers are millimetres.)"""
    mesh = obj.data
    mesh.calc_loop_triangles()
    vertices = "".join(f'<vertex x="{v.co.x:.5f}" y="{v.co.y:.5f}" z="{v.co.z:.5f}"/>' for v in mesh.vertices)
    triangles = "".join(f'<triangle v1="{t.vertices[0]}" v2="{t.vertices[1]}" v3="{t.vertices[2]}"/>' for t in mesh.loop_triangles)
    model = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<model unit="millimeter" xml:lang="en-US" '
        'xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">'
        f'<metadata name="Title">{escape(obj.name)}</metadata>'
        '<metadata name="Application">StarlingAI blender-worker</metadata>'
        f'<resources><object id="1" type="model"><mesh><vertices>{vertices}</vertices>'
        f'<triangles>{triangles}</triangles></mesh></object></resources>'
        '<build><item objectid="1"/></build></model>'
    )
    content_types = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>'
        '</Types>'
    )
    rels = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Target="/3D/3dmodel.model" Id="rel0" '
        'Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>'
    )
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("[Content_Types].xml", content_types)
        archive.writestr("_rels/.rels", rels)
        archive.writestr("3D/3dmodel.model", model)


def write_textures(obj, folder):
    """The model's texture images as PNG files in folder, its materials pointing at them. A GLB's
    images live packed inside Blender with no file behind them, and the OBJ and FBX exporters copy
    or embed only files: without this the OBJ came out without its textures."""
    os.makedirs(folder, exist_ok=True)
    seen = set()
    for material in obj.data.materials:
        if not material or not material.use_nodes:
            continue
        for node in material.node_tree.nodes:
            image = getattr(node, "image", None) if node.type == "TEX_IMAGE" else None
            # A packed image is loaded only when used (has_data stays False until then): saving
            # loads it, and an image with no pixels at all refuses.
            if image is None or image.name in seen:
                continue
            target = os.path.join(folder, "".join(c if c.isalnum() or c in "._-" else "_" for c in image.name) + ".png")
            try:
                image.save(filepath=target)
            except RuntimeError:
                continue
            seen.add(image.name)
            image.filepath_raw = target
    return len(seen)


def export(obj, kind, out_dir, name, millimetres):
    only(obj)
    path = os.path.join(out_dir, f"{name}.{kind}")
    if kind == "stl":
        bpy.ops.wm.stl_export(filepath=path, export_selected_objects=True, ascii_format=False, global_scale=1.0)
    elif kind == "3mf":
        write_3mf(obj, path)
    elif kind == "ply":
        bpy.ops.wm.ply_export(filepath=path, export_selected_objects=True, ascii_format=False)
    elif kind == "glb":
        # glTF counts in metres: a model sized in millimetres goes out a thousand times smaller.
        if millimetres:
            obj.scale = (0.001, 0.001, 0.001)
        bpy.ops.export_scene.gltf(filepath=path, export_format="GLB", use_selection=True)
        obj.scale = (1, 1, 1)
    elif kind == "fbx":
        write_textures(obj, os.path.join(out_dir, f".{name}_fbx_textures"))
        bpy.ops.export_scene.fbx(filepath=path, use_selection=True, path_mode="COPY", embed_textures=True)
    elif kind == "usdz":
        bpy.ops.wm.usd_export(filepath=path, selected_objects_only=True)
    elif kind == "obj":
        # The geometry, its material file and its textures, packed into one zip.
        folder = os.path.join(out_dir, f".{name}_obj")
        write_textures(obj, folder)
        bpy.ops.wm.obj_export(
            filepath=os.path.join(folder, f"{name}.obj"), export_selected_objects=True,
            export_materials=True, path_mode="STRIP",
        )
        path = os.path.join(out_dir, f"{name}_obj.zip")
        with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
            for entry in sorted(os.listdir(folder)):
                archive.write(os.path.join(folder, entry), entry)
    return os.path.basename(path)


# ── preview ───────────────────────────────────────────────────────────────────────────────────

def neutral_material(obj):
    material = bpy.data.materials.new("preview-grey")
    material.use_nodes = True
    shader = material.node_tree.nodes.get("Principled BSDF")
    if shader:
        shader.inputs["Base Color"].default_value = (0.62, 0.64, 0.68, 1.0)
        shader.inputs["Roughness"].default_value = 0.55
    obj.data.materials.clear()
    obj.data.materials.append(material)


def render_previews(obj, out_dir, grey):
    """Front, side, top and three-quarter views, rendered with Cycles on the CPU, in one 2x2 PNG."""
    import numpy as np

    if grey:
        neutral_material(obj)
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = 16
    scene.cycles.use_denoising = True
    scene.render.resolution_x = scene.render.resolution_y = 448
    scene.render.film_transparent = False
    scene.render.image_settings.file_format = "PNG"
    world = bpy.data.worlds.new("preview") if scene.world is None else scene.world
    scene.world = world
    world.use_nodes = True
    background = world.node_tree.nodes.get("Background")
    if background:
        background.inputs["Color"].default_value = (0.11, 0.12, 0.14, 1.0)
        background.inputs["Strength"].default_value = 1.0
    sun_data = bpy.data.lights.new("sun", type="SUN")
    sun_data.energy = 4.0
    sun = bpy.data.objects.new("sun", sun_data)
    sun.rotation_euler = Euler((math.radians(50), math.radians(10), math.radians(35)))
    scene.collection.objects.link(sun)

    low, high = bounds(obj)
    center = (low + high) / 2
    radius = max((high - low).length / 2, 1e-6)
    camera_data = bpy.data.cameras.new("camera")
    camera_data.lens = 50
    camera = bpy.data.objects.new("camera", camera_data)
    scene.collection.objects.link(camera)
    scene.camera = camera
    distance = radius / math.sin(math.atan(18 / camera_data.lens)) * 0.92
    camera_data.clip_start = distance / 1000
    camera_data.clip_end = distance * 10

    views = {
        "front": Vector((0, -1, 0)),
        "side": Vector((1, 0, 0)),
        "top": Vector((0, -0.0001, 1)),
        "three-quarter": Vector((0.65, -0.65, 0.45)),
    }
    tiles = []
    for name, direction in views.items():
        camera.location = center + direction.normalized() * distance
        camera.rotation_euler = (center - camera.location).to_track_quat("-Z", "Y").to_euler()
        path = os.path.join(out_dir, f".preview-{name}.png")
        scene.render.filepath = path
        bpy.ops.render.render(write_still=True)
        image = bpy.data.images.load(path)
        pixels = np.empty(image.size[0] * image.size[1] * 4, dtype=np.float32)
        image.pixels.foreach_get(pixels)
        tiles.append(pixels.reshape(image.size[1], image.size[0], 4))
        bpy.data.images.remove(image)
        os.remove(path)
    # Blender's pixel rows run bottom to top: the bottom row of the sheet is listed first.
    sheet = np.concatenate([np.concatenate(tiles[2:4], axis=1), np.concatenate(tiles[0:2], axis=1)], axis=0)
    out = bpy.data.images.new("preview", width=sheet.shape[1], height=sheet.shape[0], alpha=True)
    out.pixels.foreach_set(sheet.ravel())
    out.filepath_raw = os.path.join(out_dir, "preview.png")
    out.file_format = "PNG"
    out.save()
    return "preview.png"


# ── job ───────────────────────────────────────────────────────────────────────────────────────

def main():
    job = load_job()
    out_dir = job["out_dir"]
    os.makedirs(out_dir, exist_ok=True)
    result = {"steps": [], "exports": [], "preview": None}
    clear_scene()
    import_model(job["input"])
    obj = single_mesh_object()
    note(f"imported {len(obj.data.polygons)} faces")
    result["before"] = report(obj, False)
    millimetres = False
    textured = result["before"]["has_texture"]

    if not job.get("check_only"):
        if job.get("repair", True):
            repair(obj)
            result["steps"].append("repaired: duplicate points merged, loose points dropped, small holes filled, normals outward")
        if job.get("rotate"):
            rotate(obj, job["rotate"])
            result["steps"].append(f"rotated {job['rotate']}")
        if job.get("size"):
            scale_to(obj, job["size"]["axis"], float(job["size"]["mm"]))
            millimetres = True
            result["steps"].append(f"scaled: {job['size']['axis']} {job['size']['mm']} mm")
        to_floor(obj)
        # A closed single piece is printable as it is: remeshing it anyway turned a 12-triangle
        # cube into 600,000 voxel triangles and a 30 MB STL. Only an open or split model, or an
        # explicit detail size, is rebuilt.
        # The report welds seams on a copy; only a repaired mesh is welded itself.
        closed = report(obj, millimetres)
        already_closed = job.get("repair", True) and closed["watertight"] and closed["separate_parts"] == 1
        if job.get("watertight") and already_closed and not job.get("detail_mm"):
            result["steps"].append("already watertight and in one piece: kept as it is")
        elif job.get("watertight"):
            voxel = watertight(obj, job.get("detail_mm"))
            textured = False
            crumbs = drop_debris(obj)
            result["steps"].append(
                f"made watertight: voxel remesh at {voxel:.3f} {'mm' if millimetres else 'units'}"
                + (f", {crumbs} loose crumbs removed" if crumbs else "")
            )
        if job.get("flat_base_mm"):
            flat_base(obj, float(job["flat_base_mm"]))
            result["steps"].append(f"flat base: {job['flat_base_mm']} {'mm' if millimetres else 'units'} cut off the bottom")
        if job.get("quad_faces"):
            quad = quad_remesh(obj, int(job["quad_faces"]))
            textured = False
            result["quad_remesh"] = quad
            result["steps"].append(
                f"quad remesh: {quad['faces_after']} faces, {quad['quads']} of them quads"
                if quad["faces_after"] != quad["faces_before"] else "quad remesh did NOT run (QuadriFlow left the mesh as it was)"
            )
        if job.get("max_triangles"):
            had = triangle_count(obj)
            count = reduce_to(obj, int(job["max_triangles"]))
            if count < had:
                result["steps"].append(f"reduced to {count} triangles")
        to_floor(obj)
        result["after"] = report(obj, millimetres)
        note("processed")
        for kind in job.get("exports", []):
            result["exports"].append(export(obj, kind, out_dir, job.get("name", "model"), millimetres))
            note(f"exported {kind}")

    if job.get("previews"):
        result["preview"] = render_previews(obj, out_dir, grey=not textured)
        note("rendered previews")
    result["log"] = log
    with open(os.path.join(out_dir, "report.json"), "w", encoding="utf-8") as handle:
        json.dump(result, handle)


main()
