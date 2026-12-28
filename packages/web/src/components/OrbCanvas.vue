<template>
  <!-- Static radial-gradient stand-in shown when WebGL is unavailable, so the
       decorative orb slot never renders as a blank hole. -->
  <div
    v-if="webglUnavailable"
    aria-hidden="true"
    style="width:100%;height:100%;border-radius:50%;background:radial-gradient(circle at 50% 45%, rgba(148,163,255,0.35), rgba(88,101,242,0.12) 45%, transparent 70%);"
  />
  <canvas v-show="!webglUnavailable" ref="canvasEl" style="display:block;width:100%;height:100%;" />
</template>

<script setup lang="ts">
import { ref, watch, onMounted, onUnmounted } from "vue";
import * as THREE from "three";
import {
  DUST_OUTER, buildDust, vertexShader as dustVS, fragmentShader as dustFS, type DustCloud, type DustNode,
} from "./shaders/dustParticles";
import { vertexShader as sphereVS, fragmentShader as sphereFS } from "./shaders/neuralSphereParticles";
import {
  orbitalVertexShader, orbitalFragmentShader,
  coreGlowVertexShader, coreGlowFragmentShader,
} from "./shaders/orbitalSystem";
import { ambientVertexShader, ambientFragmentShader } from "./shaders/ambientSystem";
import {
  CONTROL_ORBIT_RING, HUD_RING_KINDS, NODE_ORBIT_ARC, NODE_RINGS, SPHERE_FRAMES, SPHERE_RINGS, STEP_RINGS, SUGGESTION_ARC,
  hudRingFragmentShader, hudRingVertexShader, type HudRingSpec,
} from "./shaders/hudRings";
import { ringPosition } from "@/composables/orbActivity";

/**
 * The step ring (composables/orbActivity.ts activityRing): its radius in orb units, how far it is
 * tipped towards the viewer, and whether a turn is running on it: its strip assembles while
 * `active`.
 */
interface StepRingProp { radius: number; tilt: number; active: boolean }
/**
 * The page's controls on their orbit round the orb (composables/orbControls.ts): where each one
 * stands on it, its face's radius in orb units, whether it is there at all, and whether the
 * pointer or the keyboard is on it. The page draws the glyph and takes the click; the canvas
 * draws the gimbal round it and its stretch of the orbit.
 */
interface ControlNodeProp { id: string; angle: number; radius: number; shown: boolean; lit: boolean }
interface ControlsProp { orbit: { radius: number; tilt: number }; nodes: ControlNodeProp[] }
/**
 * The arc the page's start suggestions stand on (composables/orbControls.ts starterLayout): the
 * front of a wider orbit, `span` of its circle long and centred on its front, there while `shown`.
 */
interface SuggestionArcProp { radius: number; tilt: number; span: number; shown: boolean }
const props = withDefaults(defineProps<{
  aiState?: string; ring?: StepRingProp; controls?: ControlsProp | null; suggestions?: SuggestionArcProp | null;
}>(), {
  aiState: "default",
  ring: () => ({ radius: 2.4, tilt: Math.asin(0.28), active: false }),
  controls: null,
  suggestions: null,
});

// ─── Constants ────────────────────────────────────────────────────────────────
// The orb's breathing body, the dust inside the hologram sphere (shaders/dustParticles.ts): how
// fast its points drift along their circles and stir, per second, before the state's speed factor.
const OUTER_RADIUS            = DUST_OUTER;
const DUST_ORBIT_SPEED        = 1.0;
const DUST_FLUTTER_SPEED      = 0.6;
// Default palette follows the Jarvis HUD reference: bright hologram cyan
// line-work fading into deep teal-blue, instead of the old cyan→violet.
const COLOR_NEAR              = new THREE.Color("#35d8ff").multiplyScalar(1.5);
const COLOR_FAR               = new THREE.Color("#0a5a78").multiplyScalar(1.3);
const BASE_PARTICLE_OPACITY   = 0.9;

const PULSE_COLOR             = new THREE.Color(0xffffff);
const PULSE_SPEED             = 2.5;
// A pulse is done once it has crossed the whole body from a point on its edge: the body's
// diameter at its fullest, and the pulse's own width on top.
const PULSE_MAX_TRAVEL_RADIUS = OUTER_RADIUS * 2.8;
const MAX_ACTIVE_PULSES       = 9;
const PULSE_INTERVAL_MIN      = 0.5;
const PULSE_INTERVAL_MAX      = 2.0;

const NS_RADIUS               = 0.4;
// The core's shell of points is a quiet skin over the glow, not a second light: few points, and
// dimmed in its own shader (neuralSphereParticles), because its colour is also the colour of the
// core glow and of the hologram sphere's rings.
const NS_COUNT                = 240;
const NS_BASE_COLOR           = new THREE.Color(0x7dd3fc).multiplyScalar(1.4);
const NS_ACTIVITY_COLOR       = new THREE.Color(0xffffff);
const NS_ERROR_COLOR          = new THREE.Color(0xff3333).multiplyScalar(1.3);
const NS_OUTPUT_COLOR         = new THREE.Color(0x33ff66).multiplyScalar(1.5);
const NS_WAITING_COLOR        = new THREE.Color(0xdd66ff).multiplyScalar(1.3);
const NS_BASE_OPACITY         = 0.9;
const NS_ACTIVITY_OPACITY     = 1.0;
const NS_ERROR_OPACITY        = 0.7;
const NS_OUTPUT_OPACITY       = 1.0;
const NS_BASE_PULSE           = 0.12;
const NS_ACTIVITY_PULSE       = 0.25;
const NS_ERROR_PULSE          = 0.06;
const NS_OUTPUT_PULSE         = 0.3;
const NS_PULSE_SPEED          = 1.2;
const NS_SHIMMER_SPEED        = 1.8;
const NS_ROTATION_SPEED       = 0.41;
const TRANSITION_DURATION     = 1.37;

// Orbital system (solar-system layer): per orbit — dust, planets + trails,
// a static tick track, and solar-wind streams connecting it to the core.
const RING_COUNT              = 3;
const DUST_PER_RING           = 220;
const PLANETS_PER_RING        = 2;
const TRAIL_PER_PLANET        = 26;
const TRACKS_PER_RING         = 88;
const WIND_PER_RING           = 90;
const ARCS_PER_RING           = 2;
const ARC_POINTS              = 60;
const ORBITAL_COUNT           = RING_COUNT * (
  DUST_PER_RING + PLANETS_PER_RING * (1 + TRAIL_PER_PLANET) + TRACKS_PER_RING + WIND_PER_RING
  + ARCS_PER_RING * ARC_POINTS
);
const GLOW_PULSE_SPEED        = 1.7;
// One coherent breath for the whole entity (~8s calm cycle); every layer
// swells and settles together so it reads as a single living organism.
const ENTITY_BREATH_SPEED     = 0.78;

// Ambient environment (starfield / shooting stars)
const STAR_COUNT              = 380;
const SHOOT_TRAIL_COUNT       = 22;
const AMBIENT_COUNT           = STAR_COUNT + SHOOT_TRAIL_COUNT;
const STAR_ROTATION_SPEED     = 0.008;
const SHOOT_DURATION          = 1.1;

// Honor the OS-level animation preference: slow the whole entity down and
// skip the shooting stars instead of disabling the canvas outright.
const REDUCED_MOTION =
  typeof window !== "undefined" &&
  window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
const MOTION_SCALE = REDUCED_MOTION ? 0.35 : 1;

// Scale factor applied to the whole orb group
const ORB_SCALE               = 0.42;

// Framing. The camera's 60° field of view is vertical, so the orb is sized by the canvas height;
// below MIN_FRAMED_ASPECT (a canvas far narrower than it is tall) the orbits would run off the
// sides, and the fov widens there to keep the horizontal view that aspect has. Point sprites follow
// the orb's size on screen (shaders/pointScale): their authored sizes are the look at a 1900-pixel
// frame in the drawing buffer — a maximized window on a 4K screen at 150 % — and every other size
// scales them in proportion, so a smaller orb is that look made smaller. Capped at the authored
// size, a frame under the reference kept points too large for its orb, and a half-size window
// still showed a washed-out core.
const BASE_FOV_DEG            = 60;
const MIN_FRAMED_ASPECT       = 0.4;
const REFERENCE_FRAME_PX      = 1900;
const pointScaleUniform       = { value: 1 };
// A hairline of the hologram sphere follows the orb's size like the points do: 1.6 drawing-buffer
// pixels at the reference frame. It is never drawn under one pixel wide — below that it keeps the
// pixel and gives up brightness instead (lineThin) — and on a small orb the sphere's minor rings
// step back (lineDetail), so the sphere thins out instead of clotting.
const linePxUniform           = { value: 1 };
const lineThinUniform         = { value: 1 };
const lineDetailUniform       = { value: 1 };
// The entity's breath, for every shader that shows its crest of light (shaders/breath.ts).
const breathUniform           = { value: 0 };
// How far the state lets the hologram's lines take the dust's colours (VisualState.lineTint).
const lineTintUniform         = { value: 0 };
// How far from the orb's centre the breath's crest reaches a control while the page names no
// orbit (the controls are leaving): the orbit's usual radius, in orb units. The same for the
// start suggestions' arc.
const CONTROL_ORBIT_FALLBACK  = 2.5;
const SUGGESTION_ORBIT_FALLBACK = 4.4;

// ─── Visual state ─────────────────────────────────────────────────────────────
interface VisualState {
  portalSpeedFactor: number; pulseSpeedFactor: number; pulseRateFactor: number;
  particleOpacity: number;
  pulseColor: THREE.Color; portalColorNear: THREE.Color; portalColorFar: THREE.Color;
  neuralSphereColor: THREE.Color; neuralSphereOpacity: number; neuralSpherePulseAmount: number;
  pulsesFromCenter: boolean; neuralSphereScale: number; frozenAnimation: boolean;
  orbitSpeedFactor: number; coreIntensity: number;
  /** How far the hologram's lines take the dust's colours, each by its own share (hudRings.ts). */
  lineTint: number;
}

const STATE_DEFS: Record<string, {
  portalSpeedFactor: number; pulseSpeedFactor: number; pulseRateFactor: number;
  particleOpacity: number;
  pulseColorOverride: THREE.Color | null;
  portalColorNearOverride: THREE.Color | null;
  portalColorFarOverride: THREE.Color | null;
  neuralSphereColor: THREE.Color; neuralSphereOpacity: number; neuralSpherePulseAmount: number;
  pulsesFromCenter: boolean; neuralSphereScale: number; frozenAnimation: boolean;
  orbitSpeedFactor: number; coreIntensity: number;
  lineTint?: number;
}> = {
  default: {
    portalSpeedFactor: 0.3, pulseSpeedFactor: 0.6, pulseRateFactor: 0.15,
    particleOpacity: BASE_PARTICLE_OPACITY,
    pulseColorOverride: null, portalColorNearOverride: null, portalColorFarOverride: null,
    neuralSphereColor: NS_BASE_COLOR, neuralSphereOpacity: NS_BASE_OPACITY, neuralSpherePulseAmount: NS_BASE_PULSE,
    pulsesFromCenter: false, neuralSphereScale: 1.0, frozenAnimation: false,
    orbitSpeedFactor: 1.0, coreIntensity: 0.55,
  },
  activity: {
    portalSpeedFactor: 0.8, pulseSpeedFactor: 0.9, pulseRateFactor: 1.2,
    particleOpacity: BASE_PARTICLE_OPACITY + 0.05,
    pulseColorOverride: new THREE.Color(0xffffff).multiplyScalar(1.1),
    portalColorNearOverride: new THREE.Color(0xffff33).multiplyScalar(1.2),
    portalColorFarOverride: new THREE.Color(0xffaa00).multiplyScalar(1.1),
    // Working is the one state whose core is white, and at full strength the core, the sphere
    // and the step ring ran together into one blaze. It is held back, and about half of the lines
    // take the dust's yellow instead (lineTint).
    neuralSphereColor: NS_ACTIVITY_COLOR.clone(),
    neuralSphereOpacity: NS_ACTIVITY_OPACITY, neuralSpherePulseAmount: NS_ACTIVITY_PULSE * 0.8,
    pulsesFromCenter: false, neuralSphereScale: 1.0, frozenAnimation: false,
    orbitSpeedFactor: 2.4, coreIntensity: 0.72, lineTint: 1,
  },
  output: {
    portalSpeedFactor: 0.9, pulseSpeedFactor: 1.0, pulseRateFactor: 1.4,
    particleOpacity: BASE_PARTICLE_OPACITY + 0.08,
    pulseColorOverride: new THREE.Color(0xffffff).multiplyScalar(1.2),
    portalColorNearOverride: new THREE.Color(0x00ffaa).multiplyScalar(1.2),
    portalColorFarOverride: new THREE.Color(0x00aa44).multiplyScalar(1.1),
    neuralSphereColor: NS_OUTPUT_COLOR, neuralSphereOpacity: NS_OUTPUT_OPACITY,
    neuralSpherePulseAmount: NS_OUTPUT_PULSE * 0.8,
    pulsesFromCenter: true, neuralSphereScale: 1.02, frozenAnimation: false,
    orbitSpeedFactor: 1.7, coreIntensity: 1.05,
  },
  // The answer read aloud: the output state's pulses from the centre, in a calmer teal.
  speaking: {
    portalSpeedFactor: 0.6, pulseSpeedFactor: 0.95, pulseRateFactor: 1.1,
    particleOpacity: BASE_PARTICLE_OPACITY + 0.06,
    pulseColorOverride: new THREE.Color(0xccfff4).multiplyScalar(1.15),
    portalColorNearOverride: new THREE.Color(0x22e5c8).multiplyScalar(1.15),
    portalColorFarOverride: new THREE.Color(0x0b6f86).multiplyScalar(1.1),
    neuralSphereColor: NS_OUTPUT_COLOR, neuralSphereOpacity: NS_OUTPUT_OPACITY,
    neuralSpherePulseAmount: NS_OUTPUT_PULSE,
    pulsesFromCenter: true, neuralSphereScale: 1.03, frozenAnimation: false,
    orbitSpeedFactor: 1.2, coreIntensity: 1.0,
  },
  // The microphone is open for the user: cool blue, slow and steady — attentive, not working.
  listening: {
    portalSpeedFactor: 0.25, pulseSpeedFactor: 0.5, pulseRateFactor: 0.35,
    particleOpacity: BASE_PARTICLE_OPACITY,
    pulseColorOverride: new THREE.Color(0x9fdcff).multiplyScalar(1.1),
    portalColorNearOverride: new THREE.Color(0x38bdf8).multiplyScalar(1.15),
    portalColorFarOverride: new THREE.Color(0x1e3a8a).multiplyScalar(1.1),
    neuralSphereColor: NS_BASE_COLOR, neuralSphereOpacity: NS_BASE_OPACITY, neuralSpherePulseAmount: NS_BASE_PULSE * 1.6,
    pulsesFromCenter: false, neuralSphereScale: 1.01, frozenAnimation: false,
    orbitSpeedFactor: 0.7, coreIntensity: 0.7,
  },
  // Idle but needs the human: approval, input request, or intervention.
  // Magenta, slow orbits, strong core breathing — attention, not work.
  waiting: {
    portalSpeedFactor: 0.15, pulseSpeedFactor: 0.4, pulseRateFactor: 0.5,
    particleOpacity: BASE_PARTICLE_OPACITY - 0.05,
    pulseColorOverride: new THREE.Color(0xff66ff).multiplyScalar(1.2),
    portalColorNearOverride: new THREE.Color(0xcc44ff).multiplyScalar(1.2),
    portalColorFarOverride: new THREE.Color(0x550099).multiplyScalar(1.1),
    neuralSphereColor: NS_WAITING_COLOR, neuralSphereOpacity: 0.95, neuralSpherePulseAmount: 0.45,
    pulsesFromCenter: true, neuralSphereScale: 1.04, frozenAnimation: false,
    orbitSpeedFactor: 0.45, coreIntensity: 0.85,
  },
  error: {
    portalSpeedFactor: 0.25, pulseSpeedFactor: 0.18, pulseRateFactor: 0.08,
    particleOpacity: BASE_PARTICLE_OPACITY - 0.15,
    pulseColorOverride: new THREE.Color(0xff0000).multiplyScalar(1.2),
    portalColorNearOverride: new THREE.Color(0x8B0000).multiplyScalar(1.1),
    portalColorFarOverride: new THREE.Color(0x3d0000).multiplyScalar(1.05),
    neuralSphereColor: NS_ERROR_COLOR, neuralSphereOpacity: NS_ERROR_OPACITY,
    neuralSpherePulseAmount: NS_ERROR_PULSE * 0.8,
    pulsesFromCenter: false, neuralSphereScale: 1.0, frozenAnimation: false,
    orbitSpeedFactor: 0.3, coreIntensity: 0.4,
  },
  criticalError: {
    portalSpeedFactor: 0.08, pulseSpeedFactor: 0.04, pulseRateFactor: 0.04,
    particleOpacity: BASE_PARTICLE_OPACITY,
    pulseColorOverride: new THREE.Color(0xff0000).multiplyScalar(1.4),
    portalColorNearOverride: new THREE.Color(0xff2200).multiplyScalar(1.2),
    portalColorFarOverride: new THREE.Color(0x660000).multiplyScalar(1.1),
    neuralSphereColor: NS_ERROR_COLOR.clone().multiplyScalar(1.1),
    neuralSphereOpacity: 0.8, neuralSpherePulseAmount: 0.008,
    pulsesFromCenter: true, neuralSphereScale: 1.08, frozenAnimation: true,
    orbitSpeedFactor: 0.0, coreIntensity: 0.75,
  },
};

function resolveVisuals(stateName: string): VisualState {
  const d = STATE_DEFS[stateName] ?? STATE_DEFS["default"]!;
  return {
    portalSpeedFactor:       d.portalSpeedFactor,
    pulseSpeedFactor:        d.pulseSpeedFactor,
    pulseRateFactor:         d.pulseRateFactor,
    particleOpacity:         d.particleOpacity,
    pulseColor:              d.pulseColorOverride      ? d.pulseColorOverride.clone()      : PULSE_COLOR.clone(),
    portalColorNear:         d.portalColorNearOverride ? d.portalColorNearOverride.clone() : COLOR_NEAR.clone(),
    portalColorFar:          d.portalColorFarOverride  ? d.portalColorFarOverride.clone()  : COLOR_FAR.clone(),
    neuralSphereColor:       d.neuralSphereColor.clone(),
    neuralSphereOpacity:     d.neuralSphereOpacity,
    neuralSpherePulseAmount: d.neuralSpherePulseAmount,
    pulsesFromCenter:        d.pulsesFromCenter,
    neuralSphereScale:       d.neuralSphereScale,
    frozenAnimation:         d.frozenAnimation,
    orbitSpeedFactor:        d.orbitSpeedFactor,
    coreIntensity:           d.coreIntensity,
    lineTint:                d.lineTint ?? 0,
  };
}

function cloneVisuals(v: VisualState): VisualState {
  return { ...v,
    pulseColor: v.pulseColor.clone(), portalColorNear: v.portalColorNear.clone(),
    portalColorFar: v.portalColorFar.clone(), neuralSphereColor: v.neuralSphereColor.clone(),
  };
}

// ─── Three.js state ───────────────────────────────────────────────────────────
const canvasEl = ref<HTMLCanvasElement | null>(null);

let renderer:    THREE.WebGLRenderer;
let scene:       THREE.Scene;
let camera:      THREE.PerspectiveCamera;
let clock:       THREE.Timer;
let animId:      number;
let resizeObserver: ResizeObserver | null = null;
let orbGroup:    THREE.Group;          // scaled root for the whole orb
let dustClouds: THREE.Points[] = [];
let sphereGroup: THREE.Group;
let orbitalPoints: THREE.Points;
let ambientPoints: THREE.Points;
let coreGlowMesh:  THREE.Mesh;
/**
 * The hologram sphere round the core and the step ring (shaders/hudRings.ts). Each ring is a
 * pivot, leaning the way the ring's normal points, holding a mesh that spins on its own axis; the
 * sphere's rings hang in frames that turn about their poles while the poles tumble, like gimbals.
 * The step ring lives outside the breathing orb group, at the orb's fixed scale, so it stays
 * exactly where the page draws the steps.
 */
interface HudRing { pivot: THREE.Group; mesh: THREE.Mesh; spec: HudRingSpec; lean: THREE.Quaternion }
interface HudFrameGroup {
  group: THREE.Group; lean: THREE.Quaternion; speed: number; tumbleAxis: THREE.Vector3; tumbleSpeed: number;
}
let sphereFrames:  HudFrameGroup[] = [];
let stepGroup:     THREE.Group;
let sphereRings:   HudRing[] = [];
let stepRings:     HudRing[] = [];
let stepRadius     = 2.4;
let stepAssemble   = 0;
/**
 * The page's controls (props.controls). Like the step ring they live outside the breathing orb
 * group, at the orb's fixed scale, so each stays exactly where the page puts its button. A node is
 * a group at its station, scaled to its face, holding its gimbal; its stretch of the orbit hangs in
 * the orbit's own plane. `presence` is how far it is there (it is built and taken down like the
 * step ring), `emphasis` how far the pointer has woken it, `phase` its own clock, which runs
 * faster while it is awake.
 */
interface ControlNode {
  id: string; group: THREE.Group; rings: HudRing[]; arc: HudRing;
  presence: number; emphasis: number; phase: number; seed: number; placed: boolean;
}
let controlGroup:  THREE.Group;
let controlOrbit:  THREE.Group;
let controlNodes:  ControlNode[] = [];
let orbitLine:     HudRing | null = null;   // the orbit's own faint line, there while the controls are
let orbitPresence  = 0;
let suggestionOrbit: THREE.Group;           // the plane of the start suggestions' wider orbit
let suggestionArc: HudRing | null = null;
let suggestionPresence = 0;
let makeRing:      ((spec: HudRingSpec, parent: THREE.Object3D, margin: number) => HudRing) | null = null;
const nodeTarget   = new THREE.Vector3();
const RING_AXIS    = new THREE.Vector3(0, 0, 1);
const swayEuler    = new THREE.Euler();
const swayTurn     = new THREE.Quaternion();
const tumbleTurn   = new THREE.Quaternion();
let dustUniforms: Record<string, THREE.IUniform>;
let sphereUniforms: Record<string, THREE.IUniform>;
let orbitalUniforms: Record<string, THREE.IUniform>;
let ambientUniforms: Record<string, THREE.IUniform>;
let coreUniforms: Record<string, THREE.IUniform>;
let isAnimating = false;

interface Pulse { origin: THREE.Vector3; startTime: number }
let activePulses: Pulse[] = [];
let lastPulseTime    = 0;
let nextPulseInterval = PULSE_INTERVAL_MIN + Math.random() * (PULSE_INTERVAL_MAX - PULSE_INTERVAL_MIN);
let dustNodes: DustNode[] = [];   // where a pulse can start from

// Phase accumulators: advanced by delta * currentSpeed each frame, so speed
// changes (transitions, freezes, tab visibility) never cause phase jumps.
let dustOrbitPhase       = 0;
let dustFlutterPhase     = 0;
let orbitTime            = 0;
let glowPhase            = 0;
let nsShimmerPhase       = 0;
let nsPulsePhase         = 0;
let neuralSphereRotation = 0;
let hudPhase             = 0;
let spherePhase          = 0;
let nsShimmerSpeed       = NS_SHIMMER_SPEED;
let nsPulseSpeed         = NS_PULSE_SPEED;
let starPhase            = 0;
let entityBreath         = 0;
let shootStartTime       = -1;   // clock time the current streak launched, -1 = idle
let shootNextAt          = 4 + Math.random() * 6;

let currentVisuals   = resolveVisuals("default");
let transitionSrc    = cloneVisuals(currentVisuals);
let transitionDst    = cloneVisuals(currentVisuals);
let transitionStart  = -1;
let transitionProgress = 1.0;

// ─── Geometry ─────────────────────────────────────────────────────────────────
/** One cloud of dust as a geometry; `position` is where each point starts, for the bounding sphere. */
function buildDustGeometry(cloud: DustCloud): THREE.BufferGeometry {
  const positions = new Float32Array(cloud.count * 3);
  for (let i = 0; i < cloud.count; i++) {
    positions[i * 3]     = Math.cos(cloud.angle[i]!) * cloud.radius[i]!;
    positions[i * 3 + 1] = Math.sin(cloud.angle[i]!) * cloud.radius[i]!;
    positions[i * 3 + 2] = cloud.height[i]!;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(positions,     3));
  geo.setAttribute("aRadius",  new THREE.BufferAttribute(cloud.radius,  1));
  geo.setAttribute("aAngle",   new THREE.BufferAttribute(cloud.angle,   1));
  geo.setAttribute("aHeight",  new THREE.BufferAttribute(cloud.height,  1));
  geo.setAttribute("aSpeed",   new THREE.BufferAttribute(cloud.speed,   1));
  geo.setAttribute("aPhase",   new THREE.BufferAttribute(cloud.phase,   1));
  geo.setAttribute("aIsNode",  new THREE.BufferAttribute(cloud.isNode,  1));
  return geo;
}

function buildSphereGeometry(): THREE.BufferGeometry {
  const positions   = new Float32Array(NS_COUNT * 3);
  const shimmerData = new Float32Array(NS_COUNT);
  const phi         = Math.PI * (3 - Math.sqrt(5));

  for (let i = 0; i < NS_COUNT; i++) {
    const y = 1 - (i / (NS_COUNT - 1)) * 2;
    const r = Math.sqrt(1 - y * y);
    const theta = phi * i;
    positions[i*3]   = Math.cos(theta) * r * NS_RADIUS;
    positions[i*3+1] = y * NS_RADIUS;
    positions[i*3+2] = Math.sin(theta) * r * NS_RADIUS;
    shimmerData[i]   = Math.random() * Math.PI * 2;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position",    new THREE.BufferAttribute(positions,   3));
  geo.setAttribute("shimmerData", new THREE.BufferAttribute(shimmerData, 1));
  return geo;
}

function buildOrbitalGeometry(): THREE.BufferGeometry {
  // Positions are computed entirely in the vertex shader; the (zeroed)
  // position attribute only tells three.js the draw count.
  const positions = new Float32Array(ORBITAL_COUNT * 3);
  const aRing     = new Float32Array(ORBITAL_COUNT);
  const aAngle    = new Float32Array(ORBITAL_COUNT);
  const aRadial   = new Float32Array(ORBITAL_COUNT);
  const aTilt     = new Float32Array(ORBITAL_COUNT);
  const aKind     = new Float32Array(ORBITAL_COUNT);
  const aTrail    = new Float32Array(ORBITAL_COUNT);
  const aSeed     = new Float32Array(ORBITAL_COUNT);
  const aSize     = new Float32Array(ORBITAL_COUNT);

  let i = 0;
  const push = (ring: number, angle: number, radial: number, tilt: number, kind: number, trail: number, size: number) => {
    aRing[i] = ring; aAngle[i] = angle; aRadial[i] = radial; aTilt[i] = tilt;
    aKind[i] = kind; aTrail[i] = trail; aSeed[i] = Math.random() * Math.PI * 2; aSize[i] = size;
    i++;
  };

  const ringRadii = [1.30, 1.72, 2.18];
  for (let ring = 0; ring < RING_COUNT; ring++) {
    for (let d = 0; d < DUST_PER_RING; d++) {
      // 3 of 4 dust grains hug their orbit (soft gaussian band); the rest
      // scatter across the whole disk so the orbits sit inside one
      // continuous medium instead of three separate circles.
      let radial: number;
      let tilt: number;
      if (d % 4 !== 0) {
        radial = ((Math.random() + Math.random() + Math.random()) / 1.5 - 1) * 0.28;
        tilt   = (Math.random() - 0.5) * 0.07;
      } else {
        radial = 1.05 + Math.random() * 1.30 - ringRadii[ring]!;
        tilt   = (Math.random() - 0.5) * 0.14;
      }
      push(ring, Math.random() * Math.PI * 2, radial, tilt, 0, 0, 1.6 + Math.random() * 1.6);
    }
    for (let t = 0; t < TRACKS_PER_RING; t++) {
      push(ring, (t / TRACKS_PER_RING) * Math.PI * 2, 0, (Math.random() - 0.5) * 0.04, 3, 0, 1.4 + Math.random() * 1.2);
    }
    for (let w = 0; w < WIND_PER_RING; w++) {
      push(ring, Math.random() * Math.PI * 2, 0, (Math.random() - 0.5) * 0.06, 4, Math.random(), 1.5 + Math.random() * 1.1);
    }
    for (let a = 0; a < ARCS_PER_RING; a++) {
      const arcBase = a * Math.PI + ring * 1.1;
      for (let k = 0; k < ARC_POINTS; k++) {
        push(ring, arcBase, 0, (Math.random() - 0.5) * 0.03, 5, k / (ARC_POINTS - 1), 2.0);
      }
    }
    for (let p = 0; p < PLANETS_PER_RING; p++) {
      const planetAngle = (p / PLANETS_PER_RING) * Math.PI * 2 + ring * 0.7;
      push(ring, planetAngle, 0, 0, 1, 0, 9.0);
      for (let t = 1; t <= TRAIL_PER_PLANET; t++) {
        const f = t / TRAIL_PER_PLANET;
        push(
          ring, planetAngle,
          (Math.random() - 0.5) * 0.02, (Math.random() - 0.5) * 0.02,
          2, f, 5.0 * (1 - f) + 1.2,
        );
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geo.setAttribute("aRing",    new THREE.BufferAttribute(aRing,     1));
  geo.setAttribute("aAngle",   new THREE.BufferAttribute(aAngle,    1));
  geo.setAttribute("aRadial",  new THREE.BufferAttribute(aRadial,   1));
  geo.setAttribute("aTilt",    new THREE.BufferAttribute(aTilt,     1));
  geo.setAttribute("aKind",    new THREE.BufferAttribute(aKind,     1));
  geo.setAttribute("aTrail",   new THREE.BufferAttribute(aTrail,    1));
  geo.setAttribute("aSeed",    new THREE.BufferAttribute(aSeed,     1));
  geo.setAttribute("aSize",    new THREE.BufferAttribute(aSize,     1));
  return geo;
}

function buildAmbientGeometry(): THREE.BufferGeometry {
  // Stars use the real position attribute (rotated in-shader); shooting-star
  // and HUD particles compute their positions from uniforms/attributes.
  const positions = new Float32Array(AMBIENT_COUNT * 3);
  const aKind     = new Float32Array(AMBIENT_COUNT);
  const aA        = new Float32Array(AMBIENT_COUNT);
  const aSeed     = new Float32Array(AMBIENT_COUNT);
  const aSize     = new Float32Array(AMBIENT_COUNT);

  let i = 0;
  for (let s = 0; s < STAR_COUNT; s++, i++) {
    // random direction, radius spread well past the outer ring
    const u = Math.random() * 2 - 1;
    const theta = Math.random() * Math.PI * 2;
    const r = 2.4 + Math.random() * 3.1;
    const xy = Math.sqrt(1 - u * u);
    positions[i*3]   = Math.cos(theta) * xy * r;
    positions[i*3+1] = u * r * 0.85;
    positions[i*3+2] = Math.sin(theta) * xy * r * 0.6;
    aKind[i] = 0; aSeed[i] = Math.random() * Math.PI * 2;
    aSize[i] = 1.2 + Math.random() * 1.3;
  }
  for (let t = 0; t < SHOOT_TRAIL_COUNT; t++, i++) {
    aKind[i] = 1; aA[i] = t / (SHOOT_TRAIL_COUNT - 1);
    aSeed[i] = Math.random() * Math.PI * 2;
    aSize[i] = 4.5 * (1 - aA[i]!) + 1.2;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geo.setAttribute("aKind",    new THREE.BufferAttribute(aKind,     1));
  geo.setAttribute("aA",       new THREE.BufferAttribute(aA,        1));
  geo.setAttribute("aSeed",    new THREE.BufferAttribute(aSeed,     1));
  geo.setAttribute("aSize",    new THREE.BufferAttribute(aSize,     1));
  return geo;
}

// ─── Animation loop ───────────────────────────────────────────────────────────
function animate() {
  if (!isAnimating) return;
  animId = requestAnimationFrame(animate);

  clock.update();
  const delta = Math.min(clock.getDelta(), 0.1);
  const time  = clock.getElapsed();

  // ── Transition ──────────────────────────────────────────────────────────────
  if (transitionProgress < 1) {
    if (transitionStart < 0) transitionStart = time;
    const t   = Math.min(1, (time - transitionStart) / TRANSITION_DURATION);
    transitionProgress = t;
    const src = transitionSrc, dst = transitionDst, cv = currentVisuals;

    cv.particleOpacity         = THREE.MathUtils.lerp(src.particleOpacity,         dst.particleOpacity,         t);
    cv.portalSpeedFactor       = THREE.MathUtils.lerp(src.portalSpeedFactor,       dst.portalSpeedFactor,       t);
    cv.pulseSpeedFactor        = THREE.MathUtils.lerp(src.pulseSpeedFactor,        dst.pulseSpeedFactor,        t);
    cv.pulseRateFactor         = THREE.MathUtils.lerp(src.pulseRateFactor,         dst.pulseRateFactor,         t);
    cv.neuralSphereOpacity     = THREE.MathUtils.lerp(src.neuralSphereOpacity,     dst.neuralSphereOpacity,     t);
    cv.neuralSpherePulseAmount = THREE.MathUtils.lerp(src.neuralSpherePulseAmount, dst.neuralSpherePulseAmount, t);
    cv.neuralSphereScale       = THREE.MathUtils.lerp(src.neuralSphereScale,       dst.neuralSphereScale,       t);
    cv.orbitSpeedFactor        = THREE.MathUtils.lerp(src.orbitSpeedFactor,        dst.orbitSpeedFactor,        t);
    cv.coreIntensity           = THREE.MathUtils.lerp(src.coreIntensity,           dst.coreIntensity,           t);
    cv.lineTint                = THREE.MathUtils.lerp(src.lineTint,                dst.lineTint,                t);
    cv.pulseColor.lerpColors(src.pulseColor,             dst.pulseColor,        t);
    cv.portalColorNear.lerpColors(src.portalColorNear,   dst.portalColorNear,   t);
    cv.portalColorFar.lerpColors(src.portalColorFar,     dst.portalColorFar,    t);
    cv.neuralSphereColor.lerpColors(src.neuralSphereColor, dst.neuralSphereColor, t);
    if (t > 0.5) { cv.pulsesFromCenter = dst.pulsesFromCenter; cv.frozenAnimation = dst.frozenAnimation; }

    (dustUniforms["uPulseColor"]!.value      as THREE.Color).copy(cv.pulseColor);
    (dustUniforms["uPortalColorNear"]!.value as THREE.Color).copy(cv.portalColorNear);
    (dustUniforms["uPortalColorFar"]!.value  as THREE.Color).copy(cv.portalColorFar);
    (sphereUniforms["uNeuralSphereColor"]!.value as THREE.Color).copy(cv.neuralSphereColor);
    sphereUniforms["uNeuralSphereOpacity"]!.value     = cv.neuralSphereOpacity;
    sphereUniforms["uNeuralSpherePulseAmount"]!.value = cv.neuralSpherePulseAmount;
    (orbitalUniforms["uRingColorA"]!.value  as THREE.Color).copy(cv.portalColorNear);
    (orbitalUniforms["uRingColorB"]!.value  as THREE.Color).copy(cv.portalColorFar);
    (orbitalUniforms["uPlanetColor"]!.value as THREE.Color).copy(cv.pulseColor);
    (ambientUniforms["uAccentColor"]!.value as THREE.Color).copy(cv.portalColorNear);
    (ambientUniforms["uFarColor"]!.value    as THREE.Color).copy(cv.portalColorFar);
    ambientUniforms["uOpacity"]!.value = cv.particleOpacity;
    (coreUniforms["uCoreColor"]!.value as THREE.Color).copy(cv.neuralSphereColor);
  }

  const cv = currentVisuals;
  const motion = cv.frozenAnimation ? 0 : 1;

  // ── Phase accumulation (CPU-side, jump-free) ─────────────────────────────────
  const dt = delta * MOTION_SCALE;
  dustOrbitPhase   += dt * DUST_ORBIT_SPEED   * (0.4 + cv.portalSpeedFactor) * motion;
  dustFlutterPhase += dt * DUST_FLUTTER_SPEED * cv.portalSpeedFactor;
  orbitTime       += dt * cv.orbitSpeedFactor * motion;
  glowPhase       += dt * GLOW_PULSE_SPEED * (cv.frozenAnimation ? 0.15 : 1);
  nsShimmerPhase  += dt * nsShimmerSpeed;
  nsPulsePhase    += dt * nsPulseSpeed;
  neuralSphereRotation += dt * NS_ROTATION_SPEED * motion;
  hudPhase             += dt * (cv.frozenAnimation ? 0.15 : 1);
  // The sphere quickens while a turn runs: its instruments are at work.
  spherePhase          += dt * (cv.frozenAnimation ? 0.15 : 1) * (1 + 0.9 * stepAssemble);
  // Stars are environment, not entity — they keep drifting even when frozen.
  starPhase       += dt * STAR_ROTATION_SPEED;
  // The breath quickens with the entity's state; even frozen it faintly
  // persists — barely alive reads as more alive than a statue.
  entityBreath    += dt * ENTITY_BREATH_SPEED * (0.6 + cv.portalSpeedFactor) * (cv.frozenAnimation ? 0.25 : 1);

  // One shared breath: scale and glow of every layer swell together.
  const breath = Math.sin(entityBreath);
  orbGroup.scale.setScalar(ORB_SCALE * (1 + 0.02 * breath));
  dustUniforms["uParticleOpacity"]!.value = cv.particleOpacity * (1 + 0.06 * breath);
  orbitalUniforms["uOpacity"]!.value       = cv.particleOpacity * (1 + 0.09 * breath);
  coreUniforms["uIntensity"]!.value        = cv.coreIntensity   * (1 + 0.13 * breath);
  lineTintUniform.value                    = cv.lineTint;

  dustUniforms["uTime"]!.value            = time;
  dustUniforms["uOrbitPhase"]!.value      = dustOrbitPhase;
  dustUniforms["uFlutterPhase"]!.value    = dustFlutterPhase;
  // The breath as light: the sphere's rings, the dust and the step ring all read this one phase,
  // so the crest that leaves the core passes through each of them in turn.
  breathUniform.value                      = entityBreath;
  sphereUniforms["uShimmerPhase"]!.value   = nsShimmerPhase;
  sphereUniforms["uPulsePhase"]!.value     = nsPulsePhase;
  orbitalUniforms["uOrbitTime"]!.value     = orbitTime;
  coreUniforms["uGlowPhase"]!.value        = glowPhase;
  ambientUniforms["uTime"]!.value          = time;
  ambientUniforms["uStarPhase"]!.value     = starPhase;

  // ── Shooting star scheduler ──────────────────────────────────────────────────
  if (!REDUCED_MOTION && motion) {
    if (shootStartTime < 0 && time >= shootNextAt) {
      const ang  = Math.random() * Math.PI * 2;
      const from = new THREE.Vector3(Math.cos(ang) * 4.6, (Math.random() - 0.5) * 3.2, (Math.random() - 0.5) * 1.5);
      const to   = from.clone().multiplyScalar(-(0.6 + Math.random() * 0.4));
      to.y += (Math.random() - 0.5) * 2.0;
      (ambientUniforms["uShootStart"]!.value as THREE.Vector3).copy(from);
      (ambientUniforms["uShootDir"]!.value   as THREE.Vector3).copy(to.sub(from));
      shootStartTime = time;
    }
    if (shootStartTime >= 0) {
      const progress = (time - shootStartTime) / SHOOT_DURATION;
      if (progress >= 1) {
        shootStartTime = -1;
        shootNextAt = time + 6 + Math.random() * 9;
        ambientUniforms["uShootProgress"]!.value = -1;
      } else {
        ambientUniforms["uShootProgress"]!.value = progress;
      }
    }
  } else if (shootStartTime >= 0) {
    shootStartTime = -1;
    ambientUniforms["uShootProgress"]!.value = -1;
  }

  const effectivePulseSpeed = PULSE_SPEED * cv.pulseSpeedFactor;

  // ── Pulse generation ─────────────────────────────────────────────────────────
  if (time - lastPulseTime > nextPulseInterval / cv.pulseRateFactor && activePulses.length < MAX_ACTIVE_PULSES) {
    let origin: THREE.Vector3;
    if (cv.pulsesFromCenter) {
      origin = new THREE.Vector3(0, 0, 0);
    } else {
      // Where the node is right now, in the orb's own space: on its circle, in its frame.
      const node  = dustNodes[Math.floor(Math.random() * dustNodes.length)]!;
      const angle = node.angle + dustOrbitPhase * node.speed;
      origin = new THREE.Vector3(Math.cos(angle) * node.radius, Math.sin(angle) * node.radius, node.height)
        .applyQuaternion(sphereFrames[node.frame]!.group.quaternion);
    }
    activePulses.push({ origin, startTime: time });
    lastPulseTime     = time;
    nextPulseInterval = PULSE_INTERVAL_MIN + Math.random() * (PULSE_INTERVAL_MAX - PULSE_INTERVAL_MIN);
  }
  let alive = 0;
  for (let i = 0; i < activePulses.length; i++) {
    const p = activePulses[i]!;
    if ((time - p.startTime) * effectivePulseSpeed <= PULSE_MAX_TRAVEL_RADIUS) activePulses[alive++] = p;
  }
  activePulses.length = alive;

  // ── Upload pulse data as uniforms → GPU computes intensity per-vertex ─────────
  const pulseOrigins = dustUniforms["uPulseOrigins"]!.value as THREE.Vector3[];
  const pulseRadii   = dustUniforms["uPulseTravelRadii"]!.value as number[];
  for (let i = 0; i < activePulses.length; i++) {
    pulseOrigins[i]!.copy(activePulses[i]!.origin);
    pulseRadii[i] = (time - activePulses[i]!.startTime) * effectivePulseSpeed;
  }
  dustUniforms["uActivePulseCount"]!.value = activePulses.length;

  // ── Neural sphere ─────────────────────────────────────────────────────────────
  sphereGroup.rotation.y = neuralSphereRotation;
  sphereGroup.scale.setScalar(cv.neuralSphereScale);

  // ── Hologram sphere: each ring spins on its own axis (a loose one sways a little too), and
  // the frames they hang in turn and tumble, so the sphere keeps showing its depth ──
  for (const { pivot, mesh, spec, lean } of sphereRings) {
    swayEuler.set(
      spec.wobble * Math.sin(hudPhase * 0.31 + spec.seed),
      spec.wobble * Math.cos(hudPhase * 0.23 + spec.seed),
      0,
    );
    pivot.quaternion.copy(lean).multiply(swayTurn.setFromEuler(swayEuler));
    mesh.rotation.z = spec.spin * spherePhase;
    (mesh.material as THREE.ShaderMaterial).uniforms["uFlow"]!.value = spec.flow * spherePhase;
  }
  for (const { group, lean, speed, tumbleAxis, tumbleSpeed } of sphereFrames) {
    group.quaternion
      .copy(tumbleTurn.setFromAxisAngle(tumbleAxis, tumbleSpeed * spherePhase))
      .multiply(lean)
      .multiply(swayTurn.setFromAxisAngle(RING_AXIS, speed * spherePhase));
  }
  // The step ring follows the page's ring radius (it changes with the window), easing so a resize
  // does not jump.
  stepRadius += (props.ring.radius - stepRadius) * Math.min(1, delta * 4);
  // The step ring: built round the circle while a turn runs, taken down after it. Its plane is
  // the page's (ringPosition): tipped from edge-on so its front is below the orb.
  const target = props.ring.active ? 1 : 0;
  stepAssemble += (target - stepAssemble) * Math.min(1, delta * (target ? 0.9 : 1.6));
  if (target === 0 && stepAssemble < 0.002) stepAssemble = 0;
  if (target === 1 && stepAssemble > 0.995) stepAssemble = 1;
  stepGroup.scale.setScalar(ORB_SCALE * stepRadius);
  for (const { pivot, mesh, spec } of stepRings) {
    pivot.rotation.set(Math.PI / 2 + props.ring.tilt, 0, 0);
    mesh.rotation.z = spec.spin * hudPhase;
    const material = mesh.material as THREE.ShaderMaterial;
    material.uniforms["uFlow"]!.value     = spec.flow * hudPhase;
    material.uniforms["uAssemble"]!.value = stepAssemble;
    material.uniforms["uWaveRadius"]!.value = stepRadius * spec.radius;
    material.uniforms["uStrength"]!.value = spec.strength * (0.4 + 0.6 * stepAssemble);
    mesh.visible = stepAssemble > 0;
  }

  // ── The page's controls on their orbit: each gimbal turns in place, quicker while the pointer
  // is on it; a control comes and goes like the step ring, its stretch of the orbit drawn out
  // from one end ──
  const controls = props.controls;
  if (controls) {
    controlOrbit.rotation.x = Math.PI / 2 + controls.orbit.tilt;
    controlOrbit.scale.setScalar(controls.orbit.radius);
    for (const want of controls.nodes) {
      if (!controlNodes.some((node) => node.id === want.id)) controlNodes.push(buildControlNode(want.id));
    }
  }
  if (orbitLine) {
    const there = controls ? 1 : 0;
    orbitPresence += (there - orbitPresence) * Math.min(1, delta * (there ? 1.6 : 4));
    if (there === 0 && orbitPresence < 0.004) orbitPresence = 0;
    orbitLine.mesh.visible = orbitPresence > 0;
    orbitLine.mesh.rotation.z = orbitLine.spec.spin * hudPhase;
    const uniforms = (orbitLine.mesh.material as THREE.ShaderMaterial).uniforms;
    uniforms["uFlow"]!.value       = orbitLine.spec.flow * hudPhase;
    uniforms["uAssemble"]!.value   = orbitPresence;
    // It steps back while a turn runs: the step ring is the line to follow then.
    uniforms["uStrength"]!.value   = orbitLine.spec.strength * orbitPresence * (1 - 0.6 * stepAssemble);
    uniforms["uWaveRadius"]!.value = controls?.orbit.radius ?? CONTROL_ORBIT_FALLBACK;
  }
  for (const node of controlNodes) {
    const want = controls?.nodes.find((candidate) => candidate.id === node.id);
    const shown = want?.shown ? 1 : 0;
    node.presence += (shown - node.presence) * Math.min(1, delta * (shown ? 2.4 : 5));
    if (shown === 0 && node.presence < 0.004) node.presence = 0;
    node.emphasis += ((want?.lit ? 1 : 0) - node.emphasis) * Math.min(1, delta * 7);
    node.phase += dt * (cv.frozenAnimation ? 0.15 : 1) * (1 + 2.6 * node.emphasis);
    if (want && controls) {
      const [x, y, z] = ringPosition(want.angle, controls.orbit);
      nodeTarget.set(x, y, z);
      // A resize moves the stations and the node follows without a jump; when it first appears
      // it is simply there, not flown in from the orb's centre.
      const follow = node.placed ? Math.min(1, delta * 9) : 1;
      node.group.position.lerp(nodeTarget, follow);
      node.group.scale.setScalar(node.group.scale.x + (want.radius - node.group.scale.x) * follow);
      node.arc.mesh.rotation.z = want.angle - Math.PI * node.arc.spec.arc;
      node.placed = true;
    }
    const visible = node.presence > 0;
    node.group.visible = visible;
    node.arc.mesh.visible = visible;
    if (!visible) continue;
    const glow = node.presence * (0.8 + 0.9 * node.emphasis);
    const reach = controls?.orbit.radius ?? CONTROL_ORBIT_FALLBACK;
    node.group.rotation.z = node.seed + 0.09 * node.phase;
    for (const { pivot, mesh, spec, lean } of node.rings) {
      swayEuler.set(
        spec.wobble * Math.sin(node.phase * 0.37 + spec.seed),
        spec.wobble * Math.cos(node.phase * 0.29 + spec.seed),
        0,
      );
      pivot.quaternion.copy(lean).multiply(swayTurn.setFromEuler(swayEuler));
      mesh.rotation.z = spec.spin * node.phase;
      const uniforms = (mesh.material as THREE.ShaderMaterial).uniforms;
      uniforms["uFlow"]!.value       = spec.flow * node.phase;
      uniforms["uAssemble"]!.value   = node.presence;
      uniforms["uStrength"]!.value   = spec.strength * glow;
      uniforms["uWaveRadius"]!.value = reach;
    }
    const arcUniforms = (node.arc.mesh.material as THREE.ShaderMaterial).uniforms;
    arcUniforms["uFlow"]!.value       = node.arc.spec.flow * node.phase;
    arcUniforms["uAssemble"]!.value   = node.presence;
    arcUniforms["uStrength"]!.value   = node.arc.spec.strength * glow;
    arcUniforms["uWaveRadius"]!.value = reach;
  }

  // ── The start suggestions' arc: drawn out from the orbit's front to both sides as they appear,
  // and drawn back in as they go ──
  if (suggestionArc) {
    const want = props.suggestions;
    const there = want?.shown ? 1 : 0;
    suggestionPresence += (there - suggestionPresence) * Math.min(1, delta * (there ? 1.8 : 4.5));
    if (there === 0 && suggestionPresence < 0.004) suggestionPresence = 0;
    const { mesh, spec } = suggestionArc;
    mesh.visible = suggestionPresence > 0;
    if (want) {
      suggestionOrbit.rotation.x = Math.PI / 2 + want.tilt;
      suggestionOrbit.scale.setScalar(want.radius);
    }
    if (mesh.visible) {
      const span = want?.span ?? spec.arc;
      const uniforms = (mesh.material as THREE.ShaderMaterial).uniforms;
      // The arc is drawn from its own start: turned back by half of what is drawn, it stays
      // centred on the orbit's front while it grows.
      mesh.rotation.z = Math.PI / 2 - Math.PI * span * suggestionPresence;
      uniforms["uArc"]!.value        = span;
      uniforms["uFlow"]!.value       = spec.flow * hudPhase;
      uniforms["uAssemble"]!.value   = suggestionPresence;
      uniforms["uStrength"]!.value   = spec.strength * suggestionPresence;
      uniforms["uWaveRadius"]!.value = want?.radius ?? SUGGESTION_ORBIT_FALLBACK;
    }
  }

  renderer.render(scene, camera);
}

/**
 * One control's lights: its gimbal — the same two rings for every control, each leaning and
 * turning its own way — and its stretch of the orbit. Its place and size come with the first frame.
 */
function buildControlNode(id: string): ControlNode {
  const index = controlNodes.length;
  const mirror = index % 2 ? -1 : 1;
  const group = new THREE.Group();
  group.visible = false;
  controlGroup.add(group);
  const rings = NODE_RINGS.map((spec) => makeRing!({
    ...spec,
    seed: spec.seed + index * 7.1,
    spin: spec.spin * mirror,
    normal: [spec.normal[0] * mirror, spec.normal[1], spec.normal[2]],
  }, group, 0.45));
  const arc = makeRing!({ ...NODE_ORBIT_ARC, seed: NODE_ORBIT_ARC.seed + index * 3.3 }, controlOrbit, 0.05);
  arc.mesh.visible = false;
  return { id, group, rings, arc, presence: 0, emphasis: 0, phase: index * 11.7, seed: index * 2.1, placed: false };
}

function startAnimation() {
  if (isAnimating) return;
  isAnimating = true;
  // A new clock starts at 0 and leaves out the time the page was hidden, so anything
  // keyed to absolute clock time must be re-anchored or stale pulses linger forever.
  clock = new THREE.Timer();
  activePulses.length = 0;
  lastPulseTime = 0;
  if (transitionProgress < 1) transitionStart = -1;
  shootStartTime = -1;
  shootNextAt = 3 + Math.random() * 5;
  if (ambientUniforms) ambientUniforms["uShootProgress"]!.value = -1;
  animate();
}

function stopAnimation() {
  isAnimating = false;
  cancelAnimationFrame(animId);
}

/** Size the drawing buffer, frame the orb in it, and scale the points to the orb's size on screen. */
function frameCanvas(w: number, h: number) {
  renderer.setSize(w, h, false);
  const aspect = w / h;
  const baseHalfTan = Math.tan(THREE.MathUtils.degToRad(BASE_FOV_DEG) / 2);
  const halfTan = baseHalfTan * Math.max(1, MIN_FRAMED_ASPECT / aspect);
  camera.aspect = aspect;
  camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(halfTan));
  camera.updateProjectionMatrix();
  const buffer = renderer.getDrawingBufferSize(new THREE.Vector2());
  const framePx = buffer.y * baseHalfTan / halfTan;
  pointScaleUniform.value = framePx / REFERENCE_FRAME_PX;
  const hairline = 1.6 * pointScaleUniform.value;
  linePxUniform.value     = THREE.MathUtils.clamp(hairline, 1, 2);
  lineThinUniform.value   = THREE.MathUtils.clamp(hairline, 0.6, 1);
  lineDetailUniform.value = THREE.MathUtils.smoothstep(pointScaleUniform.value, 0.42, 0.72);
}

function handleVisibilityChange() {
  if (document.hidden) stopAnimation();
  else startAnimation();
}

// ─── Lifecycle ────────────────────────────────────────────────────────────────
// True when WebGL context creation fails (old browser, disabled/blocklisted GPU,
// headless). The orb is purely decorative, so we degrade to a transparent canvas
// instead of throwing out of onMounted (which, with no app error boundary, would
// blank the whole dashboard). The template can key a CSS fallback off this.
const webglUnavailable = ref(false);

onMounted(() => {
  const canvas = canvasEl.value!;
  const w = canvas.clientWidth  || 400;
  const h = canvas.clientHeight || 400;

  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: false,
      powerPreference: "high-performance",
    });
  } catch (err) {
    webglUnavailable.value = true;
    console.warn("OrbCanvas: WebGL unavailable — skipping the animated orb.", err);
    return; // skip all 3D setup + the animation loop; onUnmounted's renderer?.dispose() stays safe
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));

  scene  = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(BASE_FOV_DEG, w / h, 0.1, 100);
  camera.position.set(0, 0, 5.0);
  frameCanvas(w, h);

  dustUniforms = {
    uTime:             { value: 0 },
    uBreath:           breathUniform,
    uOrbitPhase:       { value: 0 },
    uFlutterPhase:     { value: 0 },
    uOuter:            { value: DUST_OUTER },
    uParticleOpacity:  { value: currentVisuals.particleOpacity },
    uPulseColor:       { value: currentVisuals.pulseColor.clone() },
    uPortalColorNear:  { value: currentVisuals.portalColorNear.clone() },
    uPortalColorFar:   { value: currentVisuals.portalColorFar.clone() },
    uPulseOrigins:     { value: Array.from({ length: MAX_ACTIVE_PULSES }, () => new THREE.Vector3()) },
    uPulseTravelRadii: { value: new Array<number>(MAX_ACTIVE_PULSES).fill(0) },
    uActivePulseCount: { value: 0 },
    uPointScale:       pointScaleUniform,
  };

  sphereUniforms = {
    uShimmerPhase:            { value: 0 },
    uPulsePhase:              { value: 0 },
    uNeuralSpherePulseAmount: { value: currentVisuals.neuralSpherePulseAmount },
    uNeuralSphereColor:       { value: currentVisuals.neuralSphereColor.clone() },
    uNeuralSphereOpacity:     { value: currentVisuals.neuralSphereOpacity },
    uPointScale:              pointScaleUniform,
  };

  orbitalUniforms = {
    uOrbitTime:   { value: 0 },
    uRingColorA:  { value: currentVisuals.portalColorNear.clone() },
    uRingColorB:  { value: currentVisuals.portalColorFar.clone() },
    uPlanetColor: { value: currentVisuals.pulseColor.clone() },
    uOpacity:     { value: currentVisuals.particleOpacity },
    uPointScale:  pointScaleUniform,
  };

  ambientUniforms = {
    uTime:          { value: 0 },
    uStarPhase:     { value: 0 },
    uAccentColor:   { value: currentVisuals.portalColorNear.clone() },
    uFarColor:      { value: currentVisuals.portalColorFar.clone() },
    uOpacity:       { value: currentVisuals.particleOpacity },
    uShootStart:    { value: new THREE.Vector3() },
    uShootDir:      { value: new THREE.Vector3() },
    uShootProgress: { value: -1 },
    uPointScale:    pointScaleUniform,
  };

  coreUniforms = {
    uCoreColor: { value: currentVisuals.neuralSphereColor.clone() },
    uIntensity: { value: currentVisuals.coreIntensity },
    uGlowPhase: { value: 0 },
  };

  // Orb group — scale controls visual size
  orbGroup = new THREE.Group();
  orbGroup.scale.setScalar(ORB_SCALE);
  scene.add(orbGroup);

  // Core glow plane sits behind everything (additive, order-independent)
  coreGlowMesh = new THREE.Mesh(new THREE.PlaneGeometry(4.4, 4.4), new THREE.ShaderMaterial({
    vertexShader: coreGlowVertexShader, fragmentShader: coreGlowFragmentShader, uniforms: coreUniforms,
    transparent: true, blending: THREE.AdditiveBlending, depthWrite: false,
  }));
  coreGlowMesh.position.z = -0.05;
  orbGroup.add(coreGlowMesh);

  // The hologram sphere and the step ring in the orb's own space: the core glow's colour,
  // intensity and phase drive them, so a state change recolours them with the core. `margin` is
  // the room the mesh leaves round a ring for its halo and end points, which are a few pixels
  // wide whatever the ring's size: more of the ring's own units on a small ring.
  const buildRing = (spec: HudRingSpec, parent: THREE.Object3D, margin: number): HudRing => {
    const reach = spec.width + margin;
    const mesh = new THREE.Mesh(
      new THREE.RingGeometry(Math.max(0.01, spec.radius - reach), spec.radius + reach, 192, 1),
      new THREE.ShaderMaterial({
        vertexShader: hudRingVertexShader, fragmentShader: hudRingFragmentShader,
        uniforms: {
          uCoreColor: coreUniforms["uCoreColor"]!,
          uIntensity: coreUniforms["uIntensity"]!,
          uGlowPhase: coreUniforms["uGlowPhase"]!,
          uLinePx:    linePxUniform,
          uThin:      lineThinUniform,
          uDetail:    lineDetailUniform,
          uMinor:     { value: spec.minor ? 1 : 0 },
          uWeight:    { value: spec.weight ?? 1 },
          uRadius:    { value: spec.radius },
          uWidth:     { value: spec.width },
          uSphere:    { value: Math.hypot(spec.radius, spec.offset) },
          uOffset:    { value: spec.offset },
          uStrength:  { value: spec.strength },
          uKind:      { value: HUD_RING_KINDS.indexOf(spec.kind) },
          uTiles:     { value: spec.tiles },
          uArc:       { value: spec.arc },
          uSeed:      { value: spec.seed },
          uFlow:      { value: 0 },
          uBreath:    breathUniform,
          uWaveRadius: { value: Math.hypot(spec.radius, spec.offset) },
          uAssemble:  { value: 1 },
          uHot:       { value: spec.hot ?? 0 },
          // The dust's own colours, as the dust has them now: a state change recolours both.
          uTintNear:  dustUniforms["uPortalColorNear"]!,
          uTintFar:   dustUniforms["uPortalColorFar"]!,
          uTint:      lineTintUniform,
          uTintShare: { value: spec.tint ?? 0 },
        },
        transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
      }),
    );
    mesh.position.z = spec.offset;
    const lean = new THREE.Quaternion().setFromUnitVectors(RING_AXIS, new THREE.Vector3(...spec.normal).normalize());
    const pivot = new THREE.Group();
    pivot.quaternion.copy(lean);
    pivot.add(mesh);
    parent.add(pivot);
    return { pivot, mesh, spec, lean };
  };
  sphereFrames = SPHERE_FRAMES.map((frame) => {
    const group = new THREE.Group();
    const lean = new THREE.Quaternion().setFromUnitVectors(RING_AXIS, new THREE.Vector3(...frame.pole).normalize());
    group.quaternion.copy(lean);
    orbGroup.add(group);
    return {
      group, lean, speed: frame.speed,
      tumbleAxis: new THREE.Vector3(...frame.tumbleAxis).normalize(), tumbleSpeed: frame.tumbleSpeed,
    };
  });
  sphereRings = SPHERE_RINGS.map((spec) => buildRing(spec, sphereFrames[spec.frame]!.group, 0.14));
  stepRadius = props.ring.radius;
  stepGroup = new THREE.Group();
  stepGroup.scale.setScalar(ORB_SCALE * stepRadius);
  stepRings = STEP_RINGS.map((spec) => buildRing(spec, stepGroup, 0.06));
  for (const { mesh } of stepRings) mesh.visible = false;
  scene.add(stepGroup);

  // The page's controls: their nodes are built as the page names them (animate), in the orb's
  // units and outside its breath, with their orbit's plane as a group of its own.
  makeRing = buildRing;
  controlGroup = new THREE.Group();
  controlGroup.scale.setScalar(ORB_SCALE);
  controlOrbit = new THREE.Group();
  controlGroup.add(controlOrbit);
  scene.add(controlGroup);
  orbitLine = buildRing(CONTROL_ORBIT_RING, controlOrbit, 0.04);
  orbitLine.mesh.visible = false;
  suggestionOrbit = new THREE.Group();
  controlGroup.add(suggestionOrbit);
  suggestionArc = buildRing(SUGGESTION_ARC, suggestionOrbit, 0.03);
  suggestionArc.mesh.visible = false;

  // The dust: the body's clouds, each hanging in one of the sphere's frames so it turns with the
  // cage that holds it. The clouds share every uniform but their own frame's matrix, which the
  // pulses need to spread through the orb's space and not each cloud's own.
  const dust = buildDust();
  dustNodes = dust.nodes;
  dustClouds = dust.clouds.map((cloud) => {
    const frame = sphereFrames[cloud.frame]!.group;
    const points = new THREE.Points(buildDustGeometry(cloud), new THREE.ShaderMaterial({
      vertexShader: dustVS, fragmentShader: dustFS,
      uniforms: { ...dustUniforms, uFrame: { value: frame.matrix } },
      transparent: true, blending: THREE.AdditiveBlending, depthWrite: false,
    }));
    frame.add(points);
    return points;
  });

  sphereGroup = new THREE.Group();
  sphereGroup.add(new THREE.Points(buildSphereGeometry(), new THREE.ShaderMaterial({
    vertexShader: sphereVS, fragmentShader: sphereFS, uniforms: sphereUniforms,
    transparent: true, blending: THREE.AdditiveBlending, depthWrite: false,
  })));
  orbGroup.add(sphereGroup);

  orbitalPoints = new THREE.Points(buildOrbitalGeometry(), new THREE.ShaderMaterial({
    vertexShader: orbitalVertexShader, fragmentShader: orbitalFragmentShader, uniforms: orbitalUniforms,
    transparent: true, blending: THREE.AdditiveBlending, depthWrite: false,
  }));
  orbGroup.add(orbitalPoints);

  ambientPoints = new THREE.Points(buildAmbientGeometry(), new THREE.ShaderMaterial({
    vertexShader: ambientVertexShader, fragmentShader: ambientFragmentShader, uniforms: ambientUniforms,
    transparent: true, blending: THREE.AdditiveBlending, depthWrite: false,
  }));
  ambientPoints.frustumCulled = false;   // shooting star can start outside the static bounds
  orbGroup.add(ambientPoints);

  resizeObserver = new ResizeObserver(() => {
    const cw = canvas.clientWidth, ch = canvas.clientHeight;
    if (cw && ch) frameCanvas(cw, ch);
  });
  resizeObserver.observe(canvas);
  document.addEventListener("visibilitychange", handleVisibilityChange);

  startAnimation();
});

onUnmounted(() => {
  stopAnimation();
  document.removeEventListener("visibilitychange", handleVisibilityChange);
  resizeObserver?.disconnect();
  for (const cloud of dustClouds) {
    cloud.geometry.dispose();
    (cloud.material as THREE.Material).dispose();
  }
  dustClouds = [];
  const spherePoints = sphereGroup?.children[0] as THREE.Points | undefined;
  spherePoints?.geometry.dispose();
  (spherePoints?.material as THREE.Material | undefined)?.dispose();
  orbitalPoints?.geometry.dispose();
  (orbitalPoints?.material as THREE.Material | undefined)?.dispose();
  ambientPoints?.geometry.dispose();
  (ambientPoints?.material as THREE.Material | undefined)?.dispose();
  coreGlowMesh?.geometry.dispose();
  (coreGlowMesh?.material as THREE.Material | undefined)?.dispose();
  const pageRings = [...controlNodes.flatMap((node) => [...node.rings, node.arc]), ...(orbitLine ? [orbitLine] : []), ...(suggestionArc ? [suggestionArc] : [])];
  for (const { mesh } of [...sphereRings, ...stepRings, ...pageRings]) {
    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
  }
  sphereRings = [];
  stepRings = [];
  sphereFrames = [];
  controlNodes = [];
  orbitLine = null;
  suggestionArc = null;
  makeRing = null;
  renderer?.dispose();
});

// ─── aiState watcher ──────────────────────────────────────────────────────────
watch(() => props.aiState, (next) => {
  transitionSrc      = cloneVisuals(currentVisuals);
  transitionDst      = resolveVisuals(next);
  transitionStart    = -1;
  transitionProgress = 0;

  // Speeds feed phase accumulators, so even this hard switch stays jump-free.
  if (next === "criticalError") {
    nsShimmerSpeed = 0.05;
    nsPulseSpeed   = 0.1;
  } else {
    nsShimmerSpeed = NS_SHIMMER_SPEED;
    nsPulseSpeed   = NS_PULSE_SPEED;
  }
});
</script>
