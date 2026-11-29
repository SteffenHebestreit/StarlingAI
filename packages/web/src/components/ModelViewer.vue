<template>
  <div class="model-viewer" :class="{ 'model-viewer--fill': fill }">
    <div ref="stageEl" class="model-viewer__stage" />
    <p v-if="state === 'loading'" class="model-viewer__note" aria-live="polite">Loading the 3D model…</p>
    <p v-else-if="state === 'error'" class="model-viewer__note model-viewer__note--error" role="alert">{{ errorText }}</p>
    <p v-else class="model-viewer__hint">
      Drag to turn, scroll to zoom, right-drag to move.
      <span v-if="stats">{{ stats }}</span>
    </p>
  </div>
</template>

<script setup lang="ts">
// A GLB/glTF file shown in the chat. One canvas exists only while a preview is open (the
// artifact preview or the side panel), and everything it allocated is released when it closes:
// a WebGL context per message would hit the browser's context limit.
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import { ThreeMFLoader } from "three/examples/jsm/loaders/3MFLoader.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";

// `format` is the file's own extension: the preview gets a blob: URL, which names no type.
const props = withDefaults(defineProps<{ src: string; fill?: boolean; format?: string }>(), { fill: false, format: "glb" });

const stageEl = ref<HTMLElement | null>(null);
const state = ref<"loading" | "ready" | "error">("loading");
const errorText = ref("");
const stats = ref("");

let renderer: THREE.WebGLRenderer | null = null;
let scene: THREE.Scene | null = null;
let camera: THREE.PerspectiveCamera | null = null;
let controls: OrbitControls | null = null;
let resizeObserver: ResizeObserver | null = null;
let frame = 0;
let loadToken = 0;

const reducedMotion = typeof window !== "undefined"
  && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

function render(): void {
  if (renderer && scene && camera) renderer.render(scene, camera);
}

function loop(): void {
  frame = requestAnimationFrame(loop);
  // Damping and the slow turn need a frame each; update() reports whether anything moved.
  if (controls?.update()) render();
}

function resize(): void {
  const el = stageEl.value;
  if (!el || !renderer || !camera) return;
  const width = Math.max(1, el.clientWidth);
  const height = Math.max(1, el.clientHeight);
  renderer.setSize(width, height, false);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
  render();
}

function disposeObject(root: THREE.Object3D): void {
  root.traverse((node) => {
    const mesh = node as THREE.Mesh;
    mesh.geometry?.dispose();
    const materials = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
    for (const material of materials) {
      for (const value of Object.values(material)) {
        if (value instanceof THREE.Texture) value.dispose();
      }
      material.dispose();
    }
  });
}

function clearModel(): void {
  if (!scene) return;
  for (const child of [...scene.children]) {
    disposeObject(child);
    scene.remove(child);
  }
}

function setUp(): void {
  const el = stageEl.value;
  if (!el) return;
  renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  el.appendChild(renderer.domElement);

  scene = new THREE.Scene();
  // A neutral room to reflect, so PBR metals and rough surfaces read as they were made.
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  pmrem.dispose();

  camera = new THREE.PerspectiveCamera(40, 1, 0.01, 1000);
  controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.autoRotate = !reducedMotion;
  controls.autoRotateSpeed = 1.2;
  controls.addEventListener("start", () => { if (controls) controls.autoRotate = false; });
  controls.addEventListener("change", render);

  resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(el);
  resize();
  loop();
}

/** A model by its format: glTF as it is (y up); an STL or 3MF, print files that count z up and
 *  carry no colours, stood upright in a matte grey. */
async function loadModel(src: string, format: string): Promise<THREE.Object3D> {
  const kind = format.toLowerCase().replace(/^\./, "");
  if (kind === "stl") {
    const geometry = await new STLLoader().loadAsync(src);
    geometry.computeVertexNormals();
    const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color: 0xb4b8c0, roughness: 0.6, metalness: 0 }));
    mesh.rotation.x = -Math.PI / 2;
    const holder = new THREE.Group();
    holder.add(mesh);
    holder.updateMatrixWorld(true);
    return holder;
  }
  if (kind === "3mf") {
    const group = await new ThreeMFLoader().loadAsync(src);
    group.rotation.x = -Math.PI / 2;
    group.updateMatrixWorld(true);
    group.traverse((node) => {
      const mesh = node as THREE.Mesh;
      if (!mesh.isMesh) return;
      // The 3MF loader builds no normals, and an unlit mesh shows as a flat silhouette.
      if (!mesh.geometry.getAttribute("normal")) mesh.geometry.computeVertexNormals();
      if (!(mesh.material as THREE.MeshStandardMaterial)?.map) {
        mesh.material = new THREE.MeshStandardMaterial({ color: 0xb4b8c0, roughness: 0.6, metalness: 0 });
      }
    });
    const holder = new THREE.Group();
    holder.add(group);
    return holder;
  }
  return (await new GLTFLoader().loadAsync(src)).scene;
}

async function load(src: string): Promise<void> {
  const token = ++loadToken;
  state.value = "loading";
  stats.value = "";
  clearModel();
  try {
    const model = await loadModel(src, props.format);
    if (token !== loadToken || !scene || !camera || !controls) {
      disposeObject(model);
      return;
    }
    // Centre it and fit the camera to its size: generated models come in any scale.
    const box = new THREE.Box3().setFromObject(model);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    model.position.sub(center);
    scene.add(model);
    // Far enough that its height fits the vertical field of view and its width (or depth, seen
    // turning) the horizontal one, with a margin: a tall figure fits whole, a wide one too.
    const halfFov = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    const across = Math.max(size.x, size.z, 1e-3);
    const fit = Math.max(size.y / 2 / halfFov, across / 2 / (halfFov * Math.max(camera.aspect, 0.1)));
    const distance = 1.1 * (fit + across / 2);
    camera.near = distance / 100;
    camera.far = distance * 100;
    camera.position.set(distance * 0.6, distance * 0.35, distance * 0.75);
    camera.updateProjectionMatrix();
    controls.target.set(0, 0, 0);
    controls.update();

    let triangles = 0;
    model.traverse((node) => {
      const geometry = (node as THREE.Mesh).geometry as THREE.BufferGeometry | undefined;
      if (!geometry) return;
      triangles += geometry.index ? geometry.index.count / 3 : (geometry.getAttribute("position")?.count ?? 0) / 3;
    });
    stats.value = triangles > 0 ? `${Math.round(triangles).toLocaleString()} triangles.` : "";
    state.value = "ready";
    render();
  } catch (error) {
    if (token !== loadToken) return;
    const message = error instanceof Error ? error.message : String(error);
    errorText.value = /draco|meshopt|ktx2|extension/i.test(message)
      ? `This model uses a compression the preview cannot read (${message}). Download it to open it in a 3D program.`
      : `The 3D model could not be shown: ${message}`;
    state.value = "error";
  }
}

onMounted(() => {
  setUp();
  void load(props.src);
});

watch(() => [props.src, props.format], () => { void load(props.src); });

onBeforeUnmount(() => {
  loadToken += 1;
  cancelAnimationFrame(frame);
  resizeObserver?.disconnect();
  controls?.dispose();
  clearModel();
  scene?.environment?.dispose();
  if (renderer) {
    renderer.dispose();
    renderer.forceContextLoss();
    renderer.domElement.remove();
  }
  renderer = null;
  scene = null;
  camera = null;
  controls = null;
});
</script>

<style scoped>
.model-viewer {
  position: relative;
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 68vh;
  border-radius: 0.9rem;
  overflow: hidden;
  background: radial-gradient(circle at 50% 40%, rgba(148, 163, 184, 0.22), rgba(15, 23, 42, 0.06) 70%);
}

.model-viewer--fill {
  flex: 1;
  height: auto;
  min-height: 0;
  border-radius: 0;
}

.model-viewer__stage {
  flex: 1;
  min-height: 0;
  touch-action: none;
  cursor: grab;
}

.model-viewer__stage:active {
  cursor: grabbing;
}

.model-viewer__stage :deep(canvas) {
  display: block;
  width: 100%;
  height: 100%;
}

.model-viewer__note,
.model-viewer__hint {
  margin: 0;
  padding: 0.5rem 0.9rem;
  font-size: 0.78rem;
  opacity: 0.75;
}

.model-viewer__note {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  text-align: center;
  opacity: 0.9;
}

.model-viewer__note--error {
  color: var(--color-danger, #b91c1c);
}

.model-viewer__hint span {
  margin-left: 0.35rem;
}
</style>
