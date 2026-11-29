/**
 * The headless Blender worker (docker/blender-worker): one model file and a job spec in, the
 * worker's report and the files it made out. The worker checks every value itself and runs only
 * its own fixed operations, so nothing here becomes Blender code.
 */
import { getConfig } from "../config/loader.js";

export interface BlenderEndpoint {
  baseUrl: string;
  jobTimeoutMs: number;
}

/** What the worker runs, in its own words (docker/blender-worker/server.py `validate`). */
export interface BlenderJobSpec {
  check_only?: boolean;
  repair?: boolean;
  rotate?: { x?: number; y?: number; z?: number };
  size?: { axis: "height" | "width" | "depth" | "max"; mm: number };
  watertight?: boolean;
  detail_mm?: number;
  flat_base_mm?: number;
  max_triangles?: number;
  quad_faces?: number;
  exports?: string[];
  previews?: boolean;
  name?: string;
}

export interface BlenderMeshReport {
  units: string;
  size: { width: number; depth: number; height: number };
  triangles: number;
  vertices: number;
  watertight: boolean;
  non_manifold_edges: number;
  open_edges: number;
  separate_parts: number;
  surface_area: number;
  volume: number | null;
  overhang_share: number;
  flat_base_area: number;
  has_texture: boolean;
  wall_thickness?: { thinnest: number; p5: number; median: number; samples: number };
}

export interface BlenderJobReport {
  steps: string[];
  exports: string[];
  preview: string | null;
  before: BlenderMeshReport;
  after?: BlenderMeshReport;
  quad_remesh?: { faces_before: number; faces_after: number; quads: number };
  log?: string[];
}

export interface BlenderJobFile {
  name: string;
  contentType: string;
  bytes: Buffer;
}

export class BlenderWorkerError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "BlenderWorkerError";
  }
}

export function blenderEndpoint(): BlenderEndpoint | null {
  const blender = getConfig().multimodal.blender;
  const baseUrl = blender.baseUrl.trim().replace(/\/+$/, "");
  return baseUrl ? { baseUrl, jobTimeoutMs: blender.jobTimeoutMs } : null;
}

export async function runBlenderJob(
  endpoint: BlenderEndpoint,
  model: { bytes: Uint8Array; filename: string },
  spec: BlenderJobSpec,
): Promise<{ report: BlenderJobReport; files: BlenderJobFile[] }> {
  const url = `${endpoint.baseUrl}/jobs?spec=${encodeURIComponent(JSON.stringify(spec))}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", "X-Model-Filename": model.filename },
      // A copy over its own ArrayBuffer: fetch takes no view of a shared or pooled one.
      body: new Uint8Array(model.bytes),
      signal: AbortSignal.timeout(endpoint.jobTimeoutMs),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new BlenderWorkerError(timedOut
      ? `the Blender worker did not answer within ${Math.round(endpoint.jobTimeoutMs / 1000)} s`
      : `the Blender worker cannot be reached: ${error instanceof Error ? error.message : String(error)}`);
  }
  const body = await response.json().catch(() => null) as
    | { report?: BlenderJobReport; files?: Array<{ name: string; contentType: string; data: string }>; error?: string }
    | null;
  if (!response.ok || !body?.report) {
    throw new BlenderWorkerError(body?.error ?? `the Blender worker answered HTTP ${response.status}`, response.status);
  }
  return {
    report: body.report,
    files: (body.files ?? []).map((file) => ({ name: file.name, contentType: file.contentType, bytes: Buffer.from(file.data, "base64") })),
  };
}
