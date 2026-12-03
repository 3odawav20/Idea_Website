/// <reference lib="webworker" />
import { composeEditedMask, paintMaskStroke, type MaskBrush } from '../engine/pipeline/manualMaskBrush';
import * as ort from 'onnxruntime-web/wasm';
import wasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';
import mjsUrl from 'onnxruntime-web/ort-wasm-simd-threaded.mjs?url';
import { runStage1Detection } from '../engine/pipeline/stage1Detect';
import {
  encodeImageSam,
  refineFloorStage2,
  refineFurnitureProtectionStage2,
  refineWallStage2,
  resolveExclusiveSurfaceMasks,
  safeDisposeTensor,
} from '../engine/pipeline/stage2RefineSam';
import { runStage3Morphology } from '../engine/pipeline/stage3Morphology';
import { refineRoomEdges } from '../engine/pipeline/refineRoomEdges';
import { alignFloorWallJoin } from '../engine/pipeline/alignFloorWallJoin';
import { SURFACE_TINT, tuneSurfaceMasks, type EdgeTuning } from '../engine/pipeline/edgeTuning';
import { loadOpenCVInWorker, warpSurfaceTextureOpenCV, type OpenCVApi } from '../engine/pipeline/stage4Perspective';
import { extractGrayscaleLightingMapWorker, upsampleMaskInWorker } from '../engine/pipeline/stage5LightingBlend';
import { closeRaster, readRaster, type RasterSource, type TransferableRaster } from '../engine/pipeline/rgbaUtil';
import type {
  BoundingBox,
  MemorySnapshot,
  Stage1Result,
  PipelineReport,
  SurfaceKind,
  TileInstallationSettings,
} from '../engine/pipeline/types';
import { createSampleRoomMasks, type SampleRoomId, type SampleRoomMasks } from '../engine/pipeline/sampleRoomMasks';

import { createModelAssetLoader, modelAssetSpecs } from './modelAssetLoader';

const scope = self as unknown as DedicatedWorkerGlobalScope;

const STAGE1_SEMANTIC_MODEL = 'segformer_b0_uint8.onnx';
const STAGE1_YOLO_MODEL = 'yolo11n_seg_uint8.onnx';
const STAGE2_ENCODER = 'mobilesam_encoder_uint8.onnx';
const STAGE2_DECODER = 'mobilesam_decoder_uint8.onnx';
const MODEL_LOAD_TIMEOUT_MS = 240_000;


// Bounded multi-core WASM SIMD thread count (up to 4 threads when crossOriginIsolated) and proxy = false
const hwCores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
// Mobile browsers have tighter WASM memory budgets, even when cross-origin isolated.
const mobileRuntime = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
const INFERENCE_TIMEOUT_MS = mobileRuntime ? 180_000 : 50_000;
const wasmThreads =
  !mobileRuntime && self.crossOriginIsolated ? Math.min(4, Math.max(2, hwCores)) : 1;
ort.env.wasm.wasmPaths = {
  wasm: new URL(wasmUrl, location.origin).href,
  mjs: new URL(mjsUrl, location.origin).href,
};
ort.env.wasm.numThreads = wasmThreads;
ort.env.wasm.proxy = false;

interface RuntimeSingleton {
  segformer?: ort.InferenceSession;
  yolo?: ort.InferenceSession;
  samEncoder?: ort.InferenceSession;
  samDecoder?: ort.InferenceSession;
  cv: OpenCVApi;
}

interface ActiveTileSlot {
  canvas: RasterSource | null;
  settings: TileInstallationSettings;
}

interface CachedRoomState {
  origW: number;
  origH: number;
  infW: number;
  infH: number;
  maskW: number;
  maskH: number;
  fullResRgba: Uint8ClampedArray;
  lightingMap: Uint8Array;
  floorAccepted: boolean;
  floorIoU: number;
  floorRejectionReason?: string;
  floorBinary: Uint8Array;
  floorAlpha: Uint8Array;
  wallAccepted: boolean;
  wallIoU: number;
  wallRejectionReason?: string;
  wallBinary: Uint8Array;
  wallAlpha: Uint8Array;
  wallComponentsBinary: Uint8Array[];
  wallComponentsAlpha: Uint8Array[];
  protectedMask: Uint8Array;
  tuningBase?: Pick<CachedRoomState, 'floorBinary' | 'wallBinary' | 'wallComponentsBinary' | 'protectedMask'>;
  edgeSoftness?: number;
  manualEdits?: Partial<Record<SurfaceKind, Int16Array>>;
  showMaskHighlight: boolean;
  lastReport: PipelineReport;
}

type WorkerJob =
  | {
      type: 'process-room';
      jobId: number;
      inferenceBitmap: TransferableRaster;
      fullResBitmap: TransferableRaster;
      origWidth: number;
      origHeight: number;
      showMaskHighlight: boolean;
      mainJsHeapBytes?: number;
      decoderMaxDim?: 512 | 1024;
      sampleRoom?: SampleRoomId;
      lowMemory?: boolean;
    }
  | {
      type: 'apply-texture';
      jobId: number;
      surface: SurfaceKind;
      tileBitmap?: TransferableRaster | null;
      settings: TileInstallationSettings;
      showMaskHighlight: boolean;
      mainJsHeapBytes?: number;
    }
  | {
      type: 'toggle-highlight';
      jobId: number;
      showMaskHighlight: boolean;
      mainJsHeapBytes?: number;
    }
  | {
      type: 'refine-edges';
      jobId: number;
      settings: EdgeTuning;
    }
  | { type: 'brush-mask'; jobId: number; surface: SurfaceKind; brush?: MaskBrush }
  | {
      type: 'export-masks';
      jobId: number;
    };

const DEFAULT_SETTINGS: TileInstallationSettings = {
  tileW: 60,
  tileH: 120,
  groutMm: 2,
  groutColor: '#b8b4ac',
  pattern: 'grid',
  lightingStrength: 90,
};

// FIX 3: Sessions created ONCE at worker startup and reused across all runs
let runtimePromise: Promise<RuntimeSingleton> | null = null;
let runtimeReady = false;
let cachedRoom: CachedRoomState | null = null;
let completedRuns = 0;
const memoryHistory: MemorySnapshot[] = [];

const activeTiles: Record<SurfaceKind, ActiveTileSlot> = {
  floor: { canvas: null, settings: { ...DEFAULT_SETTINGS } },
  wall: { canvas: null, settings: { ...DEFAULT_SETTINGS } },
};

// FIX 2: Worker processing lock + sequential job queue
let isProcessing = false;
const jobQueue: WorkerJob[] = [];

function emit(type: string, data: Record<string, unknown> = {}, transfer: Transferable[] = []) {
  scope.postMessage({ type, ...data }, transfer);
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`TIMEOUT_15S:${label}`));
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

const MODEL_CACHE_NAME = 'idea-wasm-models-v3';
const subtleCrypto = globalThis.crypto?.subtle;
const readModelAsset = createModelAssetLoader({
  fetchResponse: (url, init) => fetch(url, init),
  openCache: typeof caches !== 'undefined' ? () => caches.open(MODEL_CACHE_NAME) : undefined,
  digest: subtleCrypto ? async (bytes) => {
    const hash = await subtleCrypto.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
  } : undefined,
});

function fetchModelBytes(modelFile: string) {
  const spec = Object.hasOwn(modelAssetSpecs, modelFile) ? modelAssetSpecs[modelFile] : undefined;
  if (!spec) return Promise.reject(new Error(`Unknown model: ${modelFile}`));
  const url = new URL(`${import.meta.env.BASE_URL}models/${modelFile}`, self.location.origin);
  return readModelAsset(url.href, spec);
}

function prefetchModel(modelFile: string) {
  const pending = fetchModelBytes(modelFile);
  // The job may finish or fail before this model is consumed.
  void pending.catch(() => {});
  return pending;
}

async function createSessionOnce(
  modelFile: string,
  prefetchedBytes?: Promise<Uint8Array>,
): Promise<ort.InferenceSession> {
  return withTimeout(
    (async () => {
      const bytes = await (prefetchedBytes ?? fetchModelBytes(modelFile));
      return ort.InferenceSession.create(bytes, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
      });
    })(),
    MODEL_LOAD_TIMEOUT_MS,
    `load:${modelFile}`,
  );
}

function getRuntimeSingleton(): Promise<RuntimeSingleton> {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      if (mobileRuntime) {
        const cv = await withTimeout(loadOpenCVInWorker(import.meta.env.BASE_URL), MODEL_LOAD_TIMEOUT_MS, 'load:opencv.js');
        runtimeReady = true;
        emit('runtime-ready');
        return { cv };
      }
      const [segformer, yolo, samEncoder, samDecoder, cv] = await Promise.allSettled([
        createSessionOnce(STAGE1_SEMANTIC_MODEL),
        createSessionOnce(STAGE1_YOLO_MODEL),
        createSessionOnce(STAGE2_ENCODER),
        createSessionOnce(STAGE2_DECODER),
        withTimeout(loadOpenCVInWorker(import.meta.env.BASE_URL), MODEL_LOAD_TIMEOUT_MS, 'load:opencv.js'),
      ]);
      if (segformer.status === 'fulfilled' && yolo.status === 'fulfilled' &&
          samEncoder.status === 'fulfilled' && samDecoder.status === 'fulfilled' &&
          cv.status === 'fulfilled') {
        runtimeReady = true;
        emit('runtime-ready');
        return {
          segformer: segformer.value,
          yolo: yolo.value,
          samEncoder: samEncoder.value,
          samDecoder: samDecoder.value,
          cv: cv.value,
        };
      }
      // A successfully created session must not leak when a peer asset fails
      // and the visitor retries. OpenCV is managed by its own shared loader.
      await Promise.allSettled([segformer, yolo, samEncoder, samDecoder].flatMap((result) =>
        result.status === 'fulfilled' ? [result.value.release()] : [],
      ));
      const failure = [segformer, yolo, samEncoder, samDecoder, cv].find((result) => result.status === 'rejected');
      throw failure?.reason ?? new Error('Visualizer runtime could not initialize');
    })().catch((err) => {
      runtimePromise = null;
      runtimeReady = false;
      throw err;
    });
  }
  return runtimePromise;
}

interface RoomMaskCacheEntry {
  key: string;
  maskW: number;
  maskH: number;
  floorAccepted: boolean;
  floorIoU: number;
  floorRejectionReason?: string;
  floorBinary: Uint8Array;
  floorAlpha: Uint8Array;
  wallAccepted: boolean;
  wallIoU: number;
  wallRejectionReason?: string;
  wallBinary: Uint8Array;
  wallAlpha: Uint8Array;
  wallComponentsBinary: Uint8Array[];
  wallComponentsAlpha: Uint8Array[];
  protectedMask: Uint8Array;
  reportTemplate: PipelineReport;
}

const roomMaskLru: RoomMaskCacheEntry[] = [];

function computeRoomFingerprint(rgba: Uint8ClampedArray, w: number, h: number): string {
  let hash = 2166136261 >>> 0;
  const step = Math.max(4, Math.floor(rgba.length / 2048)) & ~3;
  for (let i = 0; i < rgba.length; i += step) {
    hash ^= rgba[i];
    hash = Math.imul(hash, 16777619) >>> 0;
    hash ^= rgba[i + 1] || 0;
    hash = Math.imul(hash, 16777619) >>> 0;
    hash ^= rgba[i + 2] || 0;
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return `${w}x${h}:${hash.toString(16)}`;
}

function recordMemory(cv: OpenCVApi | undefined, mainJsHeapBytes = 0): MemorySnapshot {
  completedRuns++;
  const perfMem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
  const usedJSHeapBytes = perfMem?.usedJSHeapSize || mainJsHeapBytes || 0;
  const cvWasmHeapBytes = cv?.HEAPU8?.buffer?.byteLength ?? 0;
  const snap: MemorySnapshot = {
    run: completedRuns,
    usedJSHeapBytes,
    usedJSHeapMB: Number((usedJSHeapBytes / (1024 * 1024)).toFixed(2)),
    cvWasmHeapBytes,
    cvWasmHeapMB: Number((cvWasmHeapBytes / (1024 * 1024)).toFixed(2)),
    ortNumThreads: Number(ort.env.wasm.numThreads || wasmThreads),
    timestampIso: new Date().toISOString(),
  };
  memoryHistory.push(snap);
  if (memoryHistory.length > 12) memoryHistory.shift();

  console.info(
    `[VisionWorker Memory Run #${snap.run}] usedJSHeapSize=${snap.usedJSHeapMB} MB (${snap.usedJSHeapBytes} B), cvWasmHeap=${snap.cvWasmHeapMB} MB, ort.env.wasm.numThreads=${snap.ortNumThreads}`,
  );
  if (snap.run >= 3) {
    console.info(
      `[VisionWorker 3-Run Memory Audit] Runs=${memoryHistory.map((m) => `#${m.run}:${m.usedJSHeapMB}MB`).join(' -> ')} | cvWasmHeap=${snap.cvWasmHeapMB}MB`,
    );
  }
  return snap;
}

function releasePreviousRoomBuffers() {
  if (!cachedRoom) return;
  cachedRoom.fullResRgba = new Uint8ClampedArray(0);
  cachedRoom.lightingMap = new Uint8Array(0);
  cachedRoom.floorBinary = new Uint8Array(0);
  cachedRoom.floorAlpha = new Uint8Array(0);
  cachedRoom.wallBinary = new Uint8Array(0);
  cachedRoom.wallAlpha = new Uint8Array(0);
  cachedRoom.wallComponentsBinary = [];
  cachedRoom.wallComponentsAlpha = [];
  cachedRoom.protectedMask = new Uint8Array(0);
  cachedRoom = null;
}

function renderFastProgressivePreview(
  infRgba: Uint8ClampedArray,
  infW: number,
  infH: number,
  wallMask: Uint8Array,
  floorMask: Uint8Array,
  maskW: number,
  maskH: number,
  showWall: boolean,
  showFloor: boolean,
): ArrayBuffer {
  const out = new Uint8ClampedArray(infRgba.length);
  out.set(infRgba);
  const columns = Int32Array.from({ length: infW }, (_, x) =>
    Math.min(maskW - 1, Math.floor(((x + .5) * maskW) / infW)));
  for (let y = 0; y < infH; y++) {
    const my = Math.min(maskH - 1, Math.floor(((y + 0.5) * maskH) / infH));
    const mRow = my * maskW;
    const oRow = y * infW;
    for (let x = 0; x < infW; x++) {
      const mIdx = mRow + columns[x];
      const p = (oRow + x) * 4;
      const isFloor = showFloor ? floorMask[mIdx] : 0;
      const isWall = showWall ? wallMask[mIdx] : 0;
      if (isFloor || isWall) {
        const tint = isFloor ? SURFACE_TINT.floor : SURFACE_TINT.wall;
        const opacity = .25 * (isFloor || isWall) / 255;
        for (let channel = 0; channel < 3; channel++) {
          out[p + channel] = out[p + channel] * (1 - opacity) + tint[channel] * opacity;
        }
      }
    }
  }
  return out.buffer;
}

function bitmapToRgbaAndClose(bitmap: TransferableRaster): { rgba: Uint8ClampedArray; width: number; height: number } {
  const width = bitmap.width;
  const height = bitmap.height;
  try {
    return { rgba: readRaster(bitmap), width, height };
  } finally {
    closeRaster(bitmap);
  }
}

/**
 * Render Stage 4 (OpenCV warpPerspective) + Stage 5 (Lighting Map + Feathered Alpha Blend)
 * completely inside the worker on the full-resolution original image.
 */
/** Subtract semantic obstacles using the actual final-resolution OpenCV mask. */
function subtractMask(cv: OpenCVApi, surface: Uint8Array, obstacle: Uint8Array, w: number, h: number): Uint8Array {
  const a = cv.matFromArray(h, w, cv.CV_8UC1, surface);
  const b = cv.matFromArray(h, w, cv.CV_8UC1, obstacle);
  const inv = new cv.Mat();
  try {
    cv.bitwise_not(b, inv);
    cv.bitwise_and(a, inv, a);
    return new Uint8Array(a.data);
  } finally { a.delete(); b.delete(); inv.delete(); }
}

/** Morphology repairs the wall silhouette before geometric contour fitting.
 * Restore protected openings and fixtures immediately after each operation. */
function repairTexturedWall(cv: OpenCVApi, wall: Uint8Array, blocked: Uint8Array, w: number, h: number): Uint8Array {
  const input = cv.matFromArray(h, w, cv.CV_8UC1, subtractMask(cv, wall, blocked, w, h));
  const closed = new cv.Mat(), opened = new cv.Mat();
  const closeKernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(25, 25));
  const openKernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5));
  try {
    cv.morphologyEx(input, closed, cv.MORPH_CLOSE, closeKernel);
    cv.morphologyEx(closed, opened, cv.MORPH_OPEN, openKernel);
    return subtractMask(cv, new Uint8Array(opened.data), blocked, w, h);
  } finally {
    input.delete(); closed.delete(); opened.delete(); closeKernel.delete(); openKernel.delete();
  }
}

/** Fit straight segments while limiting displacement near actual image boundaries. */
function smoothSurfaceContour(cv: OpenCVApi, mask: Uint8Array, obstacle: Uint8Array,
  w: number, h: number, epsilon: number): Uint8Array {
  const original = subtractMask(cv, mask, obstacle, w, h);
  const input = cv.matFromArray(h,w,cv.CV_8UC1,original);
  const out = cv.Mat.zeros(h,w,cv.CV_8UC1);
  const contours = new cv.MatVector();
  const hierarchy = new cv.Mat();
  const lower = new cv.Mat(), upper = new cv.Mat();
  const k = cv.getStructuringElement(cv.MORPH_ELLIPSE,new cv.Size(5,5));
  try {
    cv.findContours(input,contours,hierarchy,cv.RETR_CCOMP,cv.CHAIN_APPROX_SIMPLE);
    const parents=hierarchy.data32S;
    for (const hole of [false,true]) {
      for(let i=0;i<contours.size();i++){
        if((parents[i*4+3]!==-1)!==hole) continue;
        const contour=contours.get(i), approx=new cv.Mat(), v=new cv.MatVector();
        try {
          cv.approxPolyDP(contour, approx, epsilon * cv.arcLength(contour, true), true);
          v.push_back(approx.rows>=3?approx:contour);
          cv.fillPoly(out, v, new cv.Scalar(hole ? 0 : 255), cv.LINE_8);
        } finally {v.delete();approx.delete();contour.delete();}
      }
    }
    cv.erode(input,lower,k);
    cv.dilate(input,upper,k);
    cv.bitwise_or(out,lower,out);
    cv.bitwise_and(out,upper,out);
    return subtractMask(cv,new Uint8Array(out.data),obstacle,w,h);
  } finally {input.delete();out.delete();contours.delete();hierarchy.delete();lower.delete();upper.delete();k.delete();}
}

function unionMasks(cv: OpenCVApi, left: Uint8Array, right: Uint8Array, w: number, h: number): Uint8Array {
  const a = cv.matFromArray(h, w, cv.CV_8UC1, left);
  const b = cv.matFromArray(h, w, cv.CV_8UC1, right);
  try {
    cv.bitwise_or(a, b, a);
    return new Uint8Array(a.data);
  } finally { a.delete(); b.delete(); }
}

/** Assign repaired wall pixels to their nearest existing plane, without overlap. */
function distributeWallPixels(wall: Uint8Array, components: Uint8Array[], w: number, h: number,
  preserveIndices = false): Uint8Array[] {
  if (components.length < 2) return [wall];
  const labels = new Uint16Array(wall.length);
  const queue = new Int32Array(wall.length);
  let end = 0;
  for (let c = 0; c < components.length; c++) {
    for (let i = 0; i < wall.length; i++) {
      if (wall[i] && components[c][i] && !labels[i]) {
        labels[i] = c + 1;
        queue[end++] = i;
      }
    }
  }
  const add = (i: number, label: number) => {
    if (!wall[i] || labels[i]) return;
    labels[i] = label;
    queue[end++] = i;
  };
  for (let head = 0; head < end; head++) {
    const i = queue[head], x = i % w, label = labels[i];
    if (x > 0) add(i - 1, label);
    if (x < w - 1) add(i + 1, label);
    if (i >= w) add(i - w, label);
    if (i < (h - 1) * w) add(i + w, label);
  }
  const output = components.map(() => new Uint8Array(wall.length));
  const detached = new Uint8Array(wall.length);
  for (let i = 0; i < wall.length; i++) {
    if (!wall[i]) continue;
    (labels[i] ? output[labels[i] - 1] : detached)[i] = 255;
  }
  if (detached.some(Boolean)) output.push(detached);
  return preserveIndices ? output : output.filter((component) => component.some(Boolean));
}

type FixtureBox = { source: 'segformer' | 'yolo'; className: string; box: BoundingBox };

function detectFixtureBoxes(stage: Stage1Result): { cabinets: FixtureBox[]; sinks: FixtureBox[] } {
  const cabinets: FixtureBox[] = [], sinks: FixtureBox[] = [];
  for (const region of stage.regions) {
    const name = region.className.trim();
    const sink = region.source === 'segformer'
      ? region.classId === 47 : region.classId === 71 || /\b(sink|basin)\b/i.test(name);
    const cabinet = region.source === 'segformer'
      ? region.classId === 10 || region.classId === 44 : /\b(cabinet|vanity)\b/i.test(name);
    if (!sink && !cabinet) continue;
    const [x0, y0, x1, y1] = region.bbox;
    const box: BoundingBox = [
      Math.max(0, Math.floor(x0)), Math.max(0, Math.floor(y0)),
      Math.min(stage.width, Math.ceil(x1)), Math.min(stage.height, Math.ceil(y1)),
    ];
    if (box[2] > box[0] && box[3] > box[1]) {
      (sink ? sinks : cabinets).push({ source: region.source, className: name, box });
    }
  }
  return { cabinets, sinks };
}

/** Use both frame edges to expand bright window panes to an enclosed opening. */
function expandBrightOpenings(cv: OpenCVApi, gray: InstanceType<OpenCVApi['Mat']>,
  bright: InstanceType<OpenCVApi['Mat']>, openingsMask: InstanceType<OpenCVApi['Mat']>, w: number, h: number): number {
  const edges = new cv.Mat(), lines = new cv.Mat(), hierarchy = new cv.Mat();
  const contours = new cv.MatVector();
  try {
    cv.Canny(gray, edges, 28, 85);
    cv.HoughLinesP(edges, lines, 1, Math.PI / 180, 20, Math.max(16, Math.round(w * .068)), 7);
    cv.findContours(bright, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
    const segments = lines.data32S;
    const tolerance = Math.max(4, Math.round(h * .025));
    let openings = 0;
    for (let i = 0; i < contours.size(); i++) {
      const contour = contours.get(i);
      let pane: ReturnType<OpenCVApi['boundingRect']>;
      try { pane = cv.boundingRect(contour); } finally { contour.delete(); }
      if (pane.height < h * .08 || pane.height > h * .60 || pane.width > w * .48) continue;
      const right = pane.x + pane.width, bottom = pane.y + pane.height;
      const edgeAt = (y: number) => {
        let best: { x0: number; x1: number; y: number } | null = null;
        let bestLength = 0;
        for (let j = 0; j + 3 < segments.length; j += 4) {
          const x0 = Math.min(segments[j], segments[j + 2]), x1 = Math.max(segments[j], segments[j + 2]);
          const dy = Math.abs(segments[j + 1] - segments[j + 3]);
          const lineY = (segments[j + 1] + segments[j + 3]) * .5;
          const length = x1 - x0;
          if (length <= bestLength || dy > length * .12 || Math.abs(lineY - y) > tolerance ||
              x0 > right + tolerance || x1 < pane.x - tolerance) continue;
          best = { x0, x1, y: lineY };
          bestLength = length;
        }
        return best;
      };
      const top = edgeAt(pane.y), base = edgeAt(bottom);
      const pad = Math.max(3, Math.round(h * .015));
      let left = Math.min(pane.x, top?.x0 ?? pane.x, base?.x0 ?? pane.x);
      let end = Math.max(right, top?.x1 ?? right, base?.x1 ?? right);
      let topY = top?.y ?? pane.y, bottomY = base?.y ?? bottom;
      const frameHeight = bottomY - topY;
      if (!top || !base || frameHeight < h * .07 || end - left < frameHeight * .6 ||
          end - left > Math.min(w * .53, frameHeight * 2.8)) {
        // Narrow panes can survive the opening operation without both horizontal
        // rails. Use the nearest vertical runs that span most of this pane.
        const limit = Math.round(pane.height * 1.9);
        const minRun = Math.round(pane.height * .48);
        const edgeData = edges.data;
        const hasRail = (x: number) => {
          let hits = 0;
          for (let y = pane.y; y < bottom; y++) {
            const i = y * w + x;
            if (edgeData[i - 1] || edgeData[i] || edgeData[i + 1]) hits++;
          }
          return hits >= minRun;
        };
        left = pane.x;
        end = right;
        for (let x = Math.max(1, right - limit); x < pane.x; x++) {
          if (hasRail(x)) { left = x; break; }
        }
        for (let x = Math.min(w - 2, right + Math.round(pane.height * .24)); x >= right; x--) {
          if (hasRail(x)) { end = x; break; }
        }
        if (left >= pane.x || end <= right || end - left < pane.height * .7) continue;
        topY = pane.y;
        bottomY = bottom;
      }
      const sidePad = Math.max(2, Math.round(w * .005));
      cv.rectangle(openingsMask, new cv.Point(Math.max(0, left - sidePad), Math.max(0, Math.floor(topY) - pad)),
        new cv.Point(Math.min(w - 1, end + sidePad), Math.min(h - 1, Math.ceil(bottomY) + pad)), new cv.Scalar(255), -1);
      openings++;
    }
    return openings;
  } finally { edges.delete(); lines.delete(); hierarchy.delete(); contours.delete(); }
}

/** Fit ceiling planes where three connected architectural edges are visible. */
function drawPerspectiveCeiling(cv: OpenCVApi, gray: InstanceType<OpenCVApi['Mat']>,
  mask: InstanceType<OpenCVApi['Mat']>, w: number, h: number, referenceY: number): boolean {
  const edges = new cv.Mat(), lines = new cv.Mat(), shapes = new cv.MatVector();
  let polygon: InstanceType<OpenCVApi['Mat']> | null = null;
  try {
    type Edge = { x0: number; x1: number; slope: number; intercept: number; length: number };
    const segments: Edge[] = [];
    for (const [low, high] of [[28, 88], [20, 65], [38, 115]]) {
      cv.Canny(gray, edges, low, high);
      cv.HoughLinesP(edges, lines, 1, Math.PI / 180, 24, Math.max(22, Math.round(w * .082)), 10);
      const values = lines.data32S;
      for (let i = 0; i + 3 < values.length; i += 4) {
        let x0 = values[i], y0 = values[i + 1], x1 = values[i + 2], y1 = values[i + 3];
        if (x1 < x0) { [x0, x1] = [x1, x0]; [y0, y1] = [y1, y0]; }
        if (x1 - x0 < w * .075 || Math.max(y0, y1) > h * .41) continue;
        const slope = (y1 - y0) / (x1 - x0);
        segments.push({ x0, x1, slope, intercept: y0 - slope * x0, length: Math.hypot(x1 - x0, y1 - y0) });
      }
    }
    const yAt = (edge: Edge, x: number) => edge.intercept + edge.slope * x;
    const intersection = (a: Edge, b: Edge) => (b.intercept - a.intercept) / (a.slope - b.slope);
    const mids = segments.filter((e) => Math.abs(e.slope) < .09 && e.x1 - e.x0 >= w * .17 &&
      e.x0 > w * .27 && e.x1 > w * .60 && e.x1 < w * .90 &&
      Math.abs(yAt(e, (e.x0 + e.x1) / 2) - referenceY) < h * .13);
    let best: { left: Edge; mid: Edge; right: Edge; a: number; b: number; score: number } | null = null;
    for (const mid of mids) {
      for (const left of segments) {
        if (left.slope < .12 || left.slope > .74 || left.x0 > w * .23 || left.x1 < w * .28) continue;
        const a = intersection(left, mid);
        if (a < w * .31 || a > w * .57 || Math.abs(left.x1 - a) > w * .14 || Math.abs(mid.x0 - a) > w * .17) continue;
        for (const right of segments) {
          if (right.slope > -.22 || right.slope < -2.4 || right.x0 < w * .57 || right.x1 < w * .83) continue;
          const b = intersection(mid, right);
          if (b < w * .60 || b > w * .91 || b - a < w * .18 ||
              Math.abs(mid.x1 - b) > w * .15 || Math.abs(right.x0 - b) > w * .10) continue;
          const centreY = yAt(mid, (a + b) / 2);
          const score = mid.length + left.length + right.length - Math.abs(a - left.x1) -
            Math.abs(b - right.x0) - 4 * Math.abs(centreY - referenceY);
          if (!best || score > best.score) best = { left, mid, right, a, b, score };
        }
      }
    }
    if (!best) return false;
    const pad = Math.max(2, Math.round(h * .012));
    const xA = Math.round(best.a), xB = Math.round(best.b);
    const edgeY = (e: Edge, x: number) => Math.max(0, Math.min(h - 1, Math.round(yAt(e, x)) + pad));
    const rightEdge = best.right.intercept + pad + best.right.slope * (w - 1) < 0
      ? Math.max(xB, Math.min(w - 1, Math.round(-(best.right.intercept + pad) / best.right.slope))) : w - 1;
    polygon = cv.matFromArray(5, 1, cv.CV_32SC2, [
      0, 0, rightEdge, edgeY(best.right, rightEdge), xB, edgeY(best.mid, xB),
      xA, edgeY(best.mid, xA), 0, edgeY(best.left, 0),
    ]);
    if (rightEdge === w - 1 && edgeY(best.right, rightEdge) > 0) {
      const top = cv.matFromArray(6, 1, cv.CV_32SC2, [
        0, 0, w - 1, 0, w - 1, edgeY(best.right, w - 1), xB, edgeY(best.mid, xB),
        xA, edgeY(best.mid, xA), 0, edgeY(best.left, 0),
      ]);
      polygon.delete();
      polygon = top;
    }
    shapes.push_back(polygon);
    cv.fillPoly(mask, shapes, new cv.Scalar(255), cv.LINE_8);
    return true;
  } finally { polygon?.delete(); shapes.delete(); edges.delete(); lines.delete(); }
}

function resizeStructuralPhoto(cv: OpenCVApi, original: Uint8ClampedArray, iw: number, ih: number,
  current: Uint8ClampedArray, w: number, h: number): Uint8ClampedArray {
  if ((iw === w && ih === h) || iw * ih > 3_000_000) return current;
  const source = new cv.Mat(ih, iw, cv.CV_8UC4), downscaled = new cv.Mat();
  try {
    source.data.set(original);
    cv.resize(source, downscaled, new cv.Size(w, h), 0, 0, cv.INTER_AREA);
    return new Uint8ClampedArray(downscaled.data);
  } finally { source.delete(); downscaled.delete(); }
}

/** Only snap ceiling columns supported by both the photo and the ceiling mask. */
function snapCeilingEdges(cv: OpenCVApi, edges: InstanceType<OpenCVApi['Mat']>,
  ceil: InstanceType<OpenCVApi['Mat']>, semanticCeiling: Uint8Array, w: number, h: number): number {
  const lines = new cv.Mat();
  let ceilingColumns = 0;
  try {
    cv.HoughLinesP(edges, lines, 1, Math.PI / 180, Math.max(18, Math.round(w * .035)),
      Math.max(20, Math.round(w * .10)), Math.max(4, Math.round(w * .025)));
    ceil.data.set(semanticCeiling);
    const seam=new Int32Array(w);seam.fill(-1);
    for(let x=0;x<w;x++){
      if(!semanticCeiling[x]&&!semanticCeiling[w+x]&&!semanticCeiling[2*w+x])continue;
      let last=-1,gap=0;
      for(let y=0;y<Math.floor(h*.40);y++){if(semanticCeiling[y*w+x]){last=y;gap=0;}else if(++gap>5)break;}
      seam[x]=last;
    }
    const tol=Math.max(4,Math.round(h*.035)),chosen=new Float32Array(w),scores=new Float32Array(w);chosen.fill(-1);scores.fill(-Infinity);
    const d=lines.data32S;
    for(let i=0;i+3<d.length;i+=4){
      let x1=d[i],y1=d[i+1],x2=d[i+2],y2=d[i+3];
      if(x1>x2){[x1,x2]=[x2,x1];[y1,y2]=[y2,y1];}
      const dx=x2-x1,dy=y2-y1;
      if(dx<w*.09||Math.abs(dy)>dx*1.4||Math.max(y1,y2)>h*.40)continue;
      let good=0,total=0,err=0;
      for(let x=x1;x<=x2;x+=2){
        if(x<0||x>=w)continue;total++;
        const y=Math.round(y1+(x-x1)*dy/dx);
        if(seam[x]>=0&&Math.abs(seam[x]-y)<=tol){good++;err+=Math.abs(seam[x]-y);}
      }
      if(total<6||good/total<.7)continue;
      const score=good/total-err/good/(2*tol)+dx/w*.15;
      for(let x=Math.max(0,x1);x<=Math.min(w-1,x2);x++){
        const y=y1+(x-x1)*dy/dx;
        if(seam[x]<0||Math.abs(seam[x]-y)>tol)continue;
        if(score>scores[x]){scores[x]=score;chosen[x]=y;}
      }
    }
    for(let x=0;x<w;x++)if(chosen[x]>=0){
      cv.rectangle(ceil,new cv.Point(x,0),new cv.Point(x,Math.min(h-1,Math.round(chosen[x]))),new cv.Scalar(255),-1);ceilingColumns++;
    }
    return ceilingColumns;
  } finally {
    lines.delete();
  }
}

/** Detect structural obstacles directly from the working image. */
function hardStructuralCuts(cv: OpenCVApi, rgba: Uint8ClampedArray, stage: Stage1Result) {
  const { width: w, height: h } = stage;
  const ceil = cv.Mat.zeros(h, w, cv.CV_8UC1);
  const floorGuard = cv.Mat.zeros(h, w, cv.CV_8UC1);
  const src = new cv.Mat(h, w, cv.CV_8UC4);
  const gray = new cv.Mat(), edges = new cv.Mat(), lines = new cv.Mat();
  const brightMask = new cv.Mat(), darkMask = new cv.Mat(), closedDark = new cv.Mat();
  const openingsMask = cv.Mat.zeros(h, w, cv.CV_8UC1);
  const darkContours = new cv.MatVector(), hierarchy = new cv.Mat();
  const brightKernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(15, 15));
  const darkKernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5));
  let fixtureRects = 0;
  try {
    src.data.set(rgba);
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    cv.Canny(gray, edges, 50, 150);
    cv.HoughLinesP(edges, lines, 1, Math.PI / 180, 50, w * .3, 20);

    let ceilingY = Math.floor(h * .15);
    let maxLen = 0;
    const segments = lines.data32S;
    for (let i = 0; i + 3 < segments.length; i += 4) {
      let x1 = segments[i], y1 = segments[i + 1], x2 = segments[i + 2], y2 = segments[i + 3];
      if (x2 < x1) { [x1, x2] = [x2, x1]; [y1, y2] = [y2, y1]; }
      const length = Math.hypot(x2 - x1, y2 - y1);
      const angle = Math.abs(Math.atan2(y2 - y1, x2 - x1) * 180 / Math.PI);
      if (angle < 10 && y1 < h * .35 && length > maxLen) {
        maxLen = length;
        ceilingY = Math.max(y1, y2);
      }
    }
    const perspectiveCeiling = drawPerspectiveCeiling(cv, gray, ceil, w, h, ceilingY);
    const ceilingColumns = perspectiveCeiling ? w : snapCeilingEdges(cv, edges, ceil, stage.ceilingMask, w, h);

    cv.threshold(gray, brightMask, 200, 255, cv.THRESH_BINARY);
    cv.morphologyEx(brightMask, brightMask, cv.MORPH_OPEN, brightKernel);
    const openingRects = expandBrightOpenings(cv, gray, brightMask, openingsMask, w, h);

    cv.threshold(gray, darkMask, 50, 255, cv.THRESH_BINARY_INV);
    // Join gaps between nearby parts of the screen and its dark bezel.
    cv.morphologyEx(darkMask, closedDark, cv.MORPH_CLOSE, darkKernel);
    cv.findContours(closedDark, darkContours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
    const darkFixtureBoxes: BoundingBox[] = [];
    for (let i = 0; i < darkContours.size(); i++) {
      const contour = darkContours.get(i);
      try {
        const rect = cv.boundingRect(contour);
        if (rect.width > w * .1 && rect.height > h * .2 && rect.x > w * .6) {
          const silhouette = new cv.Mat(), polygons = new cv.MatVector();
          try {
            cv.convexHull(contour, silhouette, false, true);
            polygons.push_back(silhouette);
            cv.fillPoly(floorGuard, polygons, new cv.Scalar(255), cv.LINE_8);
          } finally { silhouette.delete(); polygons.delete(); }
          darkFixtureBoxes.push([rect.x, rect.y, rect.x + rect.width, rect.y + rect.height]);
          fixtureRects++;
        }
      } finally { contour.delete(); }
    }

    return {
      ceiling: new Uint8Array(ceil.data),
      floorGuard: new Uint8Array(floorGuard.data),
      brightOpenings: new Uint8Array(openingsMask.data),
      fixtureRects, ceilingY, ceilingColumns, perspectiveCeiling, openingRects, darkFixtureBoxes,
    };
  } finally {
    ceil.delete(); floorGuard.delete(); src.delete(); gray.delete(); edges.delete(); lines.delete();
    brightMask.delete(); darkMask.delete(); closedDark.delete(); darkContours.delete(); hierarchy.delete();
    brightKernel.delete(); darkKernel.delete(); openingsMask.delete();
  }
}

/** Complete a recessed shelf only when its photographed rails agree with the
 * opening already identified by foreground segmentation. */
function detectSupportedWallRecesses(cv: OpenCVApi, rgba: Uint8ClampedArray, stage: Stage1Result,
  foreground: Uint8Array): { mask: Uint8Array; boxes: BoundingBox[] } {
  const { width: w, height: h, wallMask } = stage;
  const src = new cv.Mat(h, w, cv.CV_8UC4), gray = new cv.Mat(), edges = new cv.Mat(), lines = new cv.Mat();
  const mask = cv.Mat.zeros(h, w, cv.CV_8UC1);
  const boxes: BoundingBox[] = [];
  const admitted = (x: number, y: number) => x > 1 && x < w - 2 && y > 2 && y < h - 3;
  try {
    src.data.set(rgba);
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    cv.Canny(gray, edges, 25, 90);
    cv.HoughLinesP(edges, lines, 1, Math.PI / 180, 15, Math.max(12, Math.round(w * .03125)), 4);
    const segments = lines.data32S, edge = edges.data;
    const railNear = (x: number, top: number, bottom: number) => {
      let position = x, hits = 0;
      for (let xx = Math.max(2, x - 5); xx <= Math.min(w - 3, x + 5); xx++) {
        let value = 0;
        for (let y = top; y < bottom; y++) {
          const i = y * w + xx;
          if (edge[i - 1] || edge[i] || edge[i + 1]) value++;
        }
        if (value > hits) { hits = value; position = xx; }
      }
      return { position, hits };
    };
    for (let i = 0; i + 3 < segments.length; i += 4) {
      const x0 = Math.min(segments[i], segments[i + 2]), x1 = Math.max(segments[i], segments[i + 2]);
      const y0 = segments[i + 1], y1 = segments[i + 3];
      const span = x1 - x0, bottom = Math.round((y0 + y1) / 2);
      if (span < w * .065 || span > w * .28 || Math.abs(y0 - y1) > 2 ||
          x0 < w * .075 || x1 > w * .92 || bottom < h * .23 || bottom > h * .72) continue;
      let top = -1;
      for (let j = 0; j + 3 < segments.length; j += 4) {
        const ax = segments[j], bx = segments[j + 2], edgeTop = Math.min(segments[j + 1], segments[j + 3]);
        const edgeBase = Math.max(segments[j + 1], segments[j + 3]);
        const height = bottom - edgeTop;
        if (Math.abs(ax - bx) > 2 || Math.min(Math.abs(ax - x0), Math.abs(ax - x1)) > 6 ||
            Math.abs(edgeBase - bottom) > 4 || height < Math.max(h * .045, span * .14) || height > span * .65) continue;
        if (top < 0 || edgeTop < top) top = edgeTop;
      }
      if (top < 0 || !admitted(x0, top) || !admitted(x1, bottom)) continue;
      const left = railNear(x0, top, bottom), right = railNear(x1, top, bottom);
      const height = bottom - top, width = right.position - left.position;
      if (width < 12 || Math.min(left.hits, right.hits) < height * .34) continue;
      let topEdge = 0, protectedInside = 0, wallOutside = 0, sampled = 0;
      for (let x = left.position + 2; x < right.position - 1; x++) {
        const i = top * w + x;
        if (edge[i - w] || edge[i] || edge[i + w] || edge[i + 2 * w]) topEdge++;
        for (let dy = 3; dy < height * .6; dy += 2) {
          if (foreground[(top + dy) * w + x]) protectedInside++;
          sampled++;
        }
        if (wallMask[(bottom + 3) * w + x]) wallOutside++;
      }
      if (topEdge < width * .28 || protectedInside < sampled * .38 || wallOutside < width * .46) continue;
      if (boxes.some(([a, b, c, d]) => left.position < c && right.position > a && top < d && bottom > b)) continue;
      const box: BoundingBox = [left.position, top, right.position + 1, bottom + 1];
      cv.rectangle(mask, new cv.Point(box[0], box[1]), new cv.Point(box[2] - 1, box[3] - 1), new cv.Scalar(255), -1);
      boxes.push(box);
    }
    return { mask: new Uint8Array(mask.data), boxes };
  } finally { src.delete(); gray.delete(); edges.delete(); lines.delete(); mask.delete(); }
}

/** Use filtered scene illumination to shade only the new tile, then copy it
 * through the binary mask. The original texture never contributes to tile RGB. */
function copyOpaqueTile(cv: OpenCVApi, target: InstanceType<OpenCVApi['Mat']>,
  rgba: Uint8ClampedArray, mask: Uint8Array, light: Uint8Array, lightingStrength: number, edgeAlpha?: Uint8Array): void {
  const texture = new cv.Mat(target.rows, target.cols, cv.CV_8UC4);
  const selection = cv.matFromArray(target.rows, target.cols, cv.CV_8UC1, mask);
  try {
    texture.data.set(rgba);
    const histogram = new Uint32Array(256);
    let selected = 0;
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue;
      histogram[light[i]]++;
      selected++;
    }
    let reference = 160;
    for (let value = 0, total = 0; value < 256 && selected; value++) {
      total += histogram[value];
      if (total >= Math.ceil(selected * .72)) { reference = Math.max(36, value); break; }
    }
    const strength = Math.max(0, Math.min(1, lightingStrength / 100));
    const rgb = texture.data;
    const background = target.data;
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue;
      const k = i * 4;
      const illumination = Math.max(.35, Math.min(1.10, light[i] / reference));
      const gain = 1 + (illumination - 1) * strength;
      const opacity = edgeAlpha ? edgeAlpha[i] / 255 : 1;
      for (let channel = 0; channel < 3; channel++) {
        const value = Math.min(255, rgb[k + channel] * gain);
        rgb[k + channel] = Math.round(value * opacity + background[k + channel] * (1 - opacity));
      }
      rgb[k + 3] = opacity === 1 ? 255 : background[k + 3];
    }
    texture.copyTo(target, selection);
  } finally { texture.delete(); selection.delete(); }
}

function renderFullResFrameInWorker(
  cv: OpenCVApi,
  room: CachedRoomState,
  includeWall: boolean,
  includeFloor: boolean,
  includeHighlightOverlay: boolean,
): { frameBuffer: ArrayBuffer; stage4Ms: number; stage5Ms: number } {
  const { origW, origH, maskW, maskH } = room;
  const floorEdits = room.manualEdits?.floor;
  const wallEdits = room.manualEdits?.wall;
  const floor = floorEdits && composeEditedMask(
    includeHighlightOverlay || room.edgeSoftness ? room.floorAlpha : room.floorBinary, floorEdits, room.protectedMask,
  );
  const wall = wallEdits && composeEditedMask(
    includeHighlightOverlay || room.edgeSoftness ? room.wallAlpha : room.wallBinary, wallEdits, room.protectedMask,
  );
  if (includeHighlightOverlay) {
    const frameBuffer = renderFastProgressivePreview(
      room.fullResRgba, origW, origH, wall?.alpha ?? room.wallAlpha, floor?.alpha ?? room.floorAlpha, maskW, maskH, includeWall, includeFloor,
    );
    return { frameBuffer, stage4Ms: 0, stage5Ms: 0 };
  }
  const wallTile = activeTiles.wall;
  const floorTile = activeTiles.floor;
  const showWall = includeWall && room.wallAccepted && wallTile.canvas;
  const showFloor = includeFloor && room.floorAccepted && floorTile.canvas;
  if (!showWall && !showFloor) {
    return { frameBuffer: room.fullResRgba.slice().buffer as ArrayBuffer, stage4Ms: 0, stage5Ms: 0 };
  }

  let stage4Ms = 0, stage5Ms = 0;
  if (room.lightingMap.length !== origW * origH) {
    const started = performance.now();
    room.lightingMap = extractGrayscaleLightingMapWorker(cv, room.fullResRgba, origW, origH);
    stage5Ms += performance.now() - started;
  }

  const frame = new cv.Mat(origH, origW, cv.CV_8UC4);
  const toOutput = (mask: Uint8Array) => upsampleMaskInWorker(mask, maskW, maskH, origW, origH, false);
  const protectedPixels = toOutput(room.protectedMask);
  const floorPixels = toOutput(room.floorBinary);
  const floorSoftness = room.edgeSoftness || floor
    ? upsampleMaskInWorker(floor?.alpha ?? room.floorAlpha, maskW, maskH, origW, origH, true) : undefined;
  const wallSoftness = room.edgeSoftness || wall
    ? upsampleMaskInWorker(wall?.alpha ?? room.wallAlpha, maskW, maskH, origW, origH, true) : undefined;
  try {
    frame.data.set(room.fullResRgba);
    function renderSurface(mask: Uint8Array, geometry: Uint8Array, surface: SurfaceKind,
      canvas: RasterSource, settings: TileInstallationSettings) {
      if (!mask.some(Boolean)) return;
      const warped = warpSurfaceTextureOpenCV(cv, geometry, maskW, maskH, origW, origH, canvas, surface, settings);
      if (!warped) return;
      stage4Ms += warped.stage4Ms;
      const started = performance.now();
      const renderedMask = subtractMask(cv, toOutput(mask), protectedPixels, origW, origH);
      const selection = surface === 'wall' ? subtractMask(cv, renderedMask, floorPixels, origW, origH) : renderedMask;
      copyOpaqueTile(cv, frame, warped.warpedRgba, selection, room.lightingMap, settings.lightingStrength,
        surface === 'floor' ? floorSoftness : wallSoftness);
      stage5Ms += performance.now() - started;
    }

    if (showWall) {
      const wallPlanes = room.wallComponentsBinary.length ? room.wallComponentsBinary : [room.wallBinary];
      const planes = wall ? distributeWallPixels(wall.binary, wallPlanes, maskW, maskH, true) : wallPlanes;
      planes.forEach((plane, index) => renderSurface(plane,
        room.tuningBase?.wallComponentsBinary[index] ?? wallPlanes[index] ?? plane, 'wall', showWall, wallTile.settings));
    }
    if (showFloor) renderSurface(floor?.binary ?? room.floorBinary, room.tuningBase?.floorBinary ?? room.floorBinary,
      'floor', showFloor, floorTile.settings);
    return { frameBuffer: new Uint8ClampedArray(frame.data).buffer, stage4Ms, stage5Ms };
  } finally { frame.delete(); }
}

// A guided preview must not await inference model downloads or OpenCV.
function completeSampleRoom(
  job: Extract<WorkerJob, { type: 'process-room' }>,
  masks: SampleRoomMasks, maskW: number, maskH: number, started: number,
) {
  const full = bitmapToRgbaAndClose(job.fullResBitmap);
  const infW = job.inferenceBitmap.width;
  const infH = job.inferenceBitmap.height;
  closeRaster(job.inferenceBitmap);
  const floorAccepted = masks.floor.some(Boolean);
  const wallAccepted = masks.wall.some(Boolean);
  const wallRejectionReason = wallAccepted ? undefined : 'No exposed architectural wall in this sample.';
  const buffer = job.showMaskHighlight
    ? renderFastProgressivePreview(full.rgba, full.width, full.height,
      masks.wall, masks.floor, maskW, maskH, wallAccepted, floorAccepted)
    : full.rgba.slice().buffer;
  const elapsed = Math.round(performance.now() - started);
  const report: PipelineReport = {
    provider: 'wasm',
    surfaceSource: 'annotated-sample',
    numThreads: Number(ort.env.wasm.numThreads || wasmThreads),
    proxy: Boolean(ort.env.wasm.proxy),
    models: { stage1Semantic: '', stage1Yolo: '', stage2Encoder: '', stage2Decoder: '', quantization: 'uint8' },
    originalSize: [full.width, full.height],
    inferenceInputSize: [0, 0],
    workingSize: [maskW, maskH],
    decoderGridSize: [0, 0],
    outputSize: [full.width, full.height],
    segformer_ms: 0, yolo_ms: 0, stage1_ms: 0,
    mobilesam_encoder_ms: 0, mobilesam_decoder_ms: 0, stage2_ms: 0,
    stage3_ms: 0, stage4_ms: 0, stage5_ms: 0,
    total_detection_ms: elapsed, total_pipeline_ms: elapsed,
    ttaApplied: false, yoloInstancesDetected: 0,
    // IoU is intentionally unset in substance (protocol uses a numeric zero):
    // these are authored masks, not measurements against independent ground truth.
    floorIoU: 0, floorAccepted,
    wallIoU: 0, wallAccepted, wallRejectionReason,
    detectedClasses: {},
    regionsDetected: (floorAccepted ? 1 : 0) + masks.wallPlanes.length,
    memory: recordMemory(undefined, job.mainJsHeapBytes),
    memoryHistory: [...memoryHistory],
  };
  cachedRoom = {
    origW: full.width, origH: full.height, infW, infH, maskW, maskH,
    fullResRgba: full.rgba, lightingMap: new Uint8Array(0),
    floorAccepted, floorIoU: 0, floorBinary: masks.floor, floorAlpha: masks.floor,
    wallAccepted, wallIoU: 0, wallRejectionReason, wallBinary: masks.wall, wallAlpha: masks.wall,
    wallComponentsBinary: masks.wallPlanes, wallComponentsAlpha: masks.wallPlanes,
    protectedMask: masks.protected, showMaskHighlight: job.showMaskHighlight, lastReport: report,
  };
  emit('complete', {
    jobId: job.jobId, width: full.width, height: full.height, buffer,
    floorAccepted, floorIoU: 0, wallAccepted, wallIoU: 0, wallRejectionReason, report,
  }, [buffer]);
}

async function handleProcessRoom(job: Extract<WorkerJob, { type: 'process-room' }>) {
  const decoderMaxDim: 512 | 1024 = job.decoderMaxDim ?? 1024;

  // Reset per-room tile selections on new room upload
  activeTiles.floor.canvas = null;
  activeTiles.wall.canvas = null;
  releasePreviousRoomBuffers();

  if (job.sampleRoom) {
    const started = performance.now();
    const bmp = job.fullResBitmap;
    const ratio = Math.min(1, 1024 / Math.max(bmp.width, bmp.height));
    const maskW = Math.max(1, Math.round(bmp.width * ratio));
    const maskH = Math.max(1, Math.round(bmp.height * ratio));
    const masks = createSampleRoomMasks(job.sampleRoom, maskW, maskH);
    if (masks) {
      completeSampleRoom(job, masks, maskW, maskH, started);
      return;
    }
    // An unknown or unexpectedly cropped fixture must take the standard path.
  }

  if (!runtimeReady) {
    emit('runtime-loading', { jobId: job.jobId });
  }
  // Overlap only the first model's validated bytes with cold OpenCV startup.
  // Keep mobile session creation and inference sequential to limit WASM memory.
  let firstModel = mobileRuntime && !runtimeReady
    ? prefetchModel(STAGE1_SEMANTIC_MODEL)
    : undefined;
  const rt = await getRuntimeSingleton();
  emit('inference-started', { jobId: job.jobId });
  const pipelineStart = performance.now();
  emit('progress', { jobId: job.jobId, stage: 'stage1', value: 0.08 });

  // Extract full-resolution original RGBA and close fullResBitmap immediately
  const full = bitmapToRgbaAndClose(job.fullResBitmap);
  const infW = job.inferenceBitmap.width;
  const infH = job.inferenceBitmap.height;
  const roomKey = computeRoomFingerprint(full.rgba, full.width, full.height);

  // Instant LRU hit when re-selecting a previously segmented room (<60ms!)
  const cachedHit = job.lowMemory ? undefined : roomMaskLru.find((e) => e.key === roomKey);
  if (cachedHit) {
    try {
      closeRaster(job.inferenceBitmap);
    } catch {
      // already closed
    }
    const restoredRoom: CachedRoomState = {
      origW: full.width,
      origH: full.height,
      infW,
      infH,
      maskW: cachedHit.maskW,
      maskH: cachedHit.maskH,
      fullResRgba: full.rgba,
      lightingMap: new Uint8Array(0),
      floorAccepted: cachedHit.floorAccepted,
      floorIoU: cachedHit.floorIoU,
      floorRejectionReason: cachedHit.floorRejectionReason,
      floorBinary: cachedHit.floorBinary.slice(),
      floorAlpha: cachedHit.floorAlpha.slice(),
      wallAccepted: cachedHit.wallAccepted,
      wallIoU: cachedHit.wallIoU,
      wallRejectionReason: cachedHit.wallRejectionReason,
      wallBinary: cachedHit.wallBinary.slice(),
      wallAlpha: cachedHit.wallAlpha.slice(),
      wallComponentsBinary: cachedHit.wallComponentsBinary.map((b) => b.slice()),
      wallComponentsAlpha: cachedHit.wallComponentsAlpha.map((a) => a.slice()),
      protectedMask: cachedHit.protectedMask.slice(),
      showMaskHighlight: job.showMaskHighlight,
      lastReport: cachedHit.reportTemplate,
    };
    const fastFrame = renderFullResFrameInWorker(rt.cv, restoredRoom, true, true, job.showMaskHighlight);
    const fastMs = Math.round(performance.now() - pipelineStart);
    const memSnap = recordMemory(rt.cv, job.mainJsHeapBytes);
    const fastReport: PipelineReport = {
      ...cachedHit.reportTemplate,
      total_detection_ms: fastMs,
      total_pipeline_ms: fastMs,
      memory: memSnap,
      memoryHistory: [...memoryHistory],
    };
    restoredRoom.lastReport = fastReport;
    cachedRoom = restoredRoom;
    emit(
      'complete',
      {
        jobId: job.jobId,
        width: full.width,
        height: full.height,
        buffer: fastFrame.frameBuffer,
        floorAccepted: restoredRoom.floorAccepted,
        floorIoU: restoredRoom.floorIoU,
        floorRejectionReason: restoredRoom.floorRejectionReason,
        wallAccepted: restoredRoom.wallAccepted,
        wallIoU: restoredRoom.wallIoU,
        wallRejectionReason: restoredRoom.wallRejectionReason,
        report: fastReport,
      },
      [fastFrame.frameBuffer],
    );
    return;
  }

  // Defer lighting extraction lazily until lightingStrength > 0 is actually requested
  const lightingMap = new Uint8Array(0);
  const lightExtractMs = 0;

  let embedding: ort.Tensor | null = null;
  const mobileSessions: ort.InferenceSession[] = [];
  async function session(
    existing: ort.InferenceSession | undefined,
    file: string,
    prefetchedBytes?: Promise<Uint8Array>,
  ) {
    if (existing) return existing;
    const value = await createSessionOnce(file, prefetchedBytes);
    mobileSessions.push(value);
    return value;
  }
  async function releaseMobile(value: ort.InferenceSession) {
    if (!mobileRuntime) return;
    await value.release();
    const index = mobileSessions.indexOf(value);
    if (index >= 0) mobileSessions.splice(index, 1);
  }
  try {
    emit('progress', {jobId:job.jobId,stage:'stage1-loading',value:0.10});
    const segformer = await session(rt.segformer, STAGE1_SEMANTIC_MODEL, firstModel);
    firstModel = undefined;
    const yolo = await session(rt.yolo, STAGE1_YOLO_MODEL);
    // Download a single next asset during active inference, but still create and
    // release mobile WASM sessions in their existing order.
    let encoderBytes = mobileRuntime && !job.lowMemory ? prefetchModel(STAGE2_ENCODER) : undefined;
    // Stage 1: SegFormer-B0 + YOLO11n-seg on <=1024x1024 inferenceBitmap (wrapped in 15s timeout)
    emit('progress',{jobId:job.jobId,stage:'stage1',value:0.16});
    const stage1 = await withTimeout(
      runStage1Detection(job.inferenceBitmap, segformer, yolo, ort),
      INFERENCE_TIMEOUT_MS,
      'stage1:segformer+yolo',
    );
    emit('progress', { jobId: job.jobId, stage: 'stage2-encoder-load', value: 0.35 });
    await releaseMobile(segformer);
    await releaseMobile(yolo);
    const detectedFixtureBoxes = detectFixtureBoxes(stage1);

    // Prepare working RGB buffer for thin-ridge protection before closing inferenceBitmap
    const workingRgb = readRaster(job.inferenceBitmap, stage1.width, stage1.height);
    const structuralRgb = resizeStructuralPhoto(rt.cv, full.rgba, full.width, full.height,
      workingRgb, stage1.width, stage1.height);
    const hard = hardStructuralCuts(rt.cv, structuralRgb, stage1);
    const structure = unionMasks(rt.cv, hard.floorGuard, hard.brightOpenings, stage1.width, stage1.height);
    const structuralWalls = unionMasks(rt.cv, hard.ceiling, structure, stage1.width, stage1.height);

    const infRgba = readRaster(job.inferenceBitmap);

    // Stage 2a: MobileSAM TinyViT Encoder (1024x1024)
    const encoderJob = session(rt.samEncoder, STAGE2_ENCODER, encoderBytes);
    encoderBytes = undefined;
    const encoder = await encoderJob;
    let decoderBytes = mobileRuntime && !job.lowMemory ? prefetchModel(STAGE2_DECODER) : undefined;
    emit('progress',{jobId:job.jobId,stage:'stage2-encoder',value:0.38});
    const encRes = await withTimeout(
      encodeImageSam(job.inferenceBitmap, encoder, ort),
      INFERENCE_TIMEOUT_MS,
      'stage2:mobilesam-encoder',
    );
    embedding = encRes.embedding;
    await releaseMobile(encoder);
    emit('progress',{jobId:job.jobId,stage:'stage2-decoder-load',value:0.46});
    const decoderJob = session(rt.samDecoder, STAGE2_DECODER, decoderBytes);
    decoderBytes = undefined;
    const decoder = await decoderJob;
    closeRaster(job.inferenceBitmap);

    const outScale = Math.min(1, 1920 / Math.max(full.width, full.height));
    const maskW = Math.max(64, Math.round(full.width * outScale));
    const maskH = Math.max(64, Math.round(full.height * outScale));
    const emptyStage1Mask = new Uint8Array(stage1.width * stage1.height);

    // =========================================================================
    // STEP 2A: ISOLATE CEILING, WINDOWS, MIRRORS, CURTAINS & FIXTURES FIRST
    // =========================================================================
    emit('progress', { jobId: job.jobId, stage: 'stage2-furniture', value: 0.48 });
    const fgStep = await withTimeout(
      refineFurnitureProtectionStage2(decoder, embedding, stage1, workingRgb, ort, decoderMaxDim),
      INFERENCE_TIMEOUT_MS,
      'stage2:mobilesam-furniture',
    );
    const recesses = detectSupportedWallRecesses(rt.cv, structuralRgb, stage1, fgStep.protectedForeground);
    const wallStructure = unionMasks(rt.cv, structuralWalls, recesses.mask, stage1.width, stage1.height);

    // =========================================================================
    // STEP 2B: REFINE FLOOR (STRICTLY SUBTRACTING PROTECTED FOREGROUND)
    // =========================================================================
    emit('progress', { jobId: job.jobId, stage: 'stage2-floor', value: 0.68 });
    const floorStep = await withTimeout(
      refineFloorStage2(decoder, embedding, stage1, ort, decoderMaxDim, fgStep.protectedForeground),
      INFERENCE_TIMEOUT_MS,
      'stage2:mobilesam-floor',
    );

    const previewFloor = subtractMask(rt.cv, floorStep.floor.mask, structure, stage1.width, stage1.height);
    const floorPreviewBuf = renderFastProgressivePreview(
      infRgba,
      infW,
      infH,
      emptyStage1Mask,
      previewFloor,
      stage1.width,
      stage1.height,
      false,
      job.showMaskHighlight && floorStep.floor.accepted,
    );
    emit(
      'progressive-frame',
      {
        jobId: job.jobId,
        phase: 'floor',
        width: infW,
        height: infH,
        buffer: floorPreviewBuf,
        floorAccepted: floorStep.floor.accepted,
        floorIoU: floorStep.floor.iou,
      },
      [floorPreviewBuf],
    );

    // =========================================================================
    // STEP 2C: REFINE WALL (STRICTLY SUBTRACTING CEILING, FLOOR & FIXTURES)
    // =========================================================================
    emit('progress', { jobId: job.jobId, stage: 'stage2-wall', value: 0.86 });
    const wallStep = await withTimeout(
      refineWallStage2(
        decoder,
        embedding,
        stage1,
        ort,
        decoderMaxDim,
        fgStep.protectedForeground,
        floorStep.floor.mask,
        fgStep.ceilingRefined,
      ),
      INFERENCE_TIMEOUT_MS,
      'stage2:mobilesam-wall',
    );

    const previewWall = subtractMask(rt.cv, wallStep.wall.mask, wallStructure, stage1.width, stage1.height);
    const wallPreviewBuf = renderFastProgressivePreview(
      infRgba,
      infW,
      infH,
      previewWall,
      previewFloor,
      stage1.width,
      stage1.height,
      job.showMaskHighlight && wallStep.wall.accepted,
      job.showMaskHighlight && floorStep.floor.accepted,
    );
    emit(
      'progressive-frame',
      {
        jobId: job.jobId,
        phase: 'wall',
        width: infW,
        height: infH,
        buffer: wallPreviewBuf,
        wallAccepted: wallStep.wall.accepted,
        wallIoU: wallStep.wall.iou,
      },
      [wallPreviewBuf],
    );

    emit('progress',{jobId:job.jobId,stage:'finalizing',value:0.94});
    resolveExclusiveSurfaceMasks(
      floorStep.floor.mask,
      wallStep.wall.mask,
      wallStep.wallComponents,
      fgStep.protectedForeground,
      stage1.labels,
      stage1.width,
      stage1.height,
    );

    let maskRgba: Uint8ClampedArray;
    if (maskW === full.width && maskH === full.height) {
      maskRgba = full.rgba;
    } else {
      maskRgba = new Uint8ClampedArray(maskW * maskH * 4);
      for (let y = 0; y < maskH; y++) {
        const sy = Math.min(full.height - 1, Math.floor(((y + 0.5) * full.height) / maskH));
        for (let x = 0; x < maskW; x++) {
          const sx = Math.min(full.width - 1, Math.floor(((x + 0.5) * full.width) / maskW));
          const sp = (sy * full.width + sx) * 4;
          const dp = (y * maskW + x) * 4;
          maskRgba[dp] = full.rgba[sp];
          maskRgba[dp + 1] = full.rgba[sp + 1];
          maskRgba[dp + 2] = full.rgba[sp + 2];
          maskRgba[dp + 3] = 255;
        }
      }
    }

    const sw=stage1.width,sh=stage1.height;
    const strictWindow=new Uint8Array(sw*sh);
    const strictProtected=fgStep.protectedForeground.slice();
    const openingClasses = new Set([8, 14, 18, 27, 63, 147]);
    const protectedDetailClasses = new Set([24, 98, 135]);
    for(let i=0;i<strictWindow.length;i++){
      const c=stage1.labels[i];
      if(openingClasses.has(c) || protectedDetailClasses.has(c)) strictWindow[i]=255;
      if (strictWindow[i] || wallStructure[i]) strictProtected[i]=255;
    }
    const hardFloor=subtractMask(rt.cv,subtractMask(rt.cv,floorStep.floor.mask,hard.floorGuard,sw,sh),strictProtected,sw,sh);
    const wallBlocked = unionMasks(rt.cv, strictProtected, hardFloor, sw, sh);
    const hardWall = repairTexturedWall(rt.cv, wallStep.wall.mask, wallBlocked, sw, sh);
    const wallPlanes = distributeWallPixels(hardWall, wallStep.wallComponents.map((component) => component.mask), sw, sh);
    const finalStage3 = runStage3Morphology(
      hardFloor,
      hardWall,
      wallPlanes,
      strictProtected,
      stage1.width,
      stage1.height,
      maskW,
      maskH,
      rt.cv,
      maskRgba,
    );

    // Enforce the independent semantic masks AFTER all Stage 3 operations,
    // before the same mask arrays reach cache, debug export, tint and texture.
    const semanticFurniture = stage1.yoloFurnitureMask.slice();
    for (let i=0;i<semanticFurniture.length;i++) {
      const c=stage1.labels[i];
      if (c===10 || c===37 || c===47 || c===44 || c===45 || c===70 ||
          stage1.rugMask[i] || stage1.chairMask[i]) semanticFurniture[i]=255;
    }
    const furniture = upsampleMaskInWorker(semanticFurniture,stage1.width,stage1.height,maskW,maskH,false);
    const windows = upsampleMaskInWorker(strictWindow,stage1.width,stage1.height,maskW,maskH,false);
    const protection = finalStage3.protectedMask;
    const ceilingFull=upsampleMaskInWorker(hard.ceiling,sw,sh,maskW,maskH,false);
    const floorRects=upsampleMaskInWorker(unionMasks(rt.cv, structure, recesses.mask, sw, sh),
      sw,sh,maskW,maskH,false);
    for(let i=0;i<protection.length;i++) {
      if (ceilingFull[i] || floorRects[i] || furniture[i] || windows[i]) protection[i]=255;
    }
    const cv = rt.cv;
    const wallObstacles = unionMasks(cv, protection, finalStage3.floorBinary, maskW, maskH);
    finalStage3.wallBinary = smoothSurfaceContour(cv, finalStage3.wallBinary, wallObstacles, maskW, maskH, .002);
    const furnitureAndWall = unionMasks(cv, floorRects, finalStage3.wallBinary, maskW, maskH);
    const floorObstacles = unionMasks(cv, protection, furnitureAndWall, maskW, maskH);
    finalStage3.floorBinary = smoothSurfaceContour(cv, finalStage3.floorBinary, floorObstacles, maskW, maskH, .003);
    const hardProtection = unionMasks(cv, unionMasks(cv, ceilingFull, floorRects, maskW, maskH),
      furniture, maskW, maskH);
    const realOpenings = upsampleMaskInWorker(Uint8Array.from(stage1.labels,
      (classId) => openingClasses.has(classId) ? 255 : 0), sw, sh, maskW, maskH, false);
    for (let i = 0; i < hardProtection.length; i++) if (realOpenings[i]) hardProtection[i] = 255;
    const refinements = refineRoomEdges(maskRgba, finalStage3.floorBinary, finalStage3.wallBinary,
      protection, maskW, maskH, sw, sh, detectedFixtureBoxes, hardProtection);
    const floorWallJoin = alignFloorWallJoin(cv, maskRgba, maskW, maskH,
      finalStage3.wallBinary, finalStage3.floorBinary, protection);
    const floorAccepted = floorStep.floor.accepted && finalStage3.floorBinary.some(Boolean);
    const floorRejectionReason = floorStep.floor.rejectionReason ??
      (floorAccepted ? undefined : 'No visible floor remains after applying the fixture exclusion.');
    finalStage3.floorAlpha = finalStage3.floorBinary;
    finalStage3.wallAlpha = finalStage3.wallBinary;
    finalStage3.wallComponentsBinary = distributeWallPixels(
      finalStage3.wallBinary, finalStage3.wallComponentsBinary, maskW, maskH,
    );
    finalStage3.wallComponentsAlpha = finalStage3.wallComponentsBinary;
    const tempRoom: CachedRoomState = {
      origW: full.width,
      origH: full.height,
      infW,
      infH,
      maskW,
      maskH,
      fullResRgba: full.rgba,
      lightingMap,
      floorAccepted,
      floorIoU: floorStep.floor.iou,
      floorRejectionReason,
      floorBinary: finalStage3.floorBinary,
      floorAlpha: finalStage3.floorAlpha,
      wallAccepted: wallStep.wall.accepted,
      wallIoU: wallStep.wall.iou,
      wallRejectionReason: wallStep.wall.rejectionReason,
      wallBinary: finalStage3.wallBinary,
      wallAlpha: finalStage3.wallAlpha,
      wallComponentsBinary: finalStage3.wallComponentsBinary,
      wallComponentsAlpha: finalStage3.wallComponentsAlpha,
      protectedMask: finalStage3.protectedMask,
      showMaskHighlight: job.showMaskHighlight,
      lastReport: null as unknown as PipelineReport,
    };

    const finalFrame = renderFullResFrameInWorker(rt.cv, tempRoom, true, true, job.showMaskHighlight);
    const totalDetectionMs = performance.now() - pipelineStart;
    const decoderMs = wallStep.ms + floorStep.ms + fgStep.ms;
    const memSnap = recordMemory(rt.cv, job.mainJsHeapBytes);

    const detectedClasses: Record<string, number> = {};
    for (const r of stage1.regions) {
      detectedClasses[r.group] = (detectedClasses[r.group] || 0) + 1;
    }

    const [dw, dh] = [
      Math.max(1, Math.round((stage1.width * decoderMaxDim) / Math.max(stage1.width, stage1.height))),
      Math.max(1, Math.round((stage1.height * decoderMaxDim) / Math.max(stage1.width, stage1.height))),
    ];

    const report: PipelineReport = {
      ...{ hardGeometry: {
        ceilingColumns: hard.ceilingColumns, ceilingY: hard.ceilingY, perspectiveCeiling: hard.perspectiveCeiling,
        fixtureRects: hard.fixtureRects,
        openingRects: hard.openingRects, darkFixtureBoxes: hard.darkFixtureBoxes, recessBoxes: recesses.boxes,
        cabinetDetections: detectedFixtureBoxes.cabinets, sinkDetections: detectedFixtureBoxes.sinks,
        refinements, floorWallJoin,
      } },
      provider: 'wasm',
      numThreads: Number(ort.env.wasm.numThreads || wasmThreads),
      proxy: Boolean(ort.env.wasm.proxy),
      models: {
        stage1Semantic: STAGE1_SEMANTIC_MODEL,
        stage1Yolo: STAGE1_YOLO_MODEL,
        stage2Encoder: STAGE2_ENCODER,
        stage2Decoder: STAGE2_DECODER,
        quantization: 'uint8',
      },
      originalSize: [full.width, full.height],
      inferenceInputSize: [infW, infH],
      workingSize: [stage1.width, stage1.height],
      decoderGridSize: [dw, dh],
      outputSize: [full.width, full.height],
      segformer_ms: Math.round(stage1.segformerMs),
      yolo_ms: Math.round(stage1.yoloMs),
      stage1_ms: Math.round(stage1.inferenceMs),
      mobilesam_encoder_ms: Math.round(encRes.ms),
      mobilesam_decoder_ms: Math.round(decoderMs),
      stage2_ms: Math.round(encRes.ms + decoderMs),
      stage3_ms: Math.round(finalStage3.morphologyMs),
      stage4_ms: Math.round(finalFrame.stage4Ms),
      stage5_ms: Math.round(lightExtractMs + finalFrame.stage5Ms),
      total_detection_ms: Math.round(totalDetectionMs),
      total_pipeline_ms: Math.round(totalDetectionMs),
      ttaApplied: stage1.ttaApplied,
      yoloInstancesDetected: stage1.yoloInstances.length,
      floorIoU: Number(floorStep.floor.iou.toFixed(4)),
      floorAccepted,
      floorRejectionReason,
      wallIoU: Number(wallStep.wall.iou.toFixed(4)),
      wallAccepted: wallStep.wall.accepted,
      wallRejectionReason: wallStep.wall.rejectionReason,
      detectedClasses,
      regionsDetected: stage1.regions.length,
      memory: memSnap,
      memoryHistory: [...memoryHistory],
    };

    tempRoom.lastReport = report;
    cachedRoom = tempRoom;

    // Do not retain a second copy of the masks when retrying under memory pressure.
    if (!job.lowMemory) {
      // Save compact masks to 3-entry LRU cache so switching back to this room is instant
      if (roomMaskLru.length >= (mobileRuntime ? 1 : 3)) roomMaskLru.shift();
      roomMaskLru.push({
        key: roomKey,
        maskW,
        maskH,
        floorAccepted: tempRoom.floorAccepted,
        floorIoU: tempRoom.floorIoU,
        floorRejectionReason: tempRoom.floorRejectionReason,
        floorBinary: tempRoom.floorBinary.slice(),
        floorAlpha: tempRoom.floorAlpha.slice(),
        wallAccepted: tempRoom.wallAccepted,
        wallIoU: tempRoom.wallIoU,
        wallRejectionReason: tempRoom.wallRejectionReason,
        wallBinary: tempRoom.wallBinary.slice(),
        wallAlpha: tempRoom.wallAlpha.slice(),
        wallComponentsBinary: tempRoom.wallComponentsBinary.map((b) => b.slice()),
        wallComponentsAlpha: tempRoom.wallComponentsAlpha.map((a) => a.slice()),
        protectedMask: tempRoom.protectedMask.slice(),
        reportTemplate: report,
      });
    }

    emit(
      'complete',
      {
        jobId: job.jobId,
        width: full.width,
        height: full.height,
        buffer: finalFrame.frameBuffer,
        floorAccepted: tempRoom.floorAccepted,
        floorIoU: tempRoom.floorIoU,
        floorRejectionReason: tempRoom.floorRejectionReason,
        wallAccepted: tempRoom.wallAccepted,
        wallIoU: tempRoom.wallIoU,
        wallRejectionReason: tempRoom.wallRejectionReason,
        report,
      },
      [finalFrame.frameBuffer],
    );
  } finally {
    safeDisposeTensor(embedding);
    for (const value of mobileSessions.reverse()) {
      try { await value.release(); } catch { /* continue cleanup */ }
    }
    try {
      closeRaster(job.inferenceBitmap);
    } catch {
      // already closed
    }
  }
}

function getRoomRenderCv(room: CachedRoomState): Promise<OpenCVApi> {
  if (room.lastReport.surfaceSource === 'annotated-sample') {
    return withTimeout(loadOpenCVInWorker(import.meta.env.BASE_URL), MODEL_LOAD_TIMEOUT_MS, 'load:opencv.js');
  }
  return getRuntimeSingleton().then((runtime) => runtime.cv);
}

async function handleApplyTexture(job: Extract<WorkerJob, { type: 'apply-texture' }>) {
  const room = cachedRoom;
  if (!room) {
    closeRaster(job.tileBitmap);
    throw new Error('NO_ACTIVE_ROOM_SEGMENTATION');
  }
  const needsVisionRuntime = room.lastReport.surfaceSource !== 'annotated-sample';
  if (needsVisionRuntime && !runtimeReady) {
    emit('runtime-loading', { jobId: job.jobId });
  }
  const cv = await getRoomRenderCv(room).catch((error: unknown) => {
    closeRaster(job.tileBitmap);
    throw error;
  });
  if (needsVisionRuntime) emit('inference-started', { jobId: job.jobId });
  const applyStart = performance.now();

  // Copy tile bitmap onto reusable OffscreenCanvas and immediately close ImageBitmap
  if (job.tileBitmap) {
    if ('data' in job.tileBitmap) {
      activeTiles[job.surface].canvas = job.tileBitmap;
    } else {
      const tc = new OffscreenCanvas(job.tileBitmap.width, job.tileBitmap.height);
      tc.getContext('2d')!.drawImage(job.tileBitmap, 0, 0);
      closeRaster(job.tileBitmap);
      activeTiles[job.surface].canvas = tc;
    }
  }
  activeTiles[job.surface].settings = { ...job.settings };
  room.showMaskHighlight = job.showMaskHighlight;

  // Publish one complete frame. A wall-only frame dropped an already applied floor
  // and forced the most expensive warp to run twice on a material change.
  const fullFrame = renderFullResFrameInWorker(cv, room, true, true, job.showMaskHighlight);
  const memSnap = recordMemory(cv, job.mainJsHeapBytes);
  const totalApplyMs = performance.now() - applyStart;

  const updatedReport: PipelineReport = {
    ...room.lastReport,
    stage4_ms: Math.round(fullFrame.stage4Ms),
    stage5_ms: Math.round(fullFrame.stage5Ms),
    total_pipeline_ms: Math.round(room.lastReport.total_detection_ms + totalApplyMs),
    memory: memSnap,
    memoryHistory: [...memoryHistory],
  };
  room.lastReport = updatedReport;

  emit(
    'apply-complete',
    {
      jobId: job.jobId,
      width: room.origW,
      height: room.origH,
      buffer: fullFrame.frameBuffer,
      applyMs: Math.round(totalApplyMs),
      report: updatedReport,
    },
    [fullFrame.frameBuffer],
  );
}

async function handleToggleHighlight(job: Extract<WorkerJob, { type: 'toggle-highlight' }>) {
  if (!cachedRoom) return;
  const cv = await getRoomRenderCv(cachedRoom);
  if (cachedRoom.lastReport.surfaceSource !== 'annotated-sample') emit('inference-started', { jobId: job.jobId });
  cachedRoom.showMaskHighlight = job.showMaskHighlight;
  const frame = renderFullResFrameInWorker(cv, cachedRoom, true, true, job.showMaskHighlight);
  emit(
    'highlight-updated',
    {
      jobId: job.jobId,
      width: cachedRoom.origW,
      height: cachedRoom.origH,
      buffer: frame.frameBuffer,
    },
    [frame.frameBuffer],
  );
}

async function handleRefineEdges(job: Extract<WorkerJob, { type: 'refine-edges' }>) {
  if (!cachedRoom) return;
  const room = cachedRoom;
  const cv = await getRoomRenderCv(room);
  const base = room.tuningBase ?? {
    floorBinary: room.floorBinary,
    wallBinary: room.wallBinary,
    wallComponentsBinary: room.wallComponentsBinary,
    protectedMask: room.protectedMask,
  };
  const { maskW, maskH } = room;
  const updated = tuneSurfaceMasks(cv, {
    floor: base.floorBinary, wall: base.wallBinary, protection: base.protectedMask,
  }, maskW, maskH, job.settings);
  const planes = updated.wall === base.wallBinary ? base.wallComponentsBinary :
    distributeWallPixels(updated.wall, base.wallComponentsBinary, maskW, maskH, true);
  const adjusted = {
    ...room, tuningBase: base,
    floorBinary: updated.floor, floorAlpha: updated.floorAlpha,
    wallBinary: updated.wall, wallAlpha: updated.wallAlpha,
    wallComponentsBinary: planes, wallComponentsAlpha: planes,
    protectedMask: updated.protection, edgeSoftness: updated.softness,
  };
  const frame = renderFullResFrameInWorker(cv, adjusted, true, true, adjusted.showMaskHighlight);
  cachedRoom = adjusted;
  emit('edges-refined', {
    jobId: job.jobId, width: adjusted.origW, height: adjusted.origH, buffer: frame.frameBuffer,
  }, [frame.frameBuffer]);
}

async function handleMaskBrush(job: Extract<WorkerJob, { type: 'brush-mask' }>) {
  const room = cachedRoom;
  if (!room) throw new Error('NO_ACTIVE_ROOM_SEGMENTATION');
  const cv = await getRoomRenderCv(room);
  const manual = room.manualEdits ?? (room.manualEdits = {});
  if (job.brush) {
    const edits = manual[job.surface] ?? (manual[job.surface] = new Int16Array(room.maskW * room.maskH));
    paintMaskStroke(edits, room.maskW, room.maskH, job.brush);
  } else {
    delete manual[job.surface];
  }
  const frame = renderFullResFrameInWorker(cv, room, true, true, room.showMaskHighlight);
  emit('highlight-updated', {
    jobId: job.jobId, width: room.origW, height: room.origH, buffer: frame.frameBuffer,
  }, [frame.frameBuffer]);
}

function handleExportMasks(job: Extract<WorkerJob, { type: 'export-masks' }>) {
  if (!cachedRoom) {
    emit('masks-exported', { jobId: job.jobId, width: 0, height: 0, floorBuffer: null, wallBuffer: null });
    return;
  }
  const floorFull = upsampleMaskInWorker(
    cachedRoom.floorBinary,
    cachedRoom.maskW,
    cachedRoom.maskH,
    cachedRoom.origW,
    cachedRoom.origH,
    false,
  );
  const wallFull = upsampleMaskInWorker(
    cachedRoom.wallBinary,
    cachedRoom.maskW,
    cachedRoom.maskH,
    cachedRoom.origW,
    cachedRoom.origH,
    false,
  );
  const floorBuf = floorFull.slice().buffer;
  const wallBuf = wallFull.slice().buffer;
  const protectedBuf = upsampleMaskInWorker(cachedRoom.protectedMask, cachedRoom.maskW, cachedRoom.maskH, cachedRoom.origW, cachedRoom.origH, false).slice().buffer;
  emit(
    'masks-exported',
    {
      jobId: job.jobId,
      width: cachedRoom.origW,
      height: cachedRoom.origH,
      floorBuffer: floorBuf,
      wallBuffer: wallBuf,
      protectedBuffer: protectedBuf,
    },
    [floorBuf, wallBuf, protectedBuf],
  );
}

// FIX 2: Strict single-flight queue processor — never executes two jobs concurrently
async function processQueue(): Promise<void> {
  if (isProcessing) return;
  isProcessing = true;
  try {
    while (jobQueue.length > 0) {
      const nextJob = jobQueue.shift()!;
      try {
        if (nextJob.type === 'process-room') {
          await handleProcessRoom(nextJob);
        } else if (nextJob.type === 'apply-texture') {
          await handleApplyTexture(nextJob);
        } else if (nextJob.type === 'toggle-highlight') {
          await handleToggleHighlight(nextJob);
        } else if (nextJob.type === 'refine-edges') {
          await handleRefineEdges(nextJob);
        } else if (nextJob.type === 'brush-mask') {
          await handleMaskBrush(nextJob);
        } else if (nextJob.type === 'export-masks') {
          handleExportMasks(nextJob);
        }
      } catch (err) {
        // A runtime or model error can happen before handleProcessRoom consumes either raster.
        if (nextJob.type === 'process-room') {
          closeRaster(nextJob.inferenceBitmap);
          closeRaster(nextJob.fullResBitmap);
        }
        emit('error', { jobId: nextJob.jobId, message: String(err) });
      }
    }
  } finally {
    isProcessing = false;
  }
}

scope.onmessage = ({ data }: MessageEvent<WorkerJob>) => {
  if (!data || typeof data.type !== 'string') return;

  // FIX 2: If worker is busy, coalesce superseded apply-texture jobs and queue sequentially
  if (isProcessing) {
    if (data.type === 'refine-edges' && jobQueue.at(-1)?.type === 'refine-edges') {
      jobQueue[jobQueue.length - 1] = data;
      return;
    } else if (data.type === 'apply-texture') {
      for (let i = jobQueue.length - 1; i >= 0; i--) {
        const queued = jobQueue[i];
        if (queued.type === 'apply-texture' && queued.surface === data.surface) {
          closeRaster(queued.tileBitmap);
          jobQueue.splice(i, 1);
        }
      }
    }
    jobQueue.push(data);
    emit('queued', { jobId: data.jobId, queueLength: jobQueue.length });
    return;
  }

  jobQueue.push(data);
  void processQueue();
};

// Model downloads begin only when a room job needs inference. Creating the
// worker for browsing the catalogue or previewing a guided demo is cheap.
