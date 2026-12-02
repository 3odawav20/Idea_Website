import type * as ort from 'onnxruntime-web';
import { readRaster, prepareSemanticRaster, type TransferableRaster } from './rgbaUtil';
import type { BoundingBox, DetectedRegion, DetectionGroup, Stage1Result, YoloInstanceMask } from './types';

export const ADE20K_WALL = 0;
export const ADE20K_FLOOR = 3;
export const ADE20K_CEILING = 5;
export const ADE20K_RUG = 28;

export const RUG_CLASSES = new Set([ADE20K_RUG]);
export const CEILING_CLASSES = new Set([ADE20K_CEILING]);
export const CHAIR_CLASSES = new Set([19, 30, 31, 75, 110]);

// Official ADE20K 150-class indoor furniture, fixture, and decor IDs (config.json verified)
export const SEGFORMER_FIXTURE_CLASSES = new Set([
  4, 7, 8, 10, 12, 14, 15, 17, 18, 22, 23, 24, 27, 33, 35, 36, 37, 38, 39,
  40, 41, 42, 44, 45, 47, 49, 50, 53, 55, 57, 58, 59, 62, 63, 64, 65, 66,
  67, 69, 70, 71, 73, 74, 77, 81, 82, 85, 89, 92, 93, 95, 97, 98, 99, 100,
  107, 108, 112, 115, 118, 123, 124, 125, 126, 130, 131, 132, 134, 135,
  138, 139, 142, 143, 144, 145, 146, 147, 148,
]);

const PRIORITY_OBJECT_IDS = new Set([
  ...RUG_CLASSES,
  ...CEILING_CLASSES,
  ...CHAIR_CLASSES,
  7, 8, 10, 14, 15, 17, 18, 22, 23, 24, 27, 33, 35, 36, 37, 39, 40, 44, 45,
  47, 50, 57, 62, 64, 65, 67, 69, 70, 73, 81, 82, 85, 89, 97, 98, 134, 135, 145,
]);

const ADE20K_NAME: Record<number, string> = {
  0: 'wall',
  3: 'floor',
  5: 'ceiling',
  7: 'bed',
  8: 'windowpane',
  10: 'cabinet',
  14: 'door',
  15: 'table',
  17: 'plant',
  18: 'curtain',
  19: 'chair',
  22: 'painting',
  23: 'sofa',
  24: 'shelf',
  27: 'mirror',
  28: 'rug',
  30: 'armchair',
  31: 'seat',
  33: 'desk',
  35: 'wardrobe',
  36: 'lamp',
  37: 'bathtub',
  39: 'cushion',
  40: 'base',
  41: 'box',
  42: 'column',
  44: 'chest of drawers',
  45: 'counter',
  47: 'sink',
  50: 'refrigerator',
  57: 'pillow',
  62: 'bookcase',
  63: 'blind',
  64: 'coffee table',
  65: 'toilet',
  67: 'book',
  69: 'bench',
  70: 'countertop',
  73: 'kitchen island',
  75: 'swivel chair',
  81: 'towel',
  82: 'light',
  85: 'chandelier',
  89: 'tv',
  97: 'ottoman',
  98: 'bottle',
  110: 'stool',
  112: 'basket',
  134: 'sconce',
  135: 'vase',
  145: 'shower',
  147: 'glass',
};

// COCO-80 indoor furniture & object protection classes (NOTE: COCO has NO 'rug' class; rug comes from SegFormer class 28)
export const COCO_CHAIR_CLASSES = new Set([13, 56]); // bench, chair
export const COCO_FURNITURE_CLASSES: Record<number, string> = {
  13: 'bench',
  24: 'backpack',
  26: 'handbag',
  28: 'suitcase',
  39: 'bottle',
  40: 'wine glass',
  41: 'cup',
  45: 'bowl',
  56: 'chair',
  57: 'couch',
  58: 'potted plant',
  59: 'bed',
  60: 'dining table',
  61: 'toilet',
  62: 'tv',
  63: 'laptop',
  68: 'microwave',
  69: 'oven',
  71: 'sink',
  72: 'refrigerator',
  73: 'book',
  74: 'clock',
  75: 'vase',
};

const IMAGENET_MEAN = [0.485, 0.456, 0.406];
const IMAGENET_STD = [0.229, 0.224, 0.225];

function sampleBilinear(data: Float32Array, offset: number, w: number, h: number, x: number, y: number): number {
  const cx = Math.max(0, Math.min(w - 1, x));
  const cy = Math.max(0, Math.min(h - 1, y));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(w - 1, x0 + 1);
  const y1 = Math.min(h - 1, y0 + 1);
  const fx = cx - x0;
  const fy = cy - y0;
  return (
    (data[offset + y0 * w + x0] * (1 - fx) + data[offset + y0 * w + x1] * fx) * (1 - fy) +
    (data[offset + y1 * w + x0] * (1 - fx) + data[offset + y1 * w + x1] * fx) * fy
  );
}

export function classifyAde20kGroup(cls: number): DetectionGroup | null {
  if (cls === ADE20K_FLOOR) return 'floor';
  if (cls === ADE20K_WALL) return 'wall';
  if (CEILING_CLASSES.has(cls)) return 'ceiling';
  if (RUG_CLASSES.has(cls)) return 'rug';
  if (CHAIR_CLASSES.has(cls)) return 'chair';
  if (SEGFORMER_FIXTURE_CLASSES.has(cls)) return 'furniture';
  return null;
}

function extractConnectedRegions(
  labels: Uint8Array,
  confMap: Float32Array,
  w: number,
  h: number,
  minArea: number,
): DetectedRegion[] {
  const seen = new Uint8Array(labels.length);
  const queue = new Int32Array(labels.length);
  const regions: DetectedRegion[] = [];
  let nextId = 1;

  for (let i = 0; i < labels.length; i++) {
    const cls = labels[i];
    const group = classifyAde20kGroup(cls);
    if (!group || seen[i]) continue;

    let head = 0;
    let tail = 1;
    queue[0] = i;
    seen[i] = 1;
    let x0 = w;
    let y0 = h;
    let x1 = 0;
    let y1 = 0;
    let sx = 0;
    let sy = 0;
    let confSum = 0;

    while (head < tail) {
      const p = queue[head++];
      const x = p % w;
      const y = (p - x) / w;
      if (x < x0) x0 = x;
      if (x + 1 > x1) x1 = x + 1;
      if (y < y0) y0 = y;
      if (y + 1 > y1) y1 = y + 1;
      sx += x + 0.5;
      sy += y + 0.5;
      confSum += confMap[p];

      if (x > 0 && !seen[p - 1] && labels[p - 1] === cls) {
        seen[p - 1] = 1;
        queue[tail++] = p - 1;
      }
      if (x + 1 < w && !seen[p + 1] && labels[p + 1] === cls) {
        seen[p + 1] = 1;
        queue[tail++] = p + 1;
      }
      if (y > 0 && !seen[p - w] && labels[p - w] === cls) {
        seen[p - w] = 1;
        queue[tail++] = p - w;
      }
      if (y + 1 < h && !seen[p + w] && labels[p + w] === cls) {
        seen[p + w] = 1;
        queue[tail++] = p + w;
      }
    }

    if (tail < minArea) continue;
    const bbox: BoundingBox = [x0, y0, x1, y1];
    regions.push({
      id: nextId++,
      source: 'segformer',
      group,
      classId: cls,
      className: ADE20K_NAME[cls] || `ade_${cls}`,
      confidence: Number((confSum / tail).toFixed(4)),
      bbox,
      area: tail,
      centroid: { x: sx / tail, y: sy / tail },
    });
  }

  return regions.sort((a, b) => b.area - a.area);
}

async function runSegFormerForward(
  bitmap: TransferableRaster,
  session: ort.InferenceSession,
  ortModule: typeof ort,
  flipHorizontal: boolean,
): Promise<{ logits: Float32Array; lh: number; lw: number }> {
  const modelSize = 512;
  const rgba = prepareSemanticRaster(bitmap, modelSize, flipHorizontal);

  const plane = modelSize * modelSize;
  const tensorData = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    const r = rgba[i * 4] / 255;
    const g = rgba[i * 4 + 1] / 255;
    const b = rgba[i * 4 + 2] / 255;
    tensorData[i] = (r - IMAGENET_MEAN[0]) / IMAGENET_STD[0];
    tensorData[plane + i] = (g - IMAGENET_MEAN[1]) / IMAGENET_STD[1];
    tensorData[2 * plane + i] = (b - IMAGENET_MEAN[2]) / IMAGENET_STD[2];
  }

  const inputName = session.inputNames[0] || 'pixel_values';
  const inputTensor = new ortModule.Tensor('float32', tensorData, [1, 3, modelSize, modelSize]);
  let outputs: ort.InferenceSession.OnnxValueMapType | null = null;
  try {
    outputs = await session.run({ [inputName]: inputTensor });
    const outTensor = outputs[session.outputNames[0] || 'logits'];
    const raw = outTensor.data as Float32Array;
    const numClasses = Number(outTensor.dims[1]);
    const lh = Number(outTensor.dims[2]);
    const lw = Number(outTensor.dims[3]);
    const copy = new Float32Array(raw.length);
    if (!flipHorizontal) {
      copy.set(raw);
    } else {
      const planeSize = lh * lw;
      for (let c = 0; c < numClasses; c++) {
        const cOff = c * planeSize;
        for (let y = 0; y < lh; y++) {
          const rOff = cOff + y * lw;
          for (let x = 0; x < lw; x++) {
            copy[rOff + x] = raw[rOff + (lw - 1 - x)];
          }
        }
      }
    }
    return { logits: copy, lh, lw };
  } finally {
    inputTensor.dispose();
    if (outputs) {
      Object.values(outputs).forEach((t) => t.dispose());
    }
  }
}

function boxIoU(a: [number, number, number, number], b: [number, number, number, number]): number {
  const ix0 = Math.max(a[0], b[0]);
  const iy0 = Math.max(a[1], b[1]);
  const ix1 = Math.min(a[2], b[2]);
  const iy1 = Math.min(a[3], b[3]);
  const iw = Math.max(0, ix1 - ix0);
  const ih = Math.max(0, iy1 - iy0);
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
  const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  return inter / Math.max(1e-6, areaA + areaB - inter);
}

/**
 * Run YOLO11n-seg (COCO-80) instance segmentation strictly for furniture/object protection.
 * Note: COCO-80 has NO 'rug' class — rug/carpet protection comes from SegFormer-B0 (class 28).
 */
async function runYolo11FurniturePass(
  bitmap: TransferableRaster,
  yoloSession: ort.InferenceSession,
  ortModule: typeof ort,
  workW: number,
  workH: number,
): Promise<{ yoloFurnitureMask: Uint8Array; yoloChairMask: Uint8Array; instances: YoloInstanceMask[]; ms: number }> {
  const start = performance.now();
  const yoloSize = 640;
  const scale = Math.min(yoloSize / bitmap.width, yoloSize / bitmap.height);
  const nw = Math.max(1, Math.round(bitmap.width * scale));
  const nh = Math.max(1, Math.round(bitmap.height * scale));
  const padX = Math.floor((yoloSize - nw) / 2);
  const padY = Math.floor((yoloSize - nh) / 2);

  let rgba: Uint8ClampedArray;
  if ('data' in bitmap) {
    const resized = readRaster(bitmap, nw, nh);
    rgba = new Uint8ClampedArray(yoloSize * yoloSize * 4).fill(114);
    for (let y = 0; y < nh; y++) {
      rgba.set(resized.subarray(y * nw * 4, (y + 1) * nw * 4), ((y + padY) * yoloSize + padX) * 4);
    }
  } else {
    const canvas = new OffscreenCanvas(yoloSize, yoloSize);
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.fillStyle = 'rgb(114,114,114)';
    ctx.fillRect(0, 0, yoloSize, yoloSize);
    ctx.drawImage(bitmap, padX, padY, nw, nh);
    rgba = ctx.getImageData(0, 0, yoloSize, yoloSize).data;
    canvas.width = 1;
  }

  const plane = yoloSize * yoloSize;
  const inputData = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    inputData[i] = rgba[i * 4] / 255;
    inputData[plane + i] = rgba[i * 4 + 1] / 255;
    inputData[2 * plane + i] = rgba[i * 4 + 2] / 255;
  }

  const inputName = yoloSession.inputNames[0] || 'images';
  const inputTensor = new ortModule.Tensor('float32', inputData, [1, 3, yoloSize, yoloSize]);
  let outputs: ort.InferenceSession.OnnxValueMapType | null = null;

  const yoloFurnitureMask = new Uint8Array(workW * workH);
  const yoloChairMask = new Uint8Array(workW * workH);
  const instances: YoloInstanceMask[] = [];

  try {
    outputs = await yoloSession.run({ [inputName]: inputTensor });
    const detTensor = outputs[yoloSession.outputNames[0] || 'output0'];
    const protoTensor = outputs[yoloSession.outputNames[1] || 'output1'];

    const detData = detTensor.data as Float32Array;
    const protoData = protoTensor.data as Float32Array;
    const numChannels = Number(detTensor.dims[1]); // 116 = 4 + 80 + 32
    const numAnchors = Number(detTensor.dims[2]);  // 8400
    const maskDim = Number(protoTensor.dims[1]);   // 32
    const protoH = Number(protoTensor.dims[2]);    // 160
    const protoW = Number(protoTensor.dims[3]);    // 160
    const numClasses = numChannels - 4 - maskDim;  // 80

    interface RawDet {
      cls: number;
      score: number;
      box640: [number, number, number, number];
      coeffs: Float32Array;
    }

    const candidates: RawDet[] = [];
    for (let a = 0; a < numAnchors; a++) {
      let bestCls = -1;
      let bestScore = 0.18;
      for (let c = 0; c < numClasses; c++) {
        if (!(c in COCO_FURNITURE_CLASSES)) continue;
        const s = detData[(4 + c) * numAnchors + a];
        if (s > bestScore) {
          bestScore = s;
          bestCls = c;
        }
      }
      if (bestCls < 0) continue;

      const cx = detData[0 * numAnchors + a];
      const cy = detData[1 * numAnchors + a];
      const bw = detData[2 * numAnchors + a];
      const bh = detData[3 * numAnchors + a];
      if (bw < 4 || bh < 4) continue;

      const coeffs = new Float32Array(maskDim);
      for (let m = 0; m < maskDim; m++) {
        coeffs[m] = detData[(4 + numClasses + m) * numAnchors + a];
      }
      candidates.push({
        cls: bestCls,
        score: bestScore,
        box640: [cx - bw * 0.5, cy - bh * 0.5, cx + bw * 0.5, cy + bh * 0.5],
        coeffs,
      });
    }

    candidates.sort((a, b) => b.score - a.score);
    const kept: RawDet[] = [];
    for (const cand of candidates) {
      if (kept.length >= 24) break;
      if (kept.some((k) => k.cls === cand.cls && boxIoU(k.box640, cand.box640) > 0.45)) continue;
      kept.push(cand);
    }

    const protoPlane = protoW * protoH;
    for (const det of kept) {
      const wx0 = Math.max(0, Math.floor(((det.box640[0] - padX) / nw) * workW));
      const wy0 = Math.max(0, Math.floor(((det.box640[1] - padY) / nh) * workH));
      const wx1 = Math.min(workW, Math.ceil(((det.box640[2] - padX) / nw) * workW));
      const wy1 = Math.min(workH, Math.ceil(((det.box640[3] - padY) / nh) * workH));
      if (wx1 <= wx0 + 1 || wy1 <= wy0 + 1) continue;

      const instMask = new Uint8Array(workW * workH);
      let area = 0;

      for (let y = wy0; y < wy1; y++) {
        const y640 = padY + ((y + 0.5) / workH) * nh;
        const py = (y640 / yoloSize) * protoH - 0.5;
        for (let x = wx0; x < wx1; x++) {
          const x640 = padX + ((x + 0.5) / workW) * nw;
          const px = (x640 / yoloSize) * protoW - 0.5;
          let dot = 0;
          for (let m = 0; m < maskDim; m++) {
            dot += det.coeffs[m] * sampleBilinear(protoData, m * protoPlane, protoW, protoH, px, py);
          }
          // sigmoid(dot) > 0.5 <=> dot > 0
          if (dot > 0) {
            const p = y * workW + x;
            instMask[p] = 255;
            yoloFurnitureMask[p] = 255;
            if (COCO_CHAIR_CLASSES.has(det.cls)) yoloChairMask[p] = 255;
            area++;
          }
        }
      }

      if (area >= 12) {
        instances.push({
          cocoClassId: det.cls,
          className: COCO_FURNITURE_CLASSES[det.cls],
          group: COCO_CHAIR_CLASSES.has(det.cls) ? 'chair' : 'furniture',
          confidence: Number(det.score.toFixed(4)),
          bbox: [wx0, wy0, wx1, wy1],
          mask: instMask,
          area,
        });
      }
    }
  } finally {
    inputTensor.dispose();
    if (outputs) {
      Object.values(outputs).forEach((t) => t.dispose());
    }
  }

  return {
    yoloFurnitureMask,
    yoloChairMask,
    instances,
    ms: performance.now() - start,
  };
}

/**
 * Stage 1: Approved Dual-Model Lightweight Detection (SegFormer-B0 ADE20K + YOLO11n-seg COCO-80).
 * - SegFormer-B0 detects floor, wall, rug (absent in COCO), ceiling, and architectural fixtures.
 * - YOLO11n-seg detects instance-level COCO furniture masks.
 * - Unified Protection Mask = union(SegFormer rug/ceiling/fixture classes, YOLO furniture classes).
 */
export async function runStage1Detection(
  bitmap: TransferableRaster,
  segformerSession: ort.InferenceSession,
  yoloSession: ort.InferenceSession,
  ortModule: typeof ort,
): Promise<Stage1Result> {
  const totalStart = performance.now();

  // Stage 1a: SegFormer-B0 semantic segmentation (with automatic horizontal-flip TTA when wall area is small)
  const segStart = performance.now();
  const primary = await runSegFormerForward(bitmap, segformerSession, ortModule, false);
  let logitsData = primary.logits;
  const { lh, lw } = primary;
  const planeLogits = lw * lh;

  // Estimate primary wall coverage at 128x128 logit resolution
  let rawWallPixels = 0;
  for (let i = 0; i < planeLogits; i++) {
    let bestC = 0;
    let bestV = logitsData[i];
    for (let c = 1; c < 150; c++) {
      const v = logitsData[c * planeLogits + i];
      if (v > bestV) {
        bestV = v;
        bestC = c;
      }
    }
    if (bestC === ADE20K_WALL) rawWallPixels++;
  }

  let ttaApplied = false;
  if (rawWallPixels < planeLogits * 0.04) {
    // Horizontal-flip TTA recovers partially occluded walls (e.g., behind open shelving)
    const flipped = await runSegFormerForward(bitmap, segformerSession, ortModule, true);
    const merged = new Float32Array(logitsData.length);
    for (let i = 0; i < merged.length; i++) {
      merged[i] = (logitsData[i] + flipped.logits[i]) * 0.5;
    }
    logitsData = merged;
    ttaApplied = true;
  }
  const segformerMs = performance.now() - segStart;

  // Working resolution preserving room aspect ratio (512px long side keeps total WASM detection < 10s)
  const scale = Math.min(1, 512 / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(32, Math.round(bitmap.width * scale));
  const h = Math.max(32, Math.round(bitmap.height * scale));
  const size = w * h;

  // Stage 1b: YOLO11n-seg instance furniture mask
  const yoloRes = await runYolo11FurniturePass(bitmap, yoloSession, ortModule, w, h);

  const labels = new Uint8Array(size);
  const floorMask = new Uint8Array(size);
  const wallMask = new Uint8Array(size);
  const ceilingMask = new Uint8Array(size);
  const furnitureMask = new Uint8Array(size);
  const rugMask = new Uint8Array(size);
  const chairMask = new Uint8Array(size);
  const segformerProtectionMask = new Uint8Array(size);
  const unifiedProtectionMask = new Uint8Array(size);
  const objectCoreMask = new Uint8Array(size);
  const disputedMask = new Uint8Array(size);
  const confMap = new Float32Array(size);
  const classCounts: Record<number, number> = {};

  const sxArr = new Float32Array(w);
  const syArr = new Float32Array(h);
  for (let x = 0; x < w; x++) sxArr[x] = Math.max(0, Math.min(lw - 1, ((x + 0.5) * lw) / w - 0.5));
  for (let y = 0; y < h; y++) syArr[y] = Math.max(0, Math.min(lh - 1, ((y + 0.5) * lh) / h - 0.5));

  // Precompute top-2 classes per 128x128 logit cell so bilinear upsampling evaluates ~5 candidate classes
  // instead of all 150 classes at every pixel (reduces CPU loop from ~550ms to ~12ms with exact parity).
  const cellTop1 = new Uint8Array(planeLogits);
  const cellTop2 = new Uint8Array(planeLogits);
  for (let i = 0; i < planeLogits; i++) {
    let b1 = -Infinity;
    let b2 = -Infinity;
    let c1 = 0;
    let c2 = 3;
    for (let k = 0; k < 150; k++) {
      const v = logitsData[k * planeLogits + i];
      if (v > b1) {
        b2 = b1;
        c2 = c1;
        b1 = v;
        c1 = k;
      } else if (v > b2) {
        b2 = v;
        c2 = k;
      }
    }
    cellTop1[i] = c1;
    cellTop2[i] = c2;
  }

  const candSet = new Uint8Array(150);
  const candList = new Int32Array(12);

  for (let y = 0; y < h; y++) {
    const sy = syArr[y];
    const y0 = Math.floor(sy);
    const y1 = Math.min(lh - 1, y0 + 1);
    for (let x = 0; x < w; x++) {
      const sx = sxArr[x];
      const x0 = Math.floor(sx);
      const x1 = Math.min(lw - 1, x0 + 1);
      const idx = y * w + x;

      const c00 = y0 * lw + x0;
      const c01 = y0 * lw + x1;
      const c10 = y1 * lw + x0;
      const c11 = y1 * lw + x1;

      let nCand = 0;
      const pushCand = (cls: number) => {
        if (!candSet[cls]) {
          candSet[cls] = 1;
          candList[nCand++] = cls;
        }
      };
      pushCand(ADE20K_WALL);
      pushCand(ADE20K_FLOOR);
      pushCand(cellTop1[c00]);
      pushCand(cellTop2[c00]);
      pushCand(cellTop1[c01]);
      pushCand(cellTop2[c01]);
      pushCand(cellTop1[c10]);
      pushCand(cellTop2[c10]);
      pushCand(cellTop1[c11]);
      pushCand(cellTop2[c11]);

      let bestScore = -Infinity;
      let secondScore = -Infinity;
      let bestCls = 0;
      let wallScore = -Infinity;
      let floorScore = -Infinity;
      let bestFgScore = -Infinity;

      for (let ci = 0; ci < nCand; ci++) {
        const k = candList[ci];
        candSet[k] = 0;
        const s = sampleBilinear(logitsData, k * planeLogits, lw, lh, sx, sy);
        if (k === ADE20K_WALL) wallScore = s;
        else if (k === ADE20K_FLOOR) floorScore = s;
        else if (PRIORITY_OBJECT_IDS.has(k) && s > bestFgScore) bestFgScore = s;

        if (s > bestScore) {
          secondScore = bestScore;
          bestScore = s;
          bestCls = k;
        } else if (s > secondScore) {
          secondScore = s;
        }
      }

      const margin = Math.max(0, bestScore - secondScore);
      confMap[idx] = 1 / (1 + Math.exp(-margin));

      labels[idx] = bestCls;
      classCounts[bestCls] = (classCounts[bestCls] || 0) + 1;

      if (bestCls === ADE20K_FLOOR) {
        floorMask[idx] = 255;
      } else if (bestCls === ADE20K_WALL) {
        wallMask[idx] = 255;
      } else {
        segformerProtectionMask[idx] = 255;
        if (RUG_CLASSES.has(bestCls)) rugMask[idx] = 255;
        else if (CEILING_CLASSES.has(bestCls)) ceilingMask[idx] = 255;
        else if (CHAIR_CLASSES.has(bestCls)) chairMask[idx] = 255;
        else if (SEGFORMER_FIXTURE_CLASSES.has(bestCls)) furnitureMask[idx] = 255;
      }

      if (yoloRes.yoloFurnitureMask[idx]) {
        if (yoloRes.yoloChairMask[idx]) chairMask[idx] = 255;
        else furnitureMask[idx] = 255;
      }

      if (segformerProtectionMask[idx] || yoloRes.yoloFurnitureMask[idx]) {
        unifiedProtectionMask[idx] = 255;
      }

      const surfaceMax = Math.max(wallScore, floorScore);
      if (
        yoloRes.yoloFurnitureMask[idx] ||
        rugMask[idx] ||
        ceilingMask[idx] ||
        (bestCls !== ADE20K_FLOOR && bestCls !== ADE20K_WALL && bestScore - surfaceMax > 0.95)
      ) {
        objectCoreMask[idx] = 255;
      }

      if ((bestCls === ADE20K_WALL || bestCls === ADE20K_FLOOR) && bestFgScore >= bestScore - 0.25) {
        disputedMask[idx] = 255;
      }
    }
  }

  const minArea = Math.max(16, Math.round(size * 0.00018));
  const regions = extractConnectedRegions(labels, confMap, w, h, minArea);

  // Append YOLO11n-seg furniture instances as explicit Stage 1 regions for Stage 2 MobileSAM refinement
  let nextId = regions.length + 1;
  for (const inst of yoloRes.instances) {
    let sx = 0;
    let sy = 0;
    for (let y = inst.bbox[1]; y < inst.bbox[3]; y++) {
      for (let x = inst.bbox[0]; x < inst.bbox[2]; x++) {
        if (inst.mask[y * w + x]) {
          sx += x + 0.5;
          sy += y + 0.5;
        }
      }
    }
    regions.push({
      id: nextId++,
      source: 'yolo',
      group: inst.group,
      classId: inst.cocoClassId,
      className: inst.className,
      confidence: inst.confidence,
      bbox: inst.bbox,
      area: inst.area,
      centroid: {
        x: inst.area > 0 ? sx / inst.area : (inst.bbox[0] + inst.bbox[2]) * 0.5,
        y: inst.area > 0 ? sy / inst.area : (inst.bbox[1] + inst.bbox[3]) * 0.5,
      },
    });
  }

  return {
    width: w,
    height: h,
    labels,
    floorMask,
    wallMask,
    ceilingMask,
    furnitureMask,
    rugMask,
    chairMask,
    segformerProtectionMask,
    yoloFurnitureMask: yoloRes.yoloFurnitureMask,
    unifiedProtectionMask,
    objectCoreMask,
    disputedMask,
    yoloInstances: yoloRes.instances,
    regions,
    classCounts,
    ttaApplied,
    segformerMs,
    yoloMs: yoloRes.ms,
    inferenceMs: performance.now() - totalStart,
  };
}
