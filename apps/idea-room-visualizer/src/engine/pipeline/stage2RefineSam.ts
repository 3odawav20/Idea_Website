import type * as ort from 'onnxruntime-web';
import type { Stage1Result, Stage2Result, SurfaceRefinement } from './types';
import { readRaster, type TransferableRaster } from './rgbaUtil';

export const MANDATORY_IOU_THRESHOLD = 0.7;

// MobileSAM TinyViT encoder requires 1024x1024 input; decoder grid defaults to 512 (Fix 7)
const SAM_ENCODER_SIZE = 1024;
const SAM_PROMPT_SIZE = 1024;
const SAM_MEAN = [123.675, 116.28, 103.53];
const SAM_STD = [58.395, 57.12, 57.375];

export function safeDisposeTensor(t: ort.Tensor | null | undefined): void {
  try {
    if (t && typeof (t as unknown as { dispose?: () => void }).dispose === 'function') {
      t.dispose();
    }
  } catch {
    // Tensor already disposed
  }
}

function fitSize(w: number, h: number, target: number): [number, number] {
  const scale = target / Math.max(w, h);
  return [Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))];
}

/**
 * Encode the <=1024x1024 downscaled room image once with MobileSAM TinyViT encoder.
 * Explicitly disposes input and non-embedding output tensors immediately.
 */
export async function encodeImageSam(
  bitmap: TransferableRaster,
  encoder: ort.InferenceSession,
  ortModule: typeof ort,
): Promise<{ embedding: ort.Tensor; ms: number }> {
  const start = performance.now();
  const [nw, nh] = fitSize(bitmap.width, bitmap.height, SAM_ENCODER_SIZE);
  const data = readRaster(bitmap, nw, nh);

  const plane = SAM_ENCODER_SIZE * SAM_ENCODER_SIZE;
  const tensorData = new Float32Array(3 * plane);
  for (let y = 0; y < nh; y++) {
    for (let x = 0; x < nw; x++) {
      const srcIdx = (y * nw + x) * 4;
      const dstIdx = y * SAM_ENCODER_SIZE + x;
      for (let c = 0; c < 3; c++) {
        tensorData[c * plane + dstIdx] = (data[srcIdx + c] - SAM_MEAN[c]) / SAM_STD[c];
      }
    }
  }

  const inputName = encoder.inputNames[0] || 'input_image';
  const embName = encoder.outputNames[0] || 'image_embeddings';
  const input = new ortModule.Tensor('float32', tensorData, [1, 3, SAM_ENCODER_SIZE, SAM_ENCODER_SIZE]);
  try {
    const out = await encoder.run({ [inputName]: input });
    for (const [k, v] of Object.entries(out)) {
      if (k !== embName) safeDisposeTensor(v);
    }
    return { embedding: out[embName], ms: performance.now() - start };
  } finally {
    safeDisposeTensor(input);
  }
}

/**
 * Run MobileSAM mask decoder at controlled decoder grid resolution (default 512 max-side vs 1024 benchmark).
 * Disposes all intermediate prompt and output tensors immediately after extracting the compact Uint8Array mask.
 */
export async function decodeBoxAndPoints(
  decoder: ort.InferenceSession,
  embedding: ort.Tensor,
  w: number,
  h: number,
  box: [number, number, number, number] | null,
  points: { x: number; y: number; label: 0 | 1 }[],
  ortModule: typeof ort,
  decoderMaxDim: 512 | 1024 = 512,
): Promise<{ mask: Uint8Array; iou: number }> {
  const [pw, ph] = fitSize(w, h, SAM_PROMPT_SIZE);
  const [dw, dh] = fitSize(w, h, decoderMaxDim);

  const allCoords: [number, number][] = [];
  const allLabels: number[] = [];

  if (box) {
    allCoords.push([box[0] * pw, box[1] * ph]);
    allLabels.push(2);
    allCoords.push([box[2] * pw, box[3] * ph]);
    allLabels.push(3);
  }
  for (const p of points) {
    allCoords.push([
      Math.max(0, Math.min(pw - 0.5, p.x * pw)),
      Math.max(0, Math.min(ph - 0.5, p.y * ph)),
    ]);
    allLabels.push(p.label);
  }
  if (!box) {
    allCoords.push([0, 0]);
    allLabels.push(-1);
  }

  const count = allCoords.length;
  const coordsArr = new Float32Array(count * 2);
  const labelsArr = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    coordsArr[i * 2] = allCoords[i][0];
    coordsArr[i * 2 + 1] = allCoords[i][1];
    labelsArr[i] = allLabels[i];
  }

  const pointCoords = new ortModule.Tensor('float32', coordsArr, [1, count, 2]);
  const pointLabels = new ortModule.Tensor('float32', labelsArr, [1, count]);

  let result: ort.InferenceSession.OnnxValueMapType | null = null;
  try {
    result = await decoder.run({
      image_embeddings: embedding,
      point_coords: pointCoords,
      point_labels: pointLabels,
    });
    const masksTensor = result[decoder.outputNames[0]];
    const iouTensor = result[decoder.outputNames[1]];
    const iou = Number((iouTensor.data as Float32Array)[0]);
    const mh = Number(masksTensor.dims.at(-2)!); // 256
    const mw = Number(masksTensor.dims.at(-1)!); // 256
    const raw = masksTensor.data as Float32Array;

    // Evaluate bilinearly directly onto working [w x h] grid (eliminates redundant 1024x576 intermediate pass)
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      const sy = Math.max(0, (((y + 0.5) * ph) / h) * (mh / SAM_PROMPT_SIZE) - 0.5);
      const y0 = Math.floor(sy);
      const y1 = Math.min(y0 + 1, mh - 1);
      const fy = sy - y0;
      const r0 = y0 * mw;
      const r1 = y1 * mw;
      const dstRow = y * w;
      for (let x = 0; x < w; x++) {
        const sx = Math.max(0, (((x + 0.5) * pw) / w) * (mw / SAM_PROMPT_SIZE) - 0.5);
        const x0 = Math.floor(sx);
        const x1 = Math.min(x0 + 1, mw - 1);
        const fx = sx - x0;
        const a = raw[r0 + x0] * (1 - fx) + raw[r0 + x1] * fx;
        const b = raw[r1 + x0] * (1 - fx) + raw[r1 + x1] * fx;
        if (a * (1 - fy) + b * fy > 0) {
          out[dstRow + x] = 255;
        }
      }
    }
    return { mask: out, iou };
  } finally {
    safeDisposeTensor(pointCoords);
    safeDisposeTensor(pointLabels);
    if (result) {
      Object.values(result).forEach((t) => safeDisposeTensor(t));
    }
  }
}

function interiorDistance(mask: Uint8Array, w: number, h: number, targetVal: number): Int32Array {
  const dist = new Int32Array(w * h);
  const INF = w + h;
  for (let i = 0; i < mask.length; i++) {
    dist[i] = mask[i] === targetVal ? INF : 0;
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!dist[i]) continue;
      let d = dist[i];
      if (x > 0) d = Math.min(d, dist[i - 1] + 1);
      if (y > 0) d = Math.min(d, dist[i - w] + 1);
      dist[i] = d;
    }
  }
  for (let y = h - 1; y >= 0; y--) {
    for (let x = w - 1; x >= 0; x--) {
      const i = y * w + x;
      if (!dist[i]) continue;
      let d = dist[i];
      if (x + 1 < w) d = Math.min(d, dist[i + 1] + 1);
      if (y + 1 < h) d = Math.min(d, dist[i + w] + 1);
      dist[i] = d;
    }
  }
  return dist;
}

export function detectThinProtectedRidges(
  rgb: Uint8ClampedArray,
  protectedMask: Uint8Array,
  wallMask: Uint8Array,
  w: number,
  h: number,
): Uint8Array {
  const out = protectedMask.slice();
  const lum = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    lum[i] = rgb[i * 4] * 0.2126 + rgb[i * 4 + 1] * 0.7152 + rgb[i * 4 + 2] * 0.0722;
  }

  const ridge = new Uint8Array(w * h);
  const steps = [1, w, w - 1, w + 1];
  const baseR = Math.max(3, Math.round(Math.min(w, h) * 0.006));
  const radii = [Math.max(2, baseR - 2), baseR, baseR + 3];
  const maxR = radii[2];

  for (let y = maxR; y < h - maxR; y++) {
    for (let x = maxR; x < w - maxR; x++) {
      const idx = y * w + x;
      const center = lum[idx];
      if (center > 160) continue;
      for (let s = 0; s < steps.length; s++) {
        const step = steps[s];
        let hit = false;
        for (let r = 0; r < radii.length; r++) {
          const sc = radii[r];
          const a = lum[idx - sc * step];
          const b = lum[idx + sc * step];
          if (Math.min(a, b) - center >= 26 && Math.abs(a - b) < 62) {
            hit = true;
            break;
          }
        }
        if (hit) {
          ridge[idx] = 1;
          break;
        }
      }
    }
  }

  const queue = new Int32Array(w * h);
  for (let i = 0; i < ridge.length; i++) {
    if (!ridge[i]) continue;
    let head = 0;
    let tail = 1;
    let anchors = 0;
    let wallPixels = 0;
    let toneSum = 0;
    let left = w;
    let right = 0;
    let top = h;
    let bottom = 0;
    queue[0] = i;
    ridge[i] = 0;

    while (head < tail) {
      const at = queue[head++];
      const x = at % w;
      const y = (at - x) / w;
      const nearObj =
        out[at] > 0 ||
        [baseR, baseR * 2].some(
          (off) =>
            (x >= off && out[at - off] > 0) ||
            (x + off < w && out[at + off] > 0) ||
            (y >= off && out[at - off * w] > 0) ||
            (y + off < h && out[at + off * w] > 0),
        );
      if (nearObj) anchors++;
      if (wallMask[at]) wallPixels++;
      toneSum += lum[at];
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;

      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const step = dy * w + dx;
          const adj = at + step;
          if (adj < 0 || adj >= ridge.length) continue;
          let next = adj;
          if (!ridge[adj]) {
            const adj2 = at + step * 2;
            if (adj2 >= 0 && adj2 < ridge.length && lum[adj] < lum[at] + 25) next = adj2;
          }
          if (!ridge[next]) continue;
          ridge[next] = 0;
          queue[tail++] = next;
        }
      }
    }

    const length = Math.hypot(right - left, bottom - top);
    const width = Math.min(right - left, bottom - top);
    const attached = anchors >= Math.min(10, Math.max(3, tail * 0.1));
    const raisedFitting =
      wallPixels >= tail * 0.92 &&
      toneSum / tail < 82 &&
      length >= 19 &&
      length <= Math.min(w, h) * 0.18 &&
      width >= 5 &&
      tail >= 28;
    if (length < 12 || tail / length > baseR * 2.6 || (!attached && !raisedFitting)) continue;
    for (let k = 0; k < tail; k++) out[queue[k]] = 255;
  }

  return out;
}

export function resolveExclusiveSurfaceMasks(
  floor: Uint8Array,
  wall: Uint8Array,
  wallComponents: { mask: Uint8Array; iou: number }[],
  protectedMask: Uint8Array,
  stage1Labels: Uint8Array,
  w = 0,
  h = 0,
) {
  for (let i = 0; i < floor.length; i++) {
    if (protectedMask[i]) {
      floor[i] = 0;
      wall[i] = 0;
      continue;
    }
    if (floor[i] && wall[i]) {
      if (stage1Labels[i] === 3) wall[i] = 0;
      else if (stage1Labels[i] === 0) floor[i] = 0;
      else {
        floor[i] = 0;
        wall[i] = 0;
      }
    }
  }

  // Watertight surface-seam closure: close narrow unclaimed gaps (!protected && !floor && !wall)
  // between wall and floor or beside fixtures so zero raw background cracks remain at seams.
  if (w > 0 && h > 0 && w * h === floor.length) {
    const total = floor.length;
    const owner = new Uint8Array(total); // 1 = floor, 2..N = wallComponent+2 (or 2 = wall)
    const dist = new Uint16Array(total);
    dist.fill(65535);
    const queue = new Int32Array(total);
    let head = 0;
    let tail = 0;

    for (let i = 0; i < total; i++) {
      if (floor[i]) {
        owner[i] = 1;
        dist[i] = 0;
        queue[tail++] = i;
      } else if (wall[i]) {
        let compId = 2;
        for (let c = 0; c < wallComponents.length; c++) {
          if (wallComponents[c].mask[i]) {
            compId = c + 2;
            break;
          }
        }
        owner[i] = compId;
        dist[i] = 0;
        queue[tail++] = i;
      }
    }

    const maxGapDist = Math.max(8, Math.round(Math.min(w, h) * 0.04));
    while (head < tail) {
      const p = queue[head++];
      const nextD = dist[p] + 1;
      if (nextD > maxGapDist) continue;
      const curOwner = owner[p];
      const x = p % w;
      const neighbors = [
        x > 0 ? p - 1 : -1,
        x + 1 < w ? p + 1 : -1,
        p >= w ? p - w : -1,
        p + w < total ? p + w : -1,
      ];
      for (const n of neighbors) {
        if (n < 0 || protectedMask[n] || owner[n]) continue;
        owner[n] = curOwner;
        dist[n] = nextD;
        queue[tail++] = n;
      }
    }

    for (let i = 0; i < total; i++) {
      if (protectedMask[i] || floor[i] || wall[i] || !owner[i]) continue;
      if (owner[i] === 1) {
        floor[i] = 255;
      } else {
        wall[i] = 255;
        const cIdx = owner[i] - 2;
        if (cIdx >= 0 && cIdx < wallComponents.length) {
          wallComponents[cIdx].mask[i] = 255;
        }
      }
    }
  }

  for (const wc of wallComponents) {
    for (let i = 0; i < wc.mask.length; i++) {
      if (!wall[i]) wc.mask[i] = 0;
    }
  }
}

function erodeBinary(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  const out = new Uint8Array(mask.length);
  for (let y = r; y < h - r; y++) {
    for (let x = r; x < w - r; x++) {
      const i = y * w + x;
      if (!mask[i]) continue;
      let ok = true;
      for (let dy = -r; dy <= r && ok; dy++) {
        for (let dx = -r; dx <= r && ok; dx++) {
          if (!mask[(y + dy) * w + (x + dx)]) {
            ok = false;
            break;
          }
        }
      }
      if (ok) out[i] = 255;
    }
  }
  return out;
}

interface ComponentWithBox {
  area: number;
  bx0: number;
  by0: number;
  bx1: number;
  by1: number;
  mask: Uint8Array;
}

function extractComponentsWithStats(mask: Uint8Array, w: number, h: number, minArea: number): ComponentWithBox[] {
  const seen = new Uint8Array(mask.length);
  const queue = new Int32Array(mask.length);
  const components: ComponentWithBox[] = [];

  for (let i = 0; i < mask.length; i++) {
    if (!mask[i] || seen[i]) continue;
    let head = 0;
    let tail = 1;
    queue[0] = i;
    seen[i] = 1;
    let bx0 = w;
    let by0 = h;
    let bx1 = 0;
    let by1 = 0;

    while (head < tail) {
      const p = queue[head++];
      const x = p % w;
      const y = (p - x) / w;
      if (x < bx0) bx0 = x;
      if (x + 1 > bx1) bx1 = x + 1;
      if (y < by0) by0 = y;
      if (y + 1 > by1) by1 = y + 1;
      if (x > 0 && mask[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; queue[tail++] = p - 1; }
      if (x + 1 < w && mask[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; queue[tail++] = p + 1; }
      if (p >= w && mask[p - w] && !seen[p - w]) { seen[p - w] = 1; queue[tail++] = p - w; }
      if (p + w < mask.length && mask[p + w] && !seen[p + w]) { seen[p + w] = 1; queue[tail++] = p + w; }
    }
    if (tail < minArea) continue;
    const comp = new Uint8Array(mask.length);
    for (let k = 0; k < tail; k++) comp[queue[k]] = 255;
    components.push({ area: tail, bx0, by0, bx1, by1, mask: comp });
  }

  components.sort((a, b) => b.area - a.area);
  return components;
}

function sampleDistancePeaks(
  mask: Uint8Array,
  w: number,
  h: number,
  k: number,
  label: 0 | 1,
): { x: number; y: number; label: 0 | 1 }[] {
  const dt = interiorDistance(mask, w, h, 255);
  const minR = Math.max(8, Math.round(Math.min(w, h) * 0.06));
  const r2 = minR * minR;
  const pts: { x: number; y: number; label: 0 | 1 }[] = [];

  for (let iter = 0; iter < k; iter++) {
    let bestVal = 1;
    let bestIdx = -1;
    for (let i = 0; i < dt.length; i++) {
      if (dt[i] > bestVal) {
        bestVal = dt[i];
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    const px = bestIdx % w;
    const py = (bestIdx - px) / w;
    pts.push({ x: (px + 0.5) / w, y: (py + 0.5) / h, label });

    const y0 = Math.max(0, py - minR);
    const y1 = Math.min(h - 1, py + minR);
    const x0 = Math.max(0, px - minR);
    const x1 = Math.min(w - 1, px + minR);
    for (let yy = y0; yy <= y1; yy++) {
      const dy = yy - py;
      const row = yy * w;
      for (let xx = x0; xx <= x1; xx++) {
        const dx = xx - px;
        if (dx * dx + dy * dy <= r2) dt[row + xx] = 0;
      }
    }
  }
  return pts;
}

/**
 * Step 2A: Refine Ceiling, Architectural Windows/Mirrors/Curtains, and Semantic/YOLO Fixtures FIRST
 * so strict bitwise subtraction isolates clean Wall and Floor seeds before surface SAM prompting.
 */
export async function refineFurnitureProtectionStage2(
  decoder: ort.InferenceSession,
  embedding: ort.Tensor,
  stage1: Stage1Result,
  workingRgb: Uint8ClampedArray,
  ortModule: typeof ort,
  decoderMaxDim: 512 | 1024 = 1024,
): Promise<{
  protectedForeground: Uint8Array;
  ceilingRefined: Uint8Array;
  ms: number;
  proposalsAttempted: number;
  proposalsAccepted: number;
}> {
  const start = performance.now();
  const { width: w, height: h, labels } = stage1;
  const size = w * h;
  let proposalsAttempted = 0;
  let proposalsAccepted = 0;

  const protectedForeground = new Uint8Array(size);
  const ceilingRefined = new Uint8Array(size);

  // 1. Ceiling (ADE20K class 5) — snap to exact ceiling molding / LED cove line
  const ceilComps = extractComponentsWithStats(stage1.ceilingMask, w, h, Math.max(40, Math.round(size * 0.0002)));
  const wallNegForCeil = sampleDistancePeaks(stage1.wallMask, w, h, 3, 0);
  const ceilPadY = Math.max(3, Math.round(0.025 * h));
  for (const cc of ceilComps.slice(0, 2)) {
    const cbox: [number, number, number, number] = [
      cc.bx0 / w,
      cc.by0 / h,
      cc.bx1 / w,
      Math.min(h, cc.by1 + ceilPadY) / h,
    ];
    const cpos = sampleDistancePeaks(cc.mask, w, h, 3, 1);
    proposalsAttempted++;
    const { mask: sm, iou } = await decodeBoxAndPoints(
      decoder,
      embedding,
      w,
      h,
      cbox,
      [...cpos, ...wallNegForCeil],
      ortModule,
      decoderMaxDim,
    );
    let samArea = 0;
    for (let i = 0; i < size; i++) if (sm[i]) samArea++;
    if (iou >= MANDATORY_IOU_THRESHOLD && samArea <= cc.area * 1.85) {
      proposalsAccepted++;
      for (let i = 0; i < size; i++) {
        if (sm[i]) {
          ceilingRefined[i] = 255;
          protectedForeground[i] = 255;
        }
      }
    } else {
      for (let i = 0; i < size; i++) {
        if (cc.mask[i]) {
          ceilingRefined[i] = 255;
          protectedForeground[i] = 255;
        }
      }
    }
  }

  // Trim ONLY true glowing recessed LED cove strips (lBelow >= 225 & sharp +38 jump) so white walls never eat into ceilings
  const maxCoveTrim = Math.max(4, Math.round(0.03 * h));
  const maxCeilY = Math.round(0.24 * h);
  const lumAt = (px: number, py: number) => {
    const off = (py * w + px) * 4;
    return 0.299 * workingRgb[off] + 0.587 * workingRgb[off + 1] + 0.114 * workingRgb[off + 2];
  };
  for (let x = 0; x < w; x++) {
    if (!ceilingRefined[x]) continue;
    let yBot = 0;
    while (yBot + 1 < maxCeilY && ceilingRefined[(yBot + 1) * w + x]) yBot++;
    if (yBot < 5 || yBot >= maxCeilY - 1) continue;
    const searchTop = Math.max(2, yBot - maxCoveTrim);
    let snapY = -1;
    let bestJump = 38;
    for (let y = searchTop; y <= yBot; y++) {
      const lBelow = lumAt(x, y);
      const lAbove = lumAt(x, y - 2);
      const jump = lBelow - lAbove;
      if (lBelow >= 225 && jump > bestJump) {
        bestJump = jump;
        snapY = y;
      }
    }
    if (snapY > 0) {
      for (let y = snapY; y <= yBot; y++) {
        const idx = y * w + x;
        ceilingRefined[idx] = 0;
        if (!stage1.rugMask[idx]) protectedForeground[idx] = 0;
      }
    }
  }

  // 2. Separate full-height Windows/Doors (classes 4, 8, 14, 147) from Wall-Mounted Mirror Reflections
  let floorTopY = h;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let found = false;
    for (let x = 0; x < w; x++) {
      if (stage1.floorMask[row + x]) { found = true; break; }
    }
    if (found) { floorTopY = y; break; }
  }

  const winDoorSeed = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    const c = labels[i];
    if (c === 4 || c === 8 || c === 14 || c === 147) winDoorSeed[i] = 255;
  }
  const winComps = extractComponentsWithStats(winDoorSeed, w, h, Math.max(30, Math.round(size * 0.0001)));
  const realOpening = new Uint8Array(size);
  const wallMirrorRefl = new Uint8Array(size);
  for (const wc of winComps) {
    const bh = wc.by1 - wc.by0;
    if (wc.by1 >= floorTopY - Math.round(0.05 * h) || bh >= Math.round(0.5 * h)) {
      for (let i = 0; i < size; i++) if (wc.mask[i]) realOpening[i] = 255;
    } else {
      for (let i = 0; i < size; i++) if (wc.mask[i]) wallMirrorRefl[i] = 255;
    }
  }

  const alreadyRefinedMask = new Uint8Array(size);

  // Architectural window/glass-door openings: refine with SAM + regularize vertical jambs on tall openings
  const openingComps = extractComponentsWithStats(realOpening, w, h, Math.max(24, Math.round(size * 0.00015)));
  for (const oc of openingComps.slice(0, 3)) {
    const obox: [number, number, number, number] = [oc.bx0 / w, oc.by0 / h, oc.bx1 / w, oc.by1 / h];
    const opos = sampleDistancePeaks(oc.mask, w, h, 4, 1);
    proposalsAttempted++;
    const { mask: sm, iou } = await decodeBoxAndPoints(decoder, embedding, w, h, obox, opos, ortModule, decoderMaxDim);
    let samArea = 0;
    for (let i = 0; i < size; i++) if (sm[i]) samArea++;
    const bh = oc.by1 - oc.by0;
    const bw = oc.bx1 - oc.bx0;
    const isTallWindow = bh >= Math.round(0.45 * h) && oc.area >= bw * bh * 0.55;
    if (iou >= MANDATORY_IOU_THRESHOLD && samArea <= oc.area * 1.6 && samArea >= oc.area * 0.55) {
      proposalsAccepted++;
      for (let i = 0; i < size; i++) if (oc.mask[i]) alreadyRefinedMask[i] = 255;
      if (isTallWindow) {
        // Regularize vertical window jambs so outdoor courtyard walls seen between upper trees and lower bushes stay protected
        let wx0 = oc.bx1, wx1 = oc.bx0;
        const minCol = Math.round(bh * 0.35);
        for (let x = oc.bx0; x < oc.bx1; x++) {
          let colCnt = 0;
          for (let y = oc.by0; y < oc.by1; y++) {
            const idx = y * w + x;
            if (sm[idx] || oc.mask[idx]) colCnt++;
          }
          if (colCnt >= minCol) {
            if (x < wx0) wx0 = x;
            if (x + 1 > wx1) wx1 = x + 1;
          }
        }
        if (wx1 > wx0) {
          for (let y = oc.by0; y < oc.by1; y++) {
            const row = y * w;
            for (let x = wx0; x < wx1; x++) protectedForeground[row + x] = 255;
          }
        }
      } else {
        for (let y = oc.by0; y < oc.by1; y++) {
          const row = y * w;
          for (let x = oc.bx0; x < oc.bx1; x++) {
            if (sm[row + x]) protectedForeground[row + x] = 255;
          }
        }
      }
    } else {
      for (let y = oc.by0; y < oc.by1; y++) {
        const row = y * w;
        for (let x = oc.bx0; x < oc.bx1; x++) {
          protectedForeground[row + x] = 255;
        }
      }
    }
  }

  // 3. Wall-Mounted Mirror (class 27 union wall-enclosed window/glass reflection)
  const mirrorSeed = new Uint8Array(size);
  let mirrorSeedCount = 0;
  let mx0 = w, my0 = h, mx1 = 0, my1 = 0;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      if (labels[i] === 27 || wallMirrorRefl[i]) {
        mirrorSeed[i] = 255;
        mirrorSeedCount++;
        if (x < mx0) mx0 = x;
        if (x + 1 > mx1) mx1 = x + 1;
        if (y < my0) my0 = y;
        if (y + 1 > my1) my1 = y + 1;
      }
    }
  }
  if (mirrorSeedCount >= Math.max(16, Math.round(size * 0.00008))) {
    const topY = my0 < Math.round(0.24 * h) ? 2 : Math.max(0, my0 - Math.round(0.04 * h));
    const padX = Math.round(0.008 * w);
    const by1M = Math.min(h, my1 + 2);
    const bx0M = Math.max(0, mx0 - padX);
    const bx1M = Math.min(w, mx1 + padX);
    const mbox: [number, number, number, number] = [bx0M / w, topY / h, bx1M / w, by1M / h];
    const mcx = 0.5 * (mbox[0] + mbox[2]);
    const mcy = 0.5 * (mbox[1] + mbox[3]);
    const mnegY = Math.min(h - 1, my1 + 4);
    const mpts: { x: number; y: number; label: 0 | 1 }[] = [
      { x: mcx, y: mcy, label: 1 },
      ...sampleDistancePeaks(mirrorSeed, w, h, 2, 1),
      { x: (bx0M + 0.30 * (bx1M - bx0M)) / w, y: (mnegY + 0.5) / h, label: 0 },
      { x: (bx0M + 0.65 * (bx1M - bx0M)) / w, y: (mnegY + 0.5) / h, label: 0 },
    ];
    proposalsAttempted++;
    const { mask: sm, iou } = await decodeBoxAndPoints(decoder, embedding, w, h, mbox, mpts, ortModule, decoderMaxDim);
    const boxArea = (bx1M - bx0M) * (by1M - topY);
    let samArea = 0;
    for (let i = 0; i < size; i++) if (sm[i]) samArea++;
    if (iou >= MANDATORY_IOU_THRESHOLD && samArea <= boxArea * 1.05) {
      proposalsAccepted++;
      for (let i = 0; i < size; i++) if (mirrorSeed[i]) alreadyRefinedMask[i] = 255;
      for (let y = topY; y < by1M; y++) {
        const row = y * w;
        for (let x = bx0M; x < bx1M; x++) {
          if (sm[row + x]) protectedForeground[row + x] = 255;
        }
      }
      // Restrict upperSubBox strictly to left 55% width so sloped mirror top never eats the wall to the right!
      const upperRightX = Math.round(bx0M + 0.55 * (bx1M - bx0M));
      const upperBotY = Math.round(topY + 0.30 * (by1M - topY));
      const upperSubBox: [number, number, number, number] = [
        bx0M / w,
        topY / h,
        upperRightX / w,
        upperBotY / h,
      ];
      const mtopPt = { x: (bx0M + 0.25 * (bx1M - bx0M)) / w, y: (topY + 0.14 * (by1M - topY)) / h, label: 1 as const };
      const mwallNeg = { x: Math.max(0.004, bx0M / w - 0.015), y: mtopPt.y, label: 0 as const };
      proposalsAttempted++;
      const { mask: smTop, iou: iouTop } = await decodeBoxAndPoints(
        decoder,
        embedding,
        w,
        h,
        upperSubBox,
        [mtopPt, mwallNeg],
        ortModule,
        decoderMaxDim,
      );
      let topArea = 0;
      for (let i = 0; i < size; i++) if (smTop[i]) topArea++;
      if (iouTop >= MANDATORY_IOU_THRESHOLD && topArea <= boxArea * 0.4) {
        proposalsAccepted++;
        for (let y = topY; y < upperBotY; y++) {
          const row = y * w;
          for (let x = bx0M; x < upperRightX; x++) {
            if (smTop[row + x]) protectedForeground[row + x] = 255;
          }
        }
      }
    } else {
      for (let i = 0; i < size; i++) if (mirrorSeed[i]) protectedForeground[i] = 255;
    }
  }

  // 4. Sheer / Hanging Curtains (ADE20K class 18) — refine per curtain box (NEVER box=null!) and bridge enclosed window transoms
  const curtainSeed = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    if (labels[i] === 18) curtainSeed[i] = 255;
  }
  const curtainComps = extractComponentsWithStats(curtainSeed, w, h, Math.max(20, Math.round(size * 0.00015)));
  const curtainPad = Math.max(3, Math.round(Math.min(w, h) * 0.008));
  const windowBayMask = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    if (realOpening[i] && protectedForeground[i]) windowBayMask[i] = 255;
  }

  for (const cc of curtainComps.slice(0, 3)) {
    const cx0 = Math.max(0, cc.bx0 - curtainPad);
    const cy0 = Math.max(0, cc.by0 - curtainPad);
    const cx1 = Math.min(w, cc.bx1 + curtainPad);
    const cy1 = Math.min(h, cc.by1 + curtainPad);
    const cbox: [number, number, number, number] = [cx0 / w, cy0 / h, cx1 / w, cy1 / h];
    const cPos = sampleDistancePeaks(cc.mask, w, h, 3, 1);
    const cNeg: { x: number; y: number; label: 0 | 1 }[] = [];
    const midY = Math.round((cc.by0 + cc.by1) * 0.5);
    if (cc.bx0 > 12 && labels[midY * w + (cc.bx0 - 8)] === 0) {
      cNeg.push({ x: (cc.bx0 - 8) / w, y: midY / h, label: 0 });
    }
    if (cc.bx1 + 12 < w && labels[midY * w + (cc.bx1 + 8)] === 0) {
      cNeg.push({ x: (cc.bx1 + 8) / w, y: midY / h, label: 0 });
    }
    proposalsAttempted++;
    const { mask: sm, iou } = await decodeBoxAndPoints(
      decoder,
      embedding,
      w,
      h,
      cbox,
      [...cPos, ...cNeg],
      ortModule,
      decoderMaxDim,
    );
    let samArea = 0;
    const boxArea = Math.max(1, (cx1 - cx0) * (cy1 - cy0));
    for (let i = 0; i < size; i++) if (sm[i]) samArea++;
    if (iou >= MANDATORY_IOU_THRESHOLD && samArea <= boxArea * 1.05 && samArea >= cc.area * 0.45) {
      proposalsAccepted++;
      for (let i = 0; i < size; i++) if (cc.mask[i]) alreadyRefinedMask[i] = 255;
      for (let y = cy0; y < cy1; y++) {
        const row = y * w;
        for (let x = cx0; x < cx1; x++) {
          if (sm[row + x]) {
            protectedForeground[row + x] = 255;
            windowBayMask[row + x] = 255;
          }
        }
      }
    } else {
      for (let i = 0; i < size; i++) {
        if (cc.mask[i]) {
          protectedForeground[i] = 255;
          windowBayMask[i] = 255;
        }
      }
    }
  }

  // Bridge narrow window transoms / glass gaps enclosed horizontally between parted curtains on the same window bay
  const bayComps = extractComponentsWithStats(windowBayMask, w, h, Math.max(60, Math.round(size * 0.001)));
  const maxTransomSpan = Math.round(w * 0.22);
  for (const bc of bayComps) {
    let hasWindow = false;
    for (let i = 0; i < size; i++) {
      if (bc.mask[i] && realOpening[i]) { hasWindow = true; break; }
    }
    if (!hasWindow) continue;
    for (let y = bc.by0; y < bc.by1; y++) {
      const row = y * w;
      let prevX = -1;
      for (let x = bc.bx0; x < bc.bx1; x++) {
        if (bc.mask[row + x]) {
          if (prevX >= 0 && x - prevX > 1 && x - prevX <= maxTransomSpan) {
            for (let gx = prevX + 1; gx < x; gx++) {
              protectedForeground[row + gx] = 255;
            }
          }
          prevX = x;
        }
      }
    }
  }

  // 4b. Rugs / carpets (ADE20K class 28): refine with padded SAM box + perspective-trapezoid regularization
  const rugComps = extractComponentsWithStats(stage1.rugMask, w, h, Math.max(30, Math.round(size * 0.0004)));
  for (let r = 0; r < rugComps.length; r++) {
    const rc = rugComps[r];
    let refined = false;
    if (r === 0 && rc.area >= Math.round(size * 0.004)) {
      const rpad = Math.max(5, Math.round(Math.min(w, h) * 0.02));
      const rx0 = Math.max(0, rc.bx0 - rpad);
      const ry0 = Math.max(0, rc.by0 - rpad);
      const rx1 = Math.min(w, rc.bx1 + rpad);
      const ry1 = Math.min(h, rc.by1 + rpad);
      const rbox: [number, number, number, number] = [rx0 / w, ry0 / h, rx1 / w, ry1 / h];
      const rpos = sampleDistancePeaks(rc.mask, w, h, 4, 1);
      const rneg: { x: number; y: number; label: 0 | 1 }[] = [];
      const rmx = Math.round((rc.bx0 + rc.bx1) * 0.5);
      const rmy = Math.round((rc.by0 + rc.by1) * 0.5);
      for (const [nx, ny] of [
        [rx0 - rpad, rmy],
        [rx1 + rpad, rmy],
        [rmx, ry1 + rpad],
      ]) {
        if (nx >= 0 && nx < w && ny >= 0 && ny < h && labels[ny * w + nx] === 3 && !stage1.rugMask[ny * w + nx]) {
          rneg.push({ x: (nx + 0.5) / w, y: (ny + 0.5) / h, label: 0 });
        }
      }
      proposalsAttempted++;
      const { mask: rsm, iou: riou } = await decodeBoxAndPoints(
        decoder,
        embedding,
        w,
        h,
        rbox,
        [...rpos, ...rneg],
        ortModule,
        decoderMaxDim,
      );
      let rArea = 0;
      let rOverlap = 0;
      const rBoxArea = Math.max(1, (rx1 - rx0) * (ry1 - ry0));
      for (let i = 0; i < size; i++) {
        if (rsm[i]) {
          rArea++;
          if (rc.mask[i]) rOverlap++;
        }
      }
      if (riou >= MANDATORY_IOU_THRESHOLD && rArea <= rBoxArea * 1.05 && rOverlap >= rc.area * 0.65) {
        proposalsAccepted++;
        refined = true;
        for (let i = 0; i < size; i++) if (rc.mask[i]) alreadyRefinedMask[i] = 255;
        const rugMaskLocal = new Uint8Array(size);
        let rugMinY = h, rugMaxY = 0;
        for (let y = ry0; y < ry1; y++) {
          const row = y * w;
          for (let x = rx0; x < rx1; x++) {
            const idx = row + x;
            const inRug = riou >= 0.82 ? rsm[idx] > 0 : rsm[idx] > 0 || rc.mask[idx] > 0;
            if (inRug) {
              rugMaskLocal[idx] = 255;
              if (y < rugMinY) rugMinY = y;
              if (y > rugMaxY) rugMaxY = y;
            }
          }
        }
        // Regularize rectangular/trapezoidal floor rugs (stripping floor-colored SAM rim bleed before fitting straight edges)
        let trapApplied = false;
        const rSpanH = rugMaxY - rugMinY + 1;
        if (rSpanH >= 16) {
          let fR = 0, fG = 0, fB = 0, fCnt = 0;
          let cR = 0, cG = 0, cB = 0, cCnt = 0;
          const sx0 = Math.max(0, rx0 - 14), sx1 = Math.min(w, rx1 + 14);
          for (let y = rugMinY; y <= rugMaxY; y++) {
            const row = y * w;
            for (let x = sx0; x < sx1; x++) {
              const idx = row + x;
              if (stage1.yoloFurnitureMask[idx]) continue;
              const p = idx * 4;
              if (rugMaskLocal[idx]) {
                cR += workingRgb[p]; cG += workingRgb[p + 1]; cB += workingRgb[p + 2]; cCnt++;
              } else if (stage1.floorMask[idx] && !rc.mask[idx]) {
                fR += workingRgb[p]; fG += workingRgb[p + 1]; fB += workingRgb[p + 2]; fCnt++;
              }
            }
          }
          const hasColorRef = fCnt >= 20 && cCnt >= 40;
          if (hasColorRef) {
            fR /= fCnt; fG /= fCnt; fB /= fCnt;
            cR /= cCnt; cG /= cCnt; cB /= cCnt;
          }
          const rugFloorContrast = hasColorRef ? Math.hypot(fR - cR, fG - cG, fB - cB) : 0;
          const isFloorColored = (idx: number): boolean => {
            if (rugFloorContrast < 22) return false;
            const p = idx * 4;
            const r = workingRgb[p], g = workingRgb[p + 1], b = workingRgb[p + 2];
            const dF = Math.hypot(r - fR, g - fG, b - fB);
            const dC = Math.hypot(r - cR, g - cG, b - cB);
            return dF < dC * 0.88;
          };

          const leftXs: { y: number; x: number }[] = [];
          const rightXs: { y: number; x: number }[] = [];
          let combinedRugTable = 0;
          for (let y = rugMinY; y <= rugMaxY; y++) {
            const row = y * w;
            let lx = -1;
            let rx = -1;
            for (let x = rx0; x < rx1; x++) {
              if (rugMaskLocal[row + x] || stage1.yoloFurnitureMask[row + x]) {
                combinedRugTable++;
              }
              if (rugMaskLocal[row + x]) {
                if (lx < 0) lx = x;
                rx = x;
              }
            }
            if (lx >= 0 && rx > lx) {
              for (let s = 0; s < 6 && lx < rx && isFloorColored(row + lx); s++) lx++;
              for (let s = 0; s < 6 && rx > lx && isFloorColored(row + rx); s--) rx--;
            }
            if (lx >= 0 && rx - lx >= (rx1 - rx0) * 0.45) {
              leftXs.push({ y, x: lx });
              rightXs.push({ y, x: rx });
            }
          }
          const olsFit = (pts: { y: number; x: number }[]): [number, number] | null => {
            if (pts.length < 6) return null;
            let sy = 0, sx = 0, syy = 0, syx = 0;
            for (const p of pts) {
              sy += p.y; sx += p.x; syy += p.y * p.y; syx += p.y * p.x;
            }
            const n = pts.length;
            const den = n * syy - sy * sy;
            if (Math.abs(den) < 1e-5) return [0, sx / n];
            const m = (n * syx - sy * sx) / den;
            return [m, (sx - m * sy) / n];
          };
          const fitEdge = (pts: { y: number; x: number }[], side: 'L' | 'R'): [number, number] | null => {
            const f0 = olsFit(pts);
            if (!f0) return null;
            // Trim outward SAM bulges (> 1.2px outside initial line) and refit
            const inliers = pts.filter((p) => {
              const pred = f0[0] * p.y + f0[1];
              return side === 'L' ? p.x >= pred - 1.2 : p.x <= pred + 1.2;
            });
            return olsFit(inliers) ?? f0;
          };
          const lFit = fitEdge(leftXs, 'L');
          const rFit = fitEdge(rightXs, 'R');
          if (lFit && rFit) {
            let trapArea = 0;
            for (let y = rugMinY; y <= rugMaxY; y++) {
              const lx = Math.max(rx0, Math.round(lFit[0] * y + lFit[1]));
              const rx = Math.min(rx1 - 1, Math.round(rFit[0] * y + rFit[1]));
              if (rx > lx) trapArea += rx - lx + 1;
            }
            if (trapArea > 0 && combinedRugTable / trapArea >= 0.65) {
              trapApplied = true;
              // Trim top/bottom 1px floor bleed as well if floor-colored
              let yTop = rugMinY;
              let yBot = rugMaxY;
              if (rugFloorContrast >= 22) {
                const midX = Math.round((rx0 + rx1) * 0.5);
                if (yTop < yBot && isFloorColored(yTop * w + midX)) yTop++;
                if (yBot > yTop && isFloorColored(yBot * w + midX)) yBot--;
              }
              for (let y = yTop; y <= yBot; y++) {
                const lx = Math.max(rx0, Math.round(lFit[0] * y + lFit[1]) + 1);
                const rx = Math.min(rx1 - 1, Math.round(rFit[0] * y + rFit[1]) - 1);
                const row = y * w;
                for (let x = lx; x <= rx; x++) protectedForeground[row + x] = 255;
              }
            }
          }
        }
        if (!trapApplied) {
          for (let i = 0; i < size; i++) if (rugMaskLocal[i]) protectedForeground[i] = 255;
        }
      }
    }
    if (!refined) {
      for (let i = 0; i < size; i++) if (rc.mask[i]) protectedForeground[i] = 255;
    }
  }

  // 5a. Direct YOLO11n-seg Furniture & Wall-Object Instances (Sofas, Armchairs, Tables, Clocks, TVs)
  // Never erode YOLO masks; refine top instances with MobileSAM bbox prompts for pixel-sharp edges!
  for (let i = 0; i < size; i++) {
    if (stage1.yoloFurnitureMask[i]) protectedForeground[i] = 255;
  }
  // Track pixels whose object boundary is already cleanly masked (YOLO11n-seg high-conf or MobileSAM)
  const samHandled = new Uint8Array(size);
  const yPad = Math.max(3, Math.round(Math.min(w, h) * 0.01));
  let yoloSamCount = 0;
  for (const inst of stage1.yoloInstances) {
    const rawBoxArea = Math.max(1, (inst.bbox[2] - inst.bbox[0]) * (inst.bbox[3] - inst.bbox[1]));
    // High-confidence solid YOLO11n-seg masks (sofas, armchairs) already cover their silhouette and get
    // 1px full-res color-affinity edge snapping in Stage 3; reserve SAM decode for sparse/small boxes (clocks, tables)
    if (inst.confidence >= 0.52 && inst.area >= rawBoxArea * 0.48) {
      for (let y = inst.bbox[1]; y < inst.bbox[3]; y++) {
        const row = y * w;
        for (let x = inst.bbox[0]; x < inst.bbox[2]; x++) {
          if (inst.mask[row + x]) samHandled[row + x] = 255;
        }
      }
      continue;
    }
    if (yoloSamCount >= 2) break;
    let alreadyCovered = 0;
    for (let y = inst.bbox[1]; y < inst.bbox[3]; y++) {
      const row = y * w;
      for (let x = inst.bbox[0]; x < inst.bbox[2]; x++) {
        if (inst.mask[row + x] && samHandled[row + x]) alreadyCovered++;
      }
    }
    if (inst.area > 0 && alreadyCovered > inst.area * 0.7) continue;
    yoloSamCount++;

    const ix0 = Math.max(0, inst.bbox[0] - yPad);
    const iy0 = Math.max(0, inst.bbox[1] - yPad);
    const ix1 = Math.min(w, inst.bbox[2] + yPad);
    const iy1 = Math.min(h, inst.bbox[3] + yPad);
    const ibox: [number, number, number, number] = [ix0 / w, iy0 / h, ix1 / w, iy1 / h];
    const ipos = sampleDistancePeaks(inst.mask, w, h, 3, 1);
    proposalsAttempted++;
    const { mask: ism, iou: iiou } = await decodeBoxAndPoints(
      decoder,
      embedding,
      w,
      h,
      ibox,
      ipos,
      ortModule,
      decoderMaxDim,
    );
    const iboxArea = Math.max(1, (ix1 - ix0) * (iy1 - iy0));
    let iArea = 0;
    for (let i = 0; i < size; i++) if (ism[i]) iArea++;
    if (iiou >= MANDATORY_IOU_THRESHOLD && iArea > 0 && iArea <= iboxArea * 0.98) {
      proposalsAccepted++;
      for (let y = iy0; y < iy1; y++) {
        const row = y * w;
        for (let x = ix0; x < ix1; x++) {
          if (ism[row + x]) {
            protectedForeground[row + x] = 255;
            samHandled[row + x] = 255;
          }
        }
      }
    }
  }

  // 5. Semantic Fixtures (Cabinets, Bathtubs, Sinks, Towels, Shelves/Niches) refined to sharp SAM edges
  // Exclude 2px dilation around YOLO furniture so SegFormer fringes around already-detected sofas/chairs aren't re-decoded
  const yoloDil = new Uint8Array(size);
  for (let y = 0; y < h; y++) {
    const y0y = Math.max(0, y - 2), y1y = Math.min(h - 1, y + 2);
    for (let x = 0; x < w; x++) {
      const x0y = Math.max(0, x - 2), x1y = Math.min(w - 1, x + 2);
      let anyY = false;
      for (let yy = y0y; yy <= y1y && !anyY; yy++) {
        for (let xx = x0y; xx <= x1y; xx++) {
          if (stage1.yoloFurnitureMask[yy * w + xx]) { anyY = true; break; }
        }
      }
      if (anyY) yoloDil[y * w + x] = 255;
    }
  }
  const yoloTight = erodeBinary(stage1.yoloFurnitureMask, w, h, 2);
  const rawNonSurf = new Uint8Array(size);
  const remNonSurf = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    const c = labels[i];
    if ((c !== 0 && c !== 3 && c !== 5 && c !== 121) || yoloTight[i]) {
      rawNonSurf[i] = 255;
      if (!protectedForeground[i] && !yoloDil[i] && !alreadyRefinedMask[i]) remNonSurf[i] = 255;
    }
  }
  // 1px dilation band around SegFormer/YOLO fixtures so large fixture boxes never bridge across narrow concave wall/floor corners
  const nearNonSurf = new Uint8Array(size);
  for (let y = 0; y < h; y++) {
    const y0d = Math.max(0, y - 1);
    const y1d = Math.min(h - 1, y + 1);
    for (let x = 0; x < w; x++) {
      const x0d = Math.max(0, x - 1);
      const x1d = Math.min(w - 1, x + 1);
      let hit = false;
      for (let yy = y0d; yy <= y1d && !hit; yy++) {
        const row = yy * w;
        for (let xx = x0d; xx <= x1d; xx++) {
          if (rawNonSurf[row + xx]) { hit = true; break; }
        }
      }
      if (hit) nearNonSurf[y * w + x] = 255;
    }
  }

  // Detach only elevated porcelain sinks (class 47) from countertop cabinets so their L-shaped union
  // never bridges across concave wall corners, while keeping recessed wall niches 100% intact in famRest!
  const famSink = new Uint8Array(size);
  const famRest = new Uint8Array(size);
  const cabinetOnly = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    const c = labels[i];
    if (c === 10) cabinetOnly[i] = 255;
    if (!remNonSurf[i]) continue;
    if (c === 47) famSink[i] = 255;
    else famRest[i] = 255;
  }
  const cabinetCore = erodeBinary(cabinetOnly, w, h, 2);
  for (let i = 0; i < size; i++) {
    if (cabinetCore[i]) protectedForeground[i] = 255;
  }

  const minFixArea = Math.max(110, Math.round(size * 0.001));
  const fixComps = [
    ...extractComponentsWithStats(famRest, w, h, minFixArea).slice(0, 3),
    ...extractComponentsWithStats(famSink, w, h, minFixArea).slice(0, 1),
  ]
    .sort((a, b) => b.area - a.area)
    .slice(0, 4);
  const pad = Math.max(4, Math.round(Math.min(w, h) * 0.01));
  const nicheRects: [number, number, number, number][] = [];
  for (const fc of fixComps) {
    const fcx = 0.5 * (fc.bx0 + fc.bx1);
    const fcy = 0.5 * (fc.by0 + fc.by1);
    // Skip secondary vase/bottle spill blobs hanging immediately inside/below an already-isolated wall niche
    if (nicheRects.some(([nx0, ny0, nx1, ny1]) => fcx >= nx0 - 6 && fcx <= nx1 + 6 && fcy >= ny0 - 6 && fcy <= ny1 + 16)) {
      for (let i = 0; i < size; i++) if (fc.mask[i]) samHandled[i] = 255;
      continue;
    }
    const isSmallDecor = fc.area < Math.round(size * 0.006);
    const topPad = isSmallDecor ? pad * 4 : pad;
    const fbox: [number, number, number, number] = [
      Math.max(0, fc.bx0 - pad) / w,
      Math.max(0, fc.by0 - topPad) / h,
      Math.min(w, fc.bx1 + pad) / w,
      Math.min(h, fc.by1 + pad) / h,
    ];
    const fpos = sampleDistancePeaks(fc.mask, w, h, 3, 1);
    const fneg: { x: number; y: number; label: 0 | 1 }[] = [];
    const midX = Math.round((fc.bx0 + fc.bx1) * 0.5);
    const midY = Math.round((fc.by0 + fc.by1) * 0.5);
    const off = pad * 2;
    for (const [nx, ny] of [
      [fc.bx0 - off, midY],
      [fc.bx1 + off, midY],
      [midX, fc.by0 - off],
      [midX, fc.by1 + off],
    ]) {
      if (nx >= 0 && nx < w && ny >= 0 && ny < h) {
        const c = labels[ny * w + nx];
        if (c === 0 || c === 3) fneg.push({ x: (nx + 0.5) / w, y: (ny + 0.5) / h, label: 0 });
      }
    }
    // Sample negative prompts inside concave wall/floor pockets enclosed by L-shaped fixtures (e.g. above folded towel)
    if (!isSmallDecor) {
      const boxSurfPocket = new Uint8Array(size);
      for (let y = fc.by0; y < fc.by1; y++) {
        const row = y * w;
        for (let x = fc.bx0; x < fc.bx1; x++) {
          const idx = row + x;
          if (!nearNonSurf[idx] && (labels[idx] === 0 || labels[idx] === 3)) boxSurfPocket[idx] = 255;
        }
      }
      fneg.push(...sampleDistancePeaks(boxSurfPocket, w, h, 4, 0));
    }

    proposalsAttempted++;
    const { mask: sm, iou } = await decodeBoxAndPoints(
      decoder,
      embedding,
      w,
      h,
      fbox,
      [...fpos, ...fneg],
      ortModule,
      decoderMaxDim,
    );
    let samArea = 0;
    let support = 0;
    for (let i = 0; i < size; i++) {
      if (sm[i]) {
        samArea++;
        if (rawNonSurf[i]) support++;
      }
    }
    const minSup = iou >= 0.85 ? 0.28 : 0.45;
    if (iou >= MANDATORY_IOU_THRESHOLD && samArea > 0 && samArea <= fc.area * 2.8 && support / samArea >= minSup) {
      proposalsAccepted++;
      for (let i = 0; i < size; i++) if (fc.mask[i]) samHandled[i] = 255;
      const y0 = Math.max(0, fc.by0 - topPad);
      const y1 = Math.min(h, fc.by1 + pad);
      const x0 = Math.max(0, fc.bx0 - pad);
      const x1 = Math.min(w, fc.bx1 + pad);
      let sx0 = w, sy0 = h, sx1 = 0, sy1 = 0, clippedCount = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * w;
        for (let x = x0; x < x1; x++) {
          if (sm[row + x]) {
            clippedCount++;
            if (x < sx0) sx0 = x;
            if (x + 1 > sx1) sx1 = x + 1;
            if (y < sy0) sy0 = y;
            if (y + 1 > sy1) sy1 = y + 1;
          }
        }
      }
      const sbw = sx1 - sx0;
      const sbh = sy1 - sy0;
      // Rectangular interior recessed wall niche: trim bottle/vase shadow droops to exact clean rectangle
      const isWallNiche =
        clippedCount >= Math.round(size * 0.0025) &&
        sx0 > Math.round(0.25 * w) &&
        sx1 < Math.round(0.85 * w) &&
        sy0 > Math.round(0.18 * h) &&
        sy1 < floorTopY - Math.round(0.04 * h) &&
        sbw > sbh * 1.25 &&
        clippedCount / Math.max(1, sbw * sbh) >= 0.58;

      if (isWallNiche) {
        let ny0 = sy0;
        let ny1 = sy1;
        for (let y = sy0; y < sy1; y++) {
          let rc = 0;
          const row = y * w;
          for (let x = sx0; x < sx1; x++) if (sm[row + x]) rc++;
          if (rc >= sbw * 0.58) { ny0 = y; break; }
        }
        for (let y = sy1 - 1; y >= ny0; y--) {
          let rc = 0;
          const row = y * w;
          for (let x = sx0; x < sx1; x++) if (sm[row + x]) rc++;
          if (rc >= sbw * 0.58) { ny1 = y + 1; break; }
        }
        const trimH = Math.max(1, ny1 - ny0);
        let nx0 = sx0;
        let nx1 = sx1;
        for (let x = sx0; x < sx1; x++) {
          let cc = 0;
          for (let y = ny0; y < ny1; y++) if (sm[y * w + x]) cc++;
          if (cc >= trimH * 0.55) { nx0 = x; break; }
        }
        for (let x = sx1 - 1; x >= nx0; x--) {
          let cc = 0;
          for (let y = ny0; y < ny1; y++) if (sm[y * w + x]) cc++;
          if (cc >= trimH * 0.55) { nx1 = x + 1; break; }
        }
        nicheRects.push([nx0, ny0, nx1, ny1]);
        for (let y = ny0; y < ny1; y++) {
          const row = y * w;
          for (let x = nx0; x < nx1; x++) protectedForeground[row + x] = 255;
        }
      } else {
        for (let y = y0; y < y1; y++) {
          const row = y * w;
          for (let x = x0; x < x1; x++) {
            const idx = row + x;
            if (!sm[idx]) continue;
            if (!isSmallDecor && (labels[idx] === 0 || labels[idx] === 3) && !nearNonSurf[idx]) continue;
            protectedForeground[idx] = 255;
          }
        }
      }
    } else if (fc.area >= Math.round(size * 0.008)) {
      for (let i = 0; i < size; i++) if (fc.mask[i]) protectedForeground[i] = 255;
    }
  }

  // SAFETY NET: every detected non-surface object that was NOT refined by SAM (small paintings, sconces,
  // clocks, fans, side tables, rejected proposals...) stays protected with its semantic/YOLO footprint.
  const unhandled = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    if (remNonSurf[i] && !samHandled[i]) unhandled[i] = 255;
  }
  for (const uc of extractComponentsWithStats(unhandled, w, h, Math.max(10, Math.round(size * 0.00008)))) {
    for (let i = 0; i < size; i++) if (uc.mask[i]) protectedForeground[i] = 255;
  }

  // 5c. Salient Wall-Mounted Objects (sconces, lamps, clocks, picture frames, fans, TV brackets) &
  // Wall-Floor Baseboard Consoles (e.g. low white TV stand) via local contrast/gradient + MobileSAM verification.
  {
    const L = new Float32Array(size);
    const C1 = new Float32Array(size);
    const C2 = new Float32Array(size);
    for (let i = 0; i < size; i++) {
      const p = i * 4;
      const r = workingRgb[p], g = workingRgb[p + 1], b = workingRgb[p + 2];
      L[i] = 0.299 * r + 0.587 * g + 0.114 * b;
      C1[i] = r - g;
      C2[i] = (r + g) * 0.5 - b;
    }
    const W1 = w + 1;
    const iL = new Float64Array(W1 * (h + 1));
    const i1 = new Float64Array(W1 * (h + 1));
    const i2 = new Float64Array(W1 * (h + 1));
    for (let y = 0; y < h; y++) {
      let rl = 0, r1 = 0, r2 = 0;
      for (let x = 0; x < w; x++) {
        const j = y * w + x;
        rl += L[j]; r1 += C1[j]; r2 += C2[j];
        const k = (y + 1) * W1 + (x + 1);
        iL[k] = iL[k - W1] + rl;
        i1[k] = i1[k - W1] + r1;
        i2[k] = i2[k - W1] + r2;
      }
    }
    const R = 12;
    const anom = new Uint8Array(size);
    for (let y = 1; y < h - 1; y++) {
      const ya = Math.max(0, y - R), yb = Math.min(h, y + R + 1);
      for (let x = 1; x < w - 1; x++) {
        const j = y * w + x;
        const onWall = stage1.wallMask[j] > 0 && !ceilingRefined[j] && !windowBayMask[j];
        const onFloorNearWall =
          stage1.floorMask[j] > 0 &&
          !stage1.rugMask[j] &&
          y > 4 &&
          (stage1.wallMask[j - w * 4] > 0 || stage1.wallMask[Math.max(0, j - w * 8)] > 0 || stage1.wallMask[Math.max(0, j - 6)] > 0);
        if (!onWall && !onFloorNearWall) continue;
        // Skip large already-refined furniture, but allow small unhandled seeds (fans/sconces/small frames) to merge with their brackets/bulbs
        if (protectedForeground[j] && !unhandled[j]) continue;

        const xa = Math.max(0, x - R), xb = Math.min(w, x + R + 1);
        const cnt = (yb - ya) * (xb - xa);
        const a = ya * W1 + xa, b = ya * W1 + xb, c = yb * W1 + xa, d = yb * W1 + xb;
        const bgL = (iL[d] - iL[b] - iL[c] + iL[a]) / cnt;
        const bg1 = (i1[d] - i1[b] - i1[c] + i1[a]) / cnt;
        const bg2 = (i2[d] - i2[b] - i2[c] + i2[a]) / cnt;
        const dl = Math.abs(L[j] - bgL);
        const dc = Math.hypot(C1[j] - bg1, C2[j] - bg2) * 1.3;
        const diff = Math.max(dl, dc);
        const gx = Math.abs(L[j + 1] - L[j - 1]) * 0.5;
        const gy = Math.abs(L[j + w] - L[j - w]) * 0.5;
        const grad = Math.max(gx, gy);

        if (onWall) {
          // Require physical edge gradient or strong color/darkness so soft lamp wall-glows & cast shadows are ignored
          if (
            (grad > 24 && diff > 20) ||
            dc > 32 ||
            dl > 52 ||
            (L[j] > 244 && grad > 18) ||
            unhandled[j]
          ) {
            anom[j] = 255;
          }
        } else if (onFloorNearWall) {
          if ((dl > 34 && grad > 30) || (L[j] > 228 && diff > 22)) {
            anom[j] = 255;
          }
        }
      }
    }

    // Morphological 5x5 close to bind lamp bulbs to brackets, frame borders, and stand cavities to tabletops
    const closedAnom = new Uint8Array(size);
    const tempDil = new Uint8Array(size);
    for (let y = 0; y < h; y++) {
      const y0c = Math.max(0, y - 2), y1c = Math.min(h - 1, y + 2);
      for (let x = 0; x < w; x++) {
        const x0c = Math.max(0, x - 2), x1c = Math.min(w - 1, x + 2);
        let any = false;
        for (let yy = y0c; yy <= y1c && !any; yy++) {
          for (let xx = x0c; xx <= x1c; xx++) {
            if (anom[yy * w + xx]) { any = true; break; }
          }
        }
        if (any) tempDil[y * w + x] = 255;
      }
    }
    for (let y = 0; y < h; y++) {
      const y0c = Math.max(0, y - 2), y1c = Math.min(h - 1, y + 2);
      for (let x = 0; x < w; x++) {
        if (!tempDil[y * w + x]) continue;
        const x0c = Math.max(0, x - 2), x1c = Math.min(w - 1, x + 2);
        let all = true;
        for (let yy = y0c; yy <= y1c && all; yy++) {
          for (let xx = x0c; xx <= x1c; xx++) {
            if (!tempDil[yy * w + xx]) { all = false; break; }
          }
        }
        if (all) closedAnom[y * w + x] = 255;
      }
    }

    const candBoxes = extractComponentsWithStats(closedAnom, w, h, 14)
      .filter((cb) => {
        if (cb.area > size * 0.035) return false;
        const bw = cb.bx1 - cb.bx0;
        const bh = cb.by1 - cb.by0;
        if (bw > w * 0.25 || bh > h * 0.36) return false;
        if (Math.max(bw, bh) / Math.max(1, Math.min(bw, bh)) > 5.0) return false;
        // Verify genuine wall/junction context around box
        const rx0 = Math.max(0, cb.bx0 - 3), rx1 = Math.min(w, cb.bx1 + 3);
        const ry0 = Math.max(0, cb.by0 - 3), ry1 = Math.min(h, cb.by1 + 3);
        // Reject LED backlight halos adjacent to mirrors or inside/below recessed wall niches
        if (nicheRects.some(([nx0, ny0, nx1, ny1]) => cb.bx1 >= nx0 - 8 && cb.bx0 <= nx1 + 8 && cb.by1 >= ny0 - 8 && cb.by0 <= ny1 + 14)) {
          return false;
        }
        let wallCnt = 0, floorCnt = 0, mirrorNear = 0, tot = 0;
        let minL = 255, maxL = 0;
        for (let y = ry0; y < ry1; y++) {
          for (let x = rx0; x < rx1; x++) {
            const k = y * w + x;
            tot++;
            if (stage1.wallMask[k]) wallCnt++;
            if (stage1.floorMask[k]) floorCnt++;
            if (mirrorSeed[k]) mirrorNear++;
            if (cb.mask[k]) {
              if (L[k] < minL) minL = L[k];
              if (L[k] > maxL) maxL = L[k];
            }
          }
        }
        if (mirrorNear > 0) return false;
        const touchesBoth = wallCnt >= tot * 0.15 && floorCnt >= tot * 0.15;
        if (touchesBoth) {
          return cb.area >= 32 && maxL - minL >= 90;
        }
        // Real wall fixtures (sconces, frames, fans, clocks, TV mounts) contain dark hardware (minL <= 140), never pure bright wall glow
        if (minL > 140) return false;
        // Skip boxes already refined by YOLO/SegFormer SAM passes (e.g. clocks, large paintings)
        let handledInBox = 0;
        for (let y = cb.by0; y < cb.by1; y++) {
          const row = y * w;
          for (let x = cb.bx0; x < cb.bx1; x++) {
            if (cb.mask[row + x] && samHandled[row + x]) handledInBox++;
          }
        }
        if (handledInBox >= cb.area * 0.6) return false;
        return wallCnt >= tot * 0.42 && maxL - minL >= 45;
      })
      .slice(0, 6);

    for (const cb of candBoxes) {
      // If a wall-floor baseboard stand cavity is detected, expand slightly left/up to include its bright tabletop
      let bx0 = Math.max(0, cb.bx0 - 3);
      let by0 = Math.max(0, cb.by0 - 3);
      let bx1 = Math.min(w, cb.bx1 + 3);
      let by1 = Math.min(h, cb.by1 + 3);
      let touchesFloor = false;
      for (let y = by0; y < by1 && !touchesFloor; y++) {
        for (let x = bx0; x < bx1; x++) {
          if (stage1.floorMask[y * w + x]) { touchesFloor = true; break; }
        }
      }
      let brightTopPt: { x: number; y: number; label: 0 | 1 } | null = null;
      if (touchesFloor) {
        const candX0 = Math.max(0, cb.bx0 - 15);
        const candY0 = Math.max(0, cb.by0 - 6);
        let bSumX = 0, bSumY = 0, bCnt = 0;
        for (let y = candY0; y < cb.by1; y++) {
          for (let x = candX0; x < cb.bx1; x++) {
            const idx = y * w + x;
            if (L[idx] >= 224 && !protectedForeground[idx]) {
              bSumX += x + 0.5;
              bSumY += y + 0.5;
              bCnt++;
            }
          }
        }
        if (bCnt >= 10) {
          bx0 = candX0;
          by0 = candY0;
          brightTopPt = { x: bSumX / bCnt / w, y: bSumY / bCnt / h, label: 1 };
        } else {
          // Skip bare wall-floor baseboard shadow strips that have no bright furniture top
          continue;
        }
      }

      const sbox: [number, number, number, number] = [bx0 / w, by0 / h, bx1 / w, by1 / h];
      const spos = sampleDistancePeaks(cb.mask, w, h, 2, 1);
      if (brightTopPt) spos.push(brightTopPt);
      if (by0 >= 6) {
        const midBx = Math.round((bx0 + bx1) * 0.5);
        if (stage1.wallMask[(by0 - 4) * w + midBx] && !anom[(by0 - 4) * w + midBx]) {
          spos.push({ x: (midBx + 0.5) / w, y: (by0 - 4 + 0.5) / h, label: 0 });
        }
      }
      proposalsAttempted++;
      const { mask: sm, iou } = await decodeBoxAndPoints(
        decoder,
        embedding,
        w,
        h,
        sbox,
        spos,
        ortModule,
        decoderMaxDim,
      );
      const bArea = Math.max(1, (bx1 - bx0) * (by1 - by0));
      let sArea = 0;
      for (let y = by0; y < by1; y++) {
        for (let x = bx0; x < bx1; x++) if (sm[y * w + x]) sArea++;
      }
      if (iou >= 0.85 && sArea >= 8 && sArea <= bArea * 0.98) {
        proposalsAccepted++;
        // Fill enclosed interior holes (e.g. inside rectangular TV bracket or picture frames) within [bx0..bx1, by0..by1]
        const lw = bx1 - bx0 + 2;
        const lh = by1 - by0 + 2;
        const ext = new Uint8Array(lw * lh);
        const q = new Int32Array(lw * lh);
        let qh = 0, qt = 1;
        q[0] = 0;
        ext[0] = 1;
        while (qh < qt) {
          const p = q[qh++];
          const lx = p % lw;
          const ly = (p - lx) / lw;
          for (const np of [lx > 0 ? p - 1 : -1, lx + 1 < lw ? p + 1 : -1, ly > 0 ? p - lw : -1, ly + 1 < lh ? p + lw : -1]) {
            if (np < 0 || ext[np]) continue;
            const nx = (np % lw) - 1;
            const ny = Math.floor(np / lw) - 1;
            const inObj = nx >= 0 && nx < bx1 - bx0 && ny >= 0 && ny < by1 - by0 && sm[(by0 + ny) * w + (bx0 + nx)] > 0;
            if (!inObj) {
              ext[np] = 1;
              q[qt++] = np;
            }
          }
        }
        for (let y = by0; y < by1; y++) {
          const row = y * w;
          for (let x = bx0; x < bx1; x++) {
            if (!ext[(y - by0 + 1) * lw + (x - bx0 + 1)]) {
              protectedForeground[row + x] = 255;
            }
          }
        }
      }
    }
  }

  // Enforce crisp rectangular wall moat around recessed wall niches so bottle/vase shadow spill never hangs below the shelf
  for (const [nx0, ny0, nx1, ny1] of nicheRects) {
    const my0 = Math.max(0, ny0 - 6);
    const my1 = Math.min(h, ny1 + 14);
    const mx0n = Math.max(0, nx0 - 6);
    const mx1n = Math.min(w, nx1 + 6);
    for (let y = my0; y < my1; y++) {
      const row = y * w;
      for (let x = mx0n; x < mx1n; x++) {
        const insideNiche = x >= nx0 && x < nx1 && y >= ny0 && y < ny1;
        if (insideNiche) {
          protectedForeground[row + x] = 255;
        } else if (stage1.wallMask[row + x] && !stage1.yoloFurnitureMask[row + x]) {
          protectedForeground[row + x] = 0;
        }
      }
    }
  }

  // Protect thin metallic faucets/fixtures attached strictly to plumbing/vanity classes
  const ridgeAnchors = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    const c = labels[i];
    if (protectedForeground[i] && (c === 10 || c === 27 || c === 37 || c === 47 || c === 65 || c === 70)) {
      ridgeAnchors[i] = 255;
    }
  }
  const ridgeGuarded = detectThinProtectedRidges(workingRgb, ridgeAnchors, stage1.wallMask, w, h);
  const minRidgeY = Math.round(0.26 * h);
  for (let y = minRidgeY; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (ridgeGuarded[row + x]) protectedForeground[row + x] = 255;
    }
  }

  // Add 1px safety rim above bathtubs and cabinets so wall never dips 1px onto fixture rims
  const rimGuard = new Uint8Array(size);
  for (let y = 1; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const idx = row + x;
      if (protectedForeground[idx]) {
        const c = labels[idx];
        if (c === 37 || c === 65 || c === 10 || c === 47 || c === 70) {
          rimGuard[idx - w] = 255;
        }
      }
    }
  }
  for (let i = 0; i < size; i++) {
    const c = labels[i];
    // Never clear explicit foreground instances, rugs, fan, clock, mirror,
    // painting, curtain or sconce. Do not restore raw ceiling logits over
    // the image-guided cove correction.
    if (rimGuard[i] || stage1.yoloFurnitureMask[i] || stage1.rugMask[i] ||
        (stage1.objectCoreMask[i] && (c === 139 || c === 148 || c === 27 ||
          c === 22 || c === 18 || c === 134 || c === 17))) {
      protectedForeground[i] = 255;
    }
  }

  return {
    protectedForeground,
    ceilingRefined,
    ms: performance.now() - start,
    proposalsAttempted,
    proposalsAccepted,
  };
}

/**
 * Step 2B: Refine FLOOR strictly after subtracting Protected Foreground (furniture, bathtub, cabinet, rug, ceiling).
 * Also recovers disconnected floor bays (e.g. walk-in shower floor) via tight sub-lobe bounding boxes.
 */
export async function refineFloorStage2(
  decoder: ort.InferenceSession,
  embedding: ort.Tensor,
  stage1: Stage1Result,
  ortModule: typeof ort,
  decoderMaxDim: 512 | 1024 = 1024,
  protectedMask?: Uint8Array,
): Promise<{
  floor: SurfaceRefinement;
  ms: number;
  proposalsAttempted: number;
  proposalsAccepted: number;
}> {
  const start = performance.now();
  const { width: w, height: h } = stage1;
  const size = w * h;
  const prot = protectedMask ?? stage1.unifiedProtectionMask;

  const floorRaw = new Uint8Array(size);
  const wallRaw = new Uint8Array(size);
  let floorArea = 0;
  for (let i = 0; i < size; i++) {
    if (!prot[i] && stage1.floorMask[i]) {
      floorRaw[i] = 255;
      floorArea++;
    }
    if (!prot[i] && (stage1.wallMask[i] || stage1.labels[i] === 121)) {
      wallRaw[i] = 255;
    }
  }

  let proposalsAttempted = 0;
  let proposalsAccepted = 0;

  if (floorArea < size * 0.008) {
    return {
      floor: {
        surface: 'floor',
        mask: new Uint8Array(size),
        iou: 0,
        accepted: false,
        rejectionReason: 'No floor detected in room image.',
        componentScores: [],
      },
      ms: performance.now() - start,
      proposalsAttempted,
      proposalsAccepted,
    };
  }

  const floorCombined = new Uint8Array(size);
  const scores: number[] = [];
  const wallNegPts = sampleDistancePeaks(wallRaw, w, h, 4, 0);
  const protNegPts = sampleDistancePeaks(prot, w, h, 3, 0);
  const comps = extractComponentsWithStats(floorRaw, w, h, Math.round(size * 0.003));
  const mgn = Math.max(4, Math.round(Math.min(w, h) * 0.012));

  for (const fc of comps.slice(0, 3)) {
    const fbox: [number, number, number, number] = [fc.bx0 / w, fc.by0 / h, fc.bx1 / w, fc.by1 / h];
    const fpos = sampleDistancePeaks(fc.mask, w, h, 4, 1);
    proposalsAttempted++;
    const { mask: sm, iou } = await decodeBoxAndPoints(
      decoder,
      embedding,
      w,
      h,
      fbox,
      [...fpos, ...wallNegPts, ...protNegPts],
      ortModule,
      decoderMaxDim,
    );
    scores.push(iou);
    if (iou >= MANDATORY_IOU_THRESHOLD) {
      proposalsAccepted++;
      let smOverlap = 0;
      for (let i = 0; i < size; i++) if (sm[i] && fc.mask[i]) smOverlap++;
      const usePureSam = smOverlap >= fc.area * 0.55;
      const coreFloor = usePureSam ? null : erodeBinary(fc.mask, w, h, 2);
      const y0 = Math.max(0, fc.by0 - mgn);
      const y1 = Math.min(h, fc.by1 + mgn);
      const x0 = Math.max(0, fc.bx0 - mgn);
      const x1 = Math.min(w, fc.bx1 + mgn);
      for (let y = y0; y < y1; y++) {
        const row = y * w;
        for (let x = x0; x < x1; x++) {
          const idx = row + x;
          if ((sm[idx] || (coreFloor && coreFloor[idx])) && !prot[idx]) floorCombined[idx] = 255;
        }
      }
    }

    // Recover any large clean floor sub-lobe missed by single-mask SAM (e.g. walk-in shower floor)
    const missed = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
      if (fc.mask[i] && !floorCombined[i] && !prot[i]) missed[i] = 255;
    }
    // Reclaim small concave floor corner wedges (e.g. tucked under curved bathtub base next to floor faucet)
    const maxWedgeArea = Math.round(size * 0.0028);
    for (const wc2 of extractComponentsWithStats(missed, w, h, 8)) {
      if (wc2.area > maxWedgeArea) continue;
      let touchesFloor = false, touchesProt = false;
      for (let y = Math.max(1, wc2.by0); y < Math.min(h - 1, wc2.by1); y++) {
        const row = y * w;
        for (let x = Math.max(1, wc2.bx0); x < Math.min(w - 1, wc2.bx1); x++) {
          const idx = row + x;
          if (!wc2.mask[idx]) continue;
          if (floorCombined[idx - 1] || floorCombined[idx + 1] || floorCombined[idx - w] || floorCombined[idx + w]) touchesFloor = true;
          if (prot[idx - 1] || prot[idx + 1] || prot[idx - w] || prot[idx + w]) touchesProt = true;
        }
      }
      if (touchesFloor && touchesProt) {
        for (let i = 0; i < size; i++) {
          if (wc2.mask[i]) {
            floorCombined[i] = 255;
            missed[i] = 0;
          }
        }
      }
    }
    const missedOpened = erodeBinary(missed, w, h, 1);
    const subLobes = extractComponentsWithStats(missedOpened, w, h, Math.round(size * 0.0025));
    for (const sub of subLobes.slice(0, 2)) {
      const sbox: [number, number, number, number] = [
        Math.max(0, sub.bx0 - 4) / w,
        Math.max(0, sub.by0 - 4) / h,
        Math.min(w, sub.bx1 + 4) / w,
        Math.min(h, sub.by1 + 4) / h,
      ];
      const spos = sampleDistancePeaks(sub.mask, w, h, 2, 1);
      proposalsAttempted++;
      const { mask: msm, iou: miou } = await decodeBoxAndPoints(
        decoder,
        embedding,
        w,
        h,
        sbox,
        [...spos, ...wallNegPts.slice(0, 2)],
        ortModule,
        decoderMaxDim,
      );
      scores.push(miou);
      if (miou >= MANDATORY_IOU_THRESHOLD) {
        proposalsAccepted++;
        const y0 = Math.max(0, sub.by0 - mgn);
        const y1 = Math.min(h, sub.by1 + mgn);
        const x0 = Math.max(0, sub.bx0 - mgn);
        const x1 = Math.min(w, sub.bx1 + mgn);
        for (let y = y0; y < y1; y++) {
          const row = y * w;
          for (let x = x0; x < x1; x++) {
            const idx = row + x;
            if (msm[idx] && !prot[idx]) floorCombined[idx] = 255;
          }
        }
      }
    }
  }

  const bestIou = scores.length ? Math.max(...scores) : 0;
  const accepted = proposalsAccepted > 0 && bestIou >= MANDATORY_IOU_THRESHOLD;

  return {
    floor: {
      surface: 'floor',
      mask: accepted ? floorCombined : new Uint8Array(size),
      iou: bestIou,
      accepted,
      rejectionReason: accepted
        ? undefined
        : `Image quality is insufficient for floor segmentation (IoU ${bestIou.toFixed(2)} < ${MANDATORY_IOU_THRESHOLD.toFixed(2)}). Texture not applied.`,
      componentScores: scores,
    },
    ms: performance.now() - start,
    proposalsAttempted,
    proposalsAccepted,
  };
}

/**
 * Step 2C: Refine WALL per component strictly after subtracting Ceiling, Window, Protected Fixtures, and Floor.
 * Passes each wall component's tight bounding box + negative prompts on Ceiling, Floor, and enclosed Fixtures.
 */
export async function refineWallStage2(
  decoder: ort.InferenceSession,
  embedding: ort.Tensor,
  stage1: Stage1Result,
  ortModule: typeof ort,
  decoderMaxDim: 512 | 1024 = 1024,
  protectedMask?: Uint8Array,
  refinedFloorMask?: Uint8Array,
  ceilingMaskOverride?: Uint8Array,
): Promise<{
  wall: SurfaceRefinement;
  wallComponents: { mask: Uint8Array; iou: number }[];
  ms: number;
  proposalsAttempted: number;
  proposalsAccepted: number;
}> {
  const start = performance.now();
  const { width: w, height: h } = stage1;
  const size = w * h;
  const prot = protectedMask ?? stage1.unifiedProtectionMask;
  const floorMask = refinedFloorMask ?? stage1.floorMask;
  const ceilMask = ceilingMaskOverride ?? stage1.ceilingMask;

  const forbid = new Uint8Array(size);
  const wallCleanSeed = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    if (prot[i] || floorMask[i] || ceilMask[i]) {
      forbid[i] = 255;
    } else if (stage1.wallMask[i] || stage1.labels[i] === 121) {
      wallCleanSeed[i] = 255;
    }
  }

  const minWallComp = Math.max(64, Math.round(size * 0.003));
  const wallComps = extractComponentsWithStats(wallCleanSeed, w, h, minWallComp);
  const wallCombined = new Uint8Array(size);
  const acceptedWallComps: { mask: Uint8Array; iou: number }[] = [];
  const wallScores: number[] = [];
  let weightedIouSum = 0;
  let weightedAreaSum = 0;
  let proposalsAttempted = 0;
  let proposalsAccepted = 0;

  const flNegPts = sampleDistancePeaks(floorMask, w, h, 3, 0);
  const clNegPts = sampleDistancePeaks(ceilMask, w, h, 3, 0);
  const mgn = Math.max(4, Math.round(Math.min(w, h) * 0.008));

  for (const wc of wallComps.slice(0, 5)) {
    const touchesSideBorder = wc.bx0 <= 2 || wc.bx1 >= w - 2;
    const by1Ext = touchesSideBorder ? Math.min(h, wc.by1 + Math.round(0.10 * h)) : wc.by1;
    const wbox: [number, number, number, number] = [wc.bx0 / w, wc.by0 / h, wc.bx1 / w, by1Ext / h];
    const wpos = sampleDistancePeaks(wc.mask, w, h, 5, 1);

    // Negative prompts on any protected fixture enclosed inside this wall's tight box (e.g. mirror, niche, tub)
    const localProt = new Uint8Array(size);
    for (let y = wc.by0; y < by1Ext; y++) {
      const row = y * w;
      for (let x = wc.bx0; x < wc.bx1; x++) {
        if (prot[row + x]) localProt[row + x] = 255;
      }
    }
    const localNeg = sampleDistancePeaks(localProt, w, h, 4, 0);

    proposalsAttempted++;
    const { mask: sm, iou } = await decodeBoxAndPoints(
      decoder,
      embedding,
      w,
      h,
      wbox,
      [...wpos, ...clNegPts, ...flNegPts, ...localNeg],
      ortModule,
      decoderMaxDim,
    );
    wallScores.push(iou);
    if (iou < MANDATORY_IOU_THRESHOLD) continue;

    let smOverlap = 0;
    for (let i = 0; i < size; i++) if (sm[i] && wc.mask[i]) smOverlap++;
    const isFullRoomSpan = wc.bx1 - wc.bx0 > Math.round(w * 0.8);
    const minPureRatio = isFullRoomSpan ? 0.9 : 0.62;
    const trustPureSam = iou >= 0.78 && smOverlap >= wc.area * minPureRatio;

    const isolated = new Uint8Array(size);
    let isoArea = 0;
    const y0 = Math.max(0, wc.by0 - mgn);
    const y1 = Math.min(h, by1Ext + mgn);
    const x0 = Math.max(0, wc.bx0 - mgn);
    const x1 = Math.min(w, wc.bx1 + mgn);
    for (let y = y0; y < y1; y++) {
      const row = y * w;
      for (let x = x0; x < x1; x++) {
        const idx = row + x;
        const inWall = trustPureSam ? sm[idx] > 0 : sm[idx] > 0 || wc.mask[idx] > 0;
        if (!inWall) continue;
        // Allow side-wall SAM to extend vertical side-border piers straight downward where coarse SegFormer
        // prematurely switched to floor, without ever bulging sideways onto adjacent shower/room floor.
        const canReclaimPier =
          touchesSideBorder &&
          sm[idx] > 0 &&
          !prot[idx] &&
          !ceilMask[idx] &&
          y > 0 &&
          isolated[(y - 1) * w + x] > 0 &&
          (x <= Math.round(0.06 * w) || x >= Math.round(0.955 * w));
        if (!forbid[idx] || canReclaimPier) {
          if (canReclaimPier && floorMask[idx]) floorMask[idx] = 0;
          isolated[idx] = 255;
          wallCombined[idx] = 255;
          isoArea++;
        }
      }
    }

    // Recover any disconnected corner wall sub-lobe (e.g. under-vanity wall corner) or narrow concave wedge (around curved bathtub/faucet)
    if (trustPureSam) {
      const missedWall = new Uint8Array(size);
      for (let i = 0; i < size; i++) {
        if (wc.mask[i] && !isolated[i] && !forbid[i]) missedWall[i] = 255;
      }
      const maxWallWedge = Math.round(size * 0.0022);
      for (const ww of extractComponentsWithStats(missedWall, w, h, 8)) {
        if (ww.area > maxWallWedge) continue;
        let touchesIso = false, touchesForbid = false;
        for (let y = Math.max(1, ww.by0); y < Math.min(h - 1, ww.by1); y++) {
          const row = y * w;
          for (let x = Math.max(1, ww.bx0); x < Math.min(w - 1, ww.bx1); x++) {
            const idx = row + x;
            if (!ww.mask[idx]) continue;
            if (isolated[idx - 1] || isolated[idx + 1] || isolated[idx - w] || isolated[idx + w]) touchesIso = true;
            if (forbid[idx - 1] || forbid[idx + 1] || forbid[idx - w] || forbid[idx + w]) touchesForbid = true;
          }
        }
        if (touchesIso && touchesForbid) {
          for (let i = 0; i < size; i++) {
            if (ww.mask[i]) {
              isolated[i] = 255;
              wallCombined[i] = 255;
              missedWall[i] = 0;
              isoArea++;
            }
          }
        }
      }
      const subWalls = extractComponentsWithStats(missedWall, w, h, Math.round(size * 0.0018));
      for (const sw of subWalls.slice(0, 1)) {
        const swBox: [number, number, number, number] = [
          Math.max(0, sw.bx0 - 4) / w,
          Math.max(0, sw.by0 - 4) / h,
          Math.min(w, sw.bx1 + 4) / w,
          Math.min(h, sw.by1 + 4) / h,
        ];
        const swPos = sampleDistancePeaks(sw.mask, w, h, 2, 1);
        proposalsAttempted++;
        const { mask: wsm, iou: wiou } = await decodeBoxAndPoints(
          decoder,
          embedding,
          w,
          h,
          swBox,
          [...swPos, ...flNegPts.slice(0, 2)],
          ortModule,
          decoderMaxDim,
        );
        const sy0 = Math.max(0, sw.by0 - mgn);
        const sy1 = Math.min(h, sw.by1 + mgn);
        const sx0 = Math.max(0, sw.bx0 - mgn);
        const sx1 = Math.min(w, sw.bx1 + mgn);
        for (let y = sy0; y < sy1; y++) {
          const row = y * w;
          for (let x = sx0; x < sx1; x++) {
            const idx = row + x;
            const take = wiou >= MANDATORY_IOU_THRESHOLD ? wsm[idx] > 0 : sw.mask[idx] > 0;
            if (take && !forbid[idx] && !isolated[idx]) {
              isolated[idx] = 255;
              wallCombined[idx] = 255;
              isoArea++;
            }
          }
        }
      }
    }

    if (isoArea >= minWallComp * 0.35) {
      proposalsAccepted++;
      acceptedWallComps.push({ mask: isolated, iou });
      weightedIouSum += iou * isoArea;
      weightedAreaSum += isoArea;
    }
  }

  const bestRawWallIou = wallScores.length ? Math.max(...wallScores) : 0;
  const wallAvgIou = weightedAreaSum > 0 ? weightedIouSum / weightedAreaSum : bestRawWallIou;
  const wallAccepted = acceptedWallComps.length > 0 && wallAvgIou >= MANDATORY_IOU_THRESHOLD;

  return {
    wall: {
      surface: 'wall',
      mask: wallAccepted ? wallCombined : new Uint8Array(size),
      iou: wallAvgIou,
      accepted: wallAccepted,
      rejectionReason: wallAccepted
        ? undefined
        : wallComps.length === 0
          ? 'No wall surface detected in room image.'
          : `Image quality is insufficient for wall segmentation (IoU ${wallAvgIou.toFixed(2)} < ${MANDATORY_IOU_THRESHOLD.toFixed(2)}). Texture not applied.`,
      componentScores: wallScores,
    },
    wallComponents: acceptedWallComps,
    ms: performance.now() - start,
    proposalsAttempted,
    proposalsAccepted,
  };
}

/**
 * Convenience wrapper executing Furniture/Ceiling Isolation -> Floor -> Wall sequentially.
 */
export async function runStage2SamRefinement(
  bitmap: TransferableRaster,
  stage1: Stage1Result,
  encoder: ort.InferenceSession,
  decoder: ort.InferenceSession,
  ortModule: typeof ort,
  workingRgb: Uint8ClampedArray,
  onProgress?: (fraction: number) => void,
  decoderMaxDim: 512 | 1024 = 1024,
): Promise<Stage2Result> {
  const { embedding, ms: encoderMs } = await encodeImageSam(bitmap, encoder, ortModule);
  try {
    onProgress?.(0.25);
    const fgStep = await refineFurnitureProtectionStage2(
      decoder,
      embedding,
      stage1,
      workingRgb,
      ortModule,
      decoderMaxDim,
    );
    onProgress?.(0.55);
    const floorStep = await refineFloorStage2(
      decoder,
      embedding,
      stage1,
      ortModule,
      decoderMaxDim,
      fgStep.protectedForeground,
    );
    onProgress?.(0.8);
    const wallStep = await refineWallStage2(
      decoder,
      embedding,
      stage1,
      ortModule,
      decoderMaxDim,
      fgStep.protectedForeground,
      floorStep.floor.mask,
      fgStep.ceilingRefined,
    );
    resolveExclusiveSurfaceMasks(
      floorStep.floor.mask,
      wallStep.wall.mask,
      wallStep.wallComponents,
      fgStep.protectedForeground,
      stage1.labels,
      stage1.width,
      stage1.height,
    );
    onProgress?.(1.0);
    return {
      width: stage1.width,
      height: stage1.height,
      floor: floorStep.floor,
      wall: wallStep.wall,
      protectedForeground: fgStep.protectedForeground,
      wallComponents: wallStep.wallComponents,
      encoderMs,
      decoderMs: wallStep.ms + floorStep.ms + fgStep.ms,
      proposalsAttempted: wallStep.proposalsAttempted + floorStep.proposalsAttempted + fgStep.proposalsAttempted,
      proposalsAccepted: wallStep.proposalsAccepted + floorStep.proposalsAccepted + fgStep.proposalsAccepted,
    };
  } finally {
    safeDisposeTensor(embedding);
  }
}

export function evaluateIouGate(iou: number, threshold = MANDATORY_IOU_THRESHOLD): { accepted: boolean; message?: string } {
  if (!Number.isFinite(iou) || iou < threshold) {
    return {
      accepted: false,
      message: `Image quality is insufficient (IoU ${Number.isFinite(iou) ? iou.toFixed(2) : '0.00'} < ${threshold.toFixed(2)}). No texture applied.`,
    };
  }
  return { accepted: true };
}
