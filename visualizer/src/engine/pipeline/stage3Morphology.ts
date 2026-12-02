import type { Stage3Result } from './types';
import type { OpenCVApi } from './stage4Perspective';

/**
 * Smoothly upscale a mask to target resolution using OpenCV cv.resize(INTER_CUBIC)
 * (falls back to bilinear interpolation when cv is not provided, e.g. in Node unit tests).
 */
export function resizeBinaryMask(
  src: Uint8Array,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
  cv?: OpenCVApi,
  thresholdVal = 127,
): Uint8Array {
  if (sw === dw && sh === dh) return src.slice();

  if (cv && typeof cv.resize === 'function' && typeof cv.matFromArray === 'function') {
    const srcMat = cv.matFromArray(sh, sw, cv.CV_8UC1, src);
    const dstMat = new cv.Mat();
    const binMat = new cv.Mat();
    try {
      cv.resize(srcMat, dstMat, new cv.Size(dw, dh), 0, 0, cv.INTER_LINEAR);
      cv.threshold(dstMat, binMat, thresholdVal, 255, cv.THRESH_BINARY);
      return new Uint8Array(binMat.data);
    } finally {
      srcMat.delete();
      dstMat.delete();
      binMat.delete();
    }
  }

  // Bilinear fallback (never nearest-neighbor)
  const out = new Uint8Array(dw * dh);
  for (let y = 0; y < dh; y++) {
    const sy = Math.max(0, Math.min(sh - 1, ((y + 0.5) * sh) / dh - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(sh - 1, y0 + 1);
    const fy = sy - y0;
    const row0 = y0 * sw;
    const row1 = y1 * sw;
    const dstOff = y * dw;
    for (let x = 0; x < dw; x++) {
      const sx = Math.max(0, Math.min(sw - 1, ((x + 0.5) * sw) / dw - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(sw - 1, x0 + 1);
      const fx = sx - x0;
      const a = src[row0 + x0] * (1 - fx) + src[row0 + x1] * fx;
      const b = src[row1 + x0] * (1 - fx) + src[row1 + x1] * fx;
      out[dstOff + x] = a * (1 - fy) + b * fy > thresholdVal ? 255 : 0;
    }
  }
  return out;
}

/**
 * Morphological Erosion with square kernel (3x3 or 5x5).
 */
export function erodeMask(mask: Uint8Array, w: number, h: number, kernelSize: 3 | 5 = 3): Uint8Array {
  const r = kernelSize === 5 ? 2 : 1;
  const out = new Uint8Array(mask.length);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r);
    const y1 = Math.min(h - 1, y + r);
    for (let x = 0; x < w; x++) {
      if (!mask[y * w + x]) continue;
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(w - 1, x + r);
      let all = true;
      for (let yy = y0; yy <= y1 && all; yy++) {
        const row = yy * w;
        for (let xx = x0; xx <= x1; xx++) {
          if (!mask[row + xx]) {
            all = false;
            break;
          }
        }
      }
      if (all) out[y * w + x] = 255;
    }
  }
  return out;
}

/**
 * Morphological Dilation with square kernel (3x3 or 5x5).
 */
export function dilateMask(mask: Uint8Array, w: number, h: number, kernelSize: 3 | 5 = 3): Uint8Array {
  const r = kernelSize === 5 ? 2 : 1;
  const out = new Uint8Array(mask.length);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r);
    const y1 = Math.min(h - 1, y + r);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(w - 1, x + r);
      let any = false;
      for (let yy = y0; yy <= y1 && !any; yy++) {
        const row = yy * w;
        for (let xx = x0; xx <= x1; xx++) {
          if (mask[row + xx]) {
            any = true;
            break;
          }
        }
      }
      if (any) out[y * w + x] = 255;
    }
  }
  return out;
}

/**
 * Stage 3.1: Morphological Opening (Erosion followed by Dilation) using 3x3 or 5x5 kernel
 * to remove edge noise and narrow protrusions.
 */
export function morphologicalOpening(mask: Uint8Array, w: number, h: number, kernelSize: 3 | 5 = 3): Uint8Array {
  const eroded = erodeMask(mask, w, h, kernelSize);
  return dilateMask(eroded, w, h, kernelSize);
}

/**
 * Stage 3.2: Reflection-Safe Hole-Filling.
 * Closes small interior gaps caused by glossy floor/wall reflections, while NEVER filling
 * over any pixel belonging to protectedMask (furniture, rugs, chairs, fixtures).
 */
export function reflectionSafeHoleFill(
  mask: Uint8Array,
  protectedMask: Uint8Array,
  w: number,
  h: number,
): Uint8Array {
  const out = mask.slice();
  const total = w * h;
  const exterior = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  const tryPush = (idx: number) => {
    if (!out[idx] && !exterior[idx]) {
      exterior[idx] = 1;
      queue[tail++] = idx;
    }
  };

  for (let x = 0; x < w; x++) {
    tryPush(x);
    tryPush((h - 1) * w + x);
  }
  for (let y = 1; y < h - 1; y++) {
    tryPush(y * w);
    tryPush(y * w + w - 1);
  }

  while (head < tail) {
    const p = queue[head++];
    const x = p % w;
    if (x > 0) tryPush(p - 1);
    if (x + 1 < w) tryPush(p + 1);
    if (p >= w) tryPush(p - w);
    if (p + w < total) tryPush(p + w);
  }

  // Group remaining interior zero-holes by connected component; fill only holes
  // that do NOT touch protected foreground objects (e.g. light reflections).
  const holeSeen = new Uint8Array(total);
  const compQueue = new Int32Array(total);
  const maxHoleArea = Math.round(total * 0.08);

  for (let i = 0; i < total; i++) {
    if (out[i] || exterior[i] || holeSeen[i]) continue;
    let cHead = 0;
    let cTail = 1;
    let touchesProtected = false;
    compQueue[0] = i;
    holeSeen[i] = 1;

    while (cHead < cTail) {
      const p = compQueue[cHead++];
      if (protectedMask[p]) touchesProtected = true;
      const x = p % w;
      const neighbors = [
        x > 0 ? p - 1 : -1,
        x + 1 < w ? p + 1 : -1,
        p >= w ? p - w : -1,
        p + w < total ? p + w : -1,
      ];
      for (const n of neighbors) {
        if (n < 0 || out[n] || exterior[n] || holeSeen[n]) continue;
        holeSeen[n] = 1;
        compQueue[cTail++] = n;
      }
    }

    if (!touchesProtected && cTail <= maxHoleArea) {
      for (let k = 0; k < cTail; k++) {
        out[compQueue[k]] = 255;
      }
    }
  }

  return out;
}

/**
 * Stage 3.3: Island Removal.
 * Deletes isolated, incorrectly classified regions smaller than minArea.
 */
export function removeIslands(mask: Uint8Array, w: number, h: number, minAreaRatio = 0.005): Uint8Array {
  const total = w * h;
  const out = new Uint8Array(total);
  const seen = new Uint8Array(total);
  const queue = new Int32Array(total);

  let foregroundPixels = 0;
  for (let i = 0; i < total; i++) if (mask[i]) foregroundPixels++;
  if (!foregroundPixels) return out;

  const minArea = Math.max(80, Math.round(foregroundPixels * minAreaRatio));

  for (let i = 0; i < total; i++) {
    if (!mask[i] || seen[i]) continue;
    let head = 0;
    let tail = 1;
    queue[0] = i;
    seen[i] = 1;
    while (head < tail) {
      const p = queue[head++];
      const x = p % w;
      if (x > 0 && mask[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; queue[tail++] = p - 1; }
      if (x + 1 < w && mask[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; queue[tail++] = p + 1; }
      if (p >= w && mask[p - w] && !seen[p - w]) { seen[p - w] = 1; queue[tail++] = p - w; }
      if (p + w < total && mask[p + w] && !seen[p + w]) { seen[p + w] = 1; queue[tail++] = p + w; }
    }
    if (tail >= minArea) {
      for (let k = 0; k < tail; k++) out[queue[k]] = 255;
    }
  }
  return out;
}

/**
 * Stage 3.4: Alpha Feathering (Gaussian Blur with sigma = 1..2).
 * Smooths transitions along surface edges while strictly clamping alpha to 0 on all
 * protected furniture/object pixels to prevent any edge bleeding.
 */
export function gaussianAlphaFeather(
  binaryMask: Uint8Array,
  protectedMask: Uint8Array,
  w: number,
  h: number,
  sigma = 1.5,
): Uint8Array {
  const radius = Math.max(1, Math.ceil(sigma * 2.5));
  const kernel = new Float32Array(radius * 2 + 1);
  let kSum = 0;
  for (let i = -radius; i <= radius; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    kernel[i + radius] = v;
    kSum += v;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= kSum;

  const temp = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let k = -radius; k <= radius; k++) {
        const sx = Math.max(0, Math.min(w - 1, x + k));
        const val = protectedMask[row + sx] ? 0 : binaryMask[row + sx];
        acc += val * kernel[k + radius];
      }
      temp[row + x] = acc;
    }
  }

  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const idx = row + x;
      if (protectedMask[idx] || !binaryMask[idx]) {
        // Clamp strictly to 0 outside the surface and on protected furniture/objects
        out[idx] = 0;
        continue;
      }
      let acc = 0;
      for (let k = -radius; k <= radius; k++) {
        const sy = Math.max(0, Math.min(h - 1, y + k));
        acc += temp[sy * w + x] * kernel[k + radius];
      }
      out[idx] = Math.max(0, Math.min(255, Math.round(acc)));
    }
  }
  return out;
}

interface IntPt {
  x: number;
  y: number;
}

/**
 * Detect wall-mounted objects that the lightweight semantic model misses (sconces, clocks, fans,
 * picture frames, heaters, sockets, AC units). A wall is a locally uniform surface, so any compact
 * blob on it whose colour departs strongly from the robust local wall colour is an object, not wall.
 * Returns a full-resolution protection mask (255 = protect).
 */
export function detectWallMountedObjects(
  rgba: Uint8ClampedArray,
  wallMask: Uint8Array,
  w: number,
  h: number,
): Uint8Array {
  const out = new Uint8Array(w * h);
  const s = Math.min(1, 800 / Math.max(w, h));
  const sw = Math.max(16, Math.round(w * s));
  const sh = Math.max(16, Math.round(h * s));
  const n = sw * sh;

  // Box-downsample colour (luminance + two opponent chroma channels) and wall coverage
  const L = new Float32Array(n);
  const C1 = new Float32Array(n);
  const C2 = new Float32Array(n);
  const wall = new Uint8Array(n);
  for (let y = 0; y < sh; y++) {
    const fy0 = Math.floor((y * h) / sh);
    const fy1 = Math.max(fy0 + 1, Math.floor(((y + 1) * h) / sh));
    for (let x = 0; x < sw; x++) {
      const fx0 = Math.floor((x * w) / sw);
      const fx1 = Math.max(fx0 + 1, Math.floor(((x + 1) * w) / sw));
      let sl = 0, s1 = 0, s2 = 0, cnt = 0, wc = 0;
      for (let yy = fy0; yy < fy1; yy++) {
        for (let xx = fx0; xx < fx1; xx++) {
          const i = yy * w + xx;
          const p = i * 4;
          const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
          sl += 0.299 * r + 0.587 * g + 0.114 * b;
          s1 += r - g;
          s2 += (r + g) * 0.5 - b;
          if (wallMask[i]) wc++;
          cnt++;
        }
      }
      const j = y * sw + x;
      L[j] = sl / cnt;
      C1[j] = s1 / cnt;
      C2[j] = s2 / cnt;
      wall[j] = wc * 2 >= cnt ? 1 : 0;
    }
  }

  let wallCount = 0;
  for (let j = 0; j < n; j++) wallCount += wall[j];
  if (wallCount < n * 0.05) return out;

  const R = Math.max(8, Math.round(Math.max(sw, sh) * 0.04));
  const W1 = sw + 1;
  const iW = new Float64Array(W1 * (sh + 1));
  const iL = new Float64Array(W1 * (sh + 1));
  const i1 = new Float64Array(W1 * (sh + 1));
  const i2 = new Float64Array(W1 * (sh + 1));
  const bgL = new Float32Array(n);
  const bg1 = new Float32Array(n);
  const bg2 = new Float32Array(n);
  const support = new Float32Array(n);
  const diff = new Float32Array(n);
  const weight = new Uint8Array(n);
  for (let j = 0; j < n; j++) weight[j] = wall[j];

  const T = 28;
  for (let pass = 0; pass < 2; pass++) {
    iW.fill(0); iL.fill(0); i1.fill(0); i2.fill(0);
    for (let y = 0; y < sh; y++) {
      let rw = 0, rl = 0, r1 = 0, r2 = 0;
      for (let x = 0; x < sw; x++) {
        const j = y * sw + x;
        const wt = weight[j];
        rw += wt; rl += wt * L[j]; r1 += wt * C1[j]; r2 += wt * C2[j];
        const k = (y + 1) * W1 + (x + 1);
        iW[k] = iW[k - W1] + rw;
        iL[k] = iL[k - W1] + rl;
        i1[k] = i1[k - W1] + r1;
        i2[k] = i2[k - W1] + r2;
      }
    }
    for (let y = 0; y < sh; y++) {
      const ya = Math.max(0, y - R), yb = Math.min(sh, y + R + 1);
      for (let x = 0; x < sw; x++) {
        const xa = Math.max(0, x - R), xb = Math.min(sw, x + R + 1);
        const a = ya * W1 + xa, b = ya * W1 + xb, c = yb * W1 + xa, d = yb * W1 + xb;
        const sumW = iW[d] - iW[b] - iW[c] + iW[a];
        const j = y * sw + x;
        support[j] = sumW / ((yb - ya) * (xb - xa));
        if (sumW < 1) { diff[j] = 0; continue; }
        bgL[j] = (iL[d] - iL[b] - iL[c] + iL[a]) / sumW;
        bg1[j] = (i1[d] - i1[b] - i1[c] + i1[a]) / sumW;
        bg2[j] = (i2[d] - i2[b] - i2[c] + i2[a]) / sumW;
        const dl = Math.abs(L[j] - bgL[j]);
        const dc = Math.hypot(C1[j] - bg1[j], C2[j] - bg2[j]);
        diff[j] = Math.max(dl, dc * 1.25);
      }
    }
    // Second pass: re-estimate wall colour excluding outlier (object) pixels
    for (let j = 0; j < n; j++) weight[j] = wall[j] && diff[j] < T ? 1 : 0;
  }

  let cand: Uint8Array = new Uint8Array(n);
  for (let j = 0; j < n; j++) cand[j] = wall[j] && support[j] > 0.2 && diff[j] > T ? 1 : 0;

  const morph = (src: Uint8Array, r: number, dilate: boolean): Uint8Array => {
    // separable square erosion/dilation
    const tmp = new Uint8Array(n);
    const dst = new Uint8Array(n);
    for (let y = 0; y < sh; y++) {
      for (let x = 0; x < sw; x++) {
        let v = dilate ? 0 : 1;
        for (let k = -r; k <= r; k++) {
          const xx = Math.min(sw - 1, Math.max(0, x + k));
          const sv = src[y * sw + xx];
          if (dilate ? sv : !sv) { v = dilate ? 1 : 0; break; }
        }
        tmp[y * sw + x] = v;
      }
    }
    for (let y = 0; y < sh; y++) {
      for (let x = 0; x < sw; x++) {
        let v = dilate ? 0 : 1;
        for (let k = -r; k <= r; k++) {
          const yy = Math.min(sh - 1, Math.max(0, y + k));
          const sv = tmp[yy * sw + x];
          if (dilate ? sv : !sv) { v = dilate ? 1 : 0; break; }
        }
        dst[y * sw + x] = v;
      }
    }
    return dst;
  };
  cand = morph(morph(cand, 1, false), 1, true); // open: drop speckle / grout lines
  cand = morph(morph(cand, 3, true), 3, false); // close: merge object parts (lamp arm + shade)

  const keep = new Uint8Array(n);
  const seen = new Uint8Array(n);
  const queue = new Int32Array(n);
  const minArea = Math.max(12, Math.round(n * 0.00006));
  const maxArea = Math.round(n * 0.035);
  const ringR = 4;
  for (let s0 = 0; s0 < n; s0++) {
    if (!cand[s0] || seen[s0]) continue;
    let head = 0, tail = 1;
    queue[0] = s0;
    seen[s0] = 1;
    let bx0 = sw, by0 = sh, bx1 = 0, by1 = 0;
    while (head < tail) {
      const p = queue[head++];
      const x = p % sw, y = (p - x) / sw;
      if (x < bx0) bx0 = x; if (x > bx1) bx1 = x;
      if (y < by0) by0 = y; if (y > by1) by1 = y;
      if (x > 0 && cand[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; queue[tail++] = p - 1; }
      if (x + 1 < sw && cand[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; queue[tail++] = p + 1; }
      if (y > 0 && cand[p - sw] && !seen[p - sw]) { seen[p - sw] = 1; queue[tail++] = p - sw; }
      if (y + 1 < sh && cand[p + sw] && !seen[p + sw]) { seen[p + sw] = 1; queue[tail++] = p + sw; }
    }
    if (tail < minArea || tail > maxArea) continue;
    const bw = bx1 - bx0 + 1, bh = by1 - by0 + 1;
    if (Math.max(bw, bh) / Math.max(1, Math.min(bw, bh)) > 7) continue; // corner shading / cove strips
    if (bw > sw * 0.3 || bh > sh * 0.45) continue;

    // Ring test: an object hanging ON a wall is surrounded by wall on (almost) all sides
    const rx0 = Math.max(0, bx0 - ringR), rx1 = Math.min(sw - 1, bx1 + ringR);
    const ry0 = Math.max(0, by0 - ringR), ry1 = Math.min(sh - 1, by1 + ringR);
    let ringTotal = 0, ringWall = 0;
    for (let y = ry0; y <= ry1; y++) {
      for (let x = rx0; x <= rx1; x++) {
        if (x >= bx0 && x <= bx1 && y >= by0 && y <= by1) continue;
        ringTotal++;
        if (wall[y * sw + x]) ringWall++;
      }
    }
    if (ringTotal === 0 || ringWall / ringTotal < 0.65) continue;

    // Fill interior holes (white clock face, heater glass, picture canvas) inside the bounding box
    const lw = bw + 2, lh = bh + 2;
    const local = new Uint8Array(lw * lh);
    for (let k = 0; k < tail; k++) {
      const p = queue[k];
      const x = p % sw, y = (p - x) / sw;
      local[(y - by0 + 1) * lw + (x - bx0 + 1)] = 1;
    }
    const outside = new Uint8Array(lw * lh);
    const lq = new Int32Array(lw * lh);
    let lh0 = 0, lt = 1;
    lq[0] = 0;
    outside[0] = 1;
    while (lh0 < lt) {
      const p = lq[lh0++];
      const x = p % lw, y = (p - x) / lw;
      const nb = [x > 0 ? p - 1 : -1, x + 1 < lw ? p + 1 : -1, y > 0 ? p - lw : -1, y + 1 < lh ? p + lw : -1];
      for (const q of nb) {
        if (q < 0 || outside[q] || local[q]) continue;
        outside[q] = 1;
        lq[lt++] = q;
      }
    }
    for (let y = 0; y < bh; y++) {
      for (let x = 0; x < bw; x++) {
        if (!outside[(y + 1) * lw + (x + 1)]) keep[(by0 + y) * sw + (bx0 + x)] = 1;
      }
    }
  }

  const keepDil = morph(keep, 2, true);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(sh - 1, Math.floor(((y + 0.5) * sh) / h));
    for (let x = 0; x < w; x++) {
      const sx = Math.min(sw - 1, Math.floor(((x + 0.5) * sw) / w));
      if (keepDil[sy * sw + sx]) out[y * w + x] = 255;
    }
  }
  return out;
}

function medianSorted(vals: number[]): number {
  if (!vals.length) return 0;
  const s = vals.slice().sort((a, b) => a - b);
  return s[s.length >> 1];
}

/**
 * Regularize outer surface contours so architectural walls/floors have ruler-straight
 * ceiling coves, vertical window/curtain frames, and straight baseboards while preserving
 * genuine curves (arches, rounded mirrors, oval bathtubs).
 */
function regularizeArchitecturalPolygon(
  pts: IntPt[],
  w: number,
  h: number,
  lum?: Float32Array,
  snapReleaseMask?: Uint8Array,
  forbidReleaseMask?: Uint8Array,
): IntPt[] {
  const m = pts.length;
  if (m < 4) return pts;

  // 1. Rotate start vertex to the sharpest corner so straight spans never straddle index 0
  let bestCornerIdx = 0;
  let minDot = 2;
  for (let i = 0; i < m; i++) {
    const prev = pts[(i - 1 + m) % m];
    const curr = pts[i];
    const next = pts[(i + 1) % m];
    const ux = curr.x - prev.x;
    const uy = curr.y - prev.y;
    const vx = next.x - curr.x;
    const vy = next.y - curr.y;
    const ul = Math.hypot(ux, uy);
    const vl = Math.hypot(vx, vy);
    if (ul < 4 || vl < 4) continue;
    const dot = (ux * vx + uy * vy) / (ul * vl);
    if (dot < minDot) {
      minDot = dot;
      bestCornerIdx = i;
    }
  }

  const ordered: IntPt[] = [];
  for (let i = 0; i < m; i++) {
    ordered.push({ ...pts[(bestCornerIdx + i) % m] });
  }

  // 2. Collapse wavy near-collinear vertex chains along straight architectural seams
  const maxDev = Math.max(4.5, Math.min(w, h) * 0.009);
  const minStraightLen = Math.max(36, Math.min(w, h) * 0.085);
  const simplified: IntPt[] = [];
  let idx = 0;
  while (idx < m) {
    simplified.push({ ...ordered[idx] });
    const maxEnd = idx === 0 ? m - 1 : m;
    let jumped = false;
    for (let end = maxEnd; end >= idx + 2; end--) {
      const pA = ordered[idx];
      const pB = ordered[end % m];
      const dx = pB.x - pA.x;
      const dy = pB.y - pA.y;
      const chordLen = Math.hypot(dx, dy);
      if (chordLen < minStraightLen) continue;
      const nx = -dy / chordLen;
      const ny = dx / chordLen;
      const tx = dx / chordLen;
      const ty = dy / chordLen;
      let valid = true;
      let prevProj = -4;
      for (let k = idx + 1; k < end; k++) {
        const pk = ordered[k];
        const rx = pk.x - pA.x;
        const ry = pk.y - pA.y;
        const perp = Math.abs(rx * nx + ry * ny);
        const proj = rx * tx + ry * ty;
        if (perp > maxDev || proj < prevProj - 3 || proj > chordLen + 3) {
          valid = false;
          break;
        }
        prevProj = proj;
      }
      if (valid) {
        idx = end;
        jumped = true;
        break;
      }
    }
    if (!jumped) idx++;
  }

  if (simplified.length < 3) return ordered;

  // 3. Snap long near-horizontal / near-vertical architectural edges to full-res luminance gradients
  const kLen = simplified.length;
  for (let i = 0; i < kLen; i++) {
    const p1 = simplified[i];
    const p2 = simplified[(i + 1) % kLen];
    const dx = p2.x - p1.x;
    const dy = p2.y - p1.y;
    const adx = Math.abs(dx);
    const ady = Math.abs(dy);

    // Long near-horizontal seam (e.g. ceiling LED cove or frontal wall-floor seam)
    if (adx >= w * 0.15 && ady <= Math.max(15, adx * 0.032)) {
      const xL = Math.max(2, Math.min(p1.x, p2.x));
      const xR = Math.min(w - 3, Math.max(p1.x, p2.x));
      const yAvg = Math.round((p1.y + p2.y) * 0.5);
      // Do not snap image border edges
      if (yAvg > 4 && yAvg < h - 5 && xR - xL >= 48) {
        let snapYL = yAvg;
        let snapYR = yAvg;
        if (lum) {
          const isTopCove = yAvg < h * 0.25;
          const dMin = isTopCove ? -12 : -7;
          const dMax = isTopCove ? 6 : 7;
          let bestScore = 18;
          for (let d = dMin; d <= dMax; d++) {
            for (const tilt of [-2, -1, 0, 1, 2]) {
              const y0c = yAvg + d;
              const y1c = y0c + tilt;
              if (y0c < 2 || y0c >= h - 2 || y1c < 2 || y1c >= h - 2) continue;
              const grads: number[] = [];
              const steps = 20;
              for (let s = 1; s < steps; s++) {
                const t = s / steps;
                const sx = Math.round(xL + (xR - xL) * t);
                const sy = Math.round(y0c + (y1c - y0c) * t);
                grads.push(Math.abs(lum[(sy + 1) * w + sx] - lum[(sy - 1) * w + sx]));
              }
              const med = medianSorted(grads);
              if (med > bestScore) {
                bestScore = med;
                snapYL = y0c;
                snapYR = y1c;
              }
            }
          }
        }
        const newY1 = p1.x <= p2.x ? snapYL : snapYR;
        const newY2 = p1.x <= p2.x ? snapYR : snapYL;
        if (snapReleaseMask) {
          for (let sx = xL; sx <= xR; sx++) {
            const t = (sx - xL) / Math.max(1, xR - xL);
            const yTarget = Math.round(snapYL + (snapYR - snapYL) * t);
            const yOrig = Math.round(
              (p1.x <= p2.x ? p1.y : p2.y) + ((p1.x <= p2.x ? p2.y - p1.y : p1.y - p2.y) * t),
            );
            const ya = Math.max(0, Math.min(yTarget, yOrig) - 1);
            const yb = Math.min(h - 1, Math.max(yTarget, yOrig) + 1);
            for (let sy = ya; sy <= yb; sy++) {
              const rIdx = sy * w + sx;
              if (!forbidReleaseMask || !forbidReleaseMask[rIdx]) snapReleaseMask[rIdx] = 255;
            }
          }
        }
        p1.y = newY1;
        p2.y = newY2;
      }
    } else if (ady >= h * 0.18 && adx <= Math.max(16, ady * 0.038)) {
      // Long near-vertical architectural edge (e.g. window mullion, door frame, curtain edge)
      const yT = Math.max(2, Math.min(p1.y, p2.y));
      const yB = Math.min(h - 3, Math.max(p1.y, p2.y));
      const xAvg = Math.round((p1.x + p2.x) * 0.5);
      if (xAvg > 4 && xAvg < w - 5 && yB - yT >= 48) {
        let snapX = xAvg;
        if (lum) {
          let bestScore = 18;
          for (let d = -9; d <= 9; d++) {
            const xc = xAvg + d;
            if (xc < 2 || xc >= w - 2) continue;
            const grads: number[] = [];
            const steps = 20;
            for (let s = 1; s < steps; s++) {
              const sy = Math.round(yT + ((yB - yT) * s) / steps);
              grads.push(Math.abs(lum[sy * w + xc + 1] - lum[sy * w + xc - 1]));
            }
            const med = medianSorted(grads);
            if (med > bestScore) {
              bestScore = med;
              snapX = xc;
            }
          }
        }
        if (snapReleaseMask) {
          for (let sy = yT; sy <= yB; sy++) {
            const t = (sy - yT) / Math.max(1, yB - yT);
            const xOrig = Math.round(
              (p1.y <= p2.y ? p1.x : p2.x) + ((p1.y <= p2.y ? p2.x - p1.x : p1.x - p2.x) * t),
            );
            const xa = Math.max(0, Math.min(snapX, xOrig) - 1);
            const xb = Math.min(w - 1, Math.max(snapX, xOrig) + 1);
            const row = sy * w;
            for (let sx = xa; sx <= xb; sx++) {
              const rIdx = row + sx;
              if (!forbidReleaseMask || !forbidReleaseMask[rIdx]) snapReleaseMask[rIdx] = 255;
            }
          }
        }
        p1.x = snapX;
        p2.x = snapX;
      }
    }
  }

  return simplified;
}

/**
 * Split a connected wall component along 90-degree vertical room corners where a level frontal
 * back wall bends into an angled side wall, allowing independent 3D perspective Homographies.
 */
function splitWallComponentAtRoomCorners(
  compBin: Uint8Array,
  compAlpha: Uint8Array,
  w: number,
  h: number,
): { binary: Uint8Array; alpha: Uint8Array }[] {
  let xMin = w;
  let xMax = -1;
  const topY = new Int32Array(w).fill(-1);
  const botY = new Int32Array(w).fill(-1);

  for (let x = 0; x < w; x++) {
    let t = -1;
    let b = -1;
    for (let y = 0; y < h; y++) {
      if (compBin[y * w + x]) {
        if (t < 0) t = y;
        b = y;
      }
    }
    if (t >= 0) {
      topY[x] = t;
      botY[x] = b;
      if (x < xMin) xMin = x;
      if (x > xMax) xMax = x;
    }
  }

  const spanW = xMax - xMin + 1;
  if (spanW < Math.round(w * 0.48)) {
    return [{ binary: compBin, alpha: compAlpha }];
  }

  // Locate a central horizontal ceiling plateau below a visible ceiling (y >= 3.5% of image height)
  const midStart = Math.max(xMin, Math.round(w * 0.22));
  const midEnd = Math.min(xMax, Math.round(w * 0.84));
  const midTops: number[] = [];
  for (let x = midStart; x <= midEnd; x++) {
    if (topY[x] >= Math.round(h * 0.035) && topY[x] <= Math.round(h * 0.35)) {
      midTops.push(topY[x]);
    }
  }
  if (midTops.length < Math.round(w * 0.18)) {
    return [{ binary: compBin, alpha: compAlpha }];
  }

  const medCeilY = medianSorted(midTops);
  const flatTol = Math.max(8, Math.round(h * 0.016));
  let flatL = -1;
  let flatR = -1;
  let bestRunL = -1;
  let bestRunR = -1;
  let curL = -1;
  for (let x = xMin; x <= xMax; x++) {
    if (topY[x] >= 0 && Math.abs(topY[x] - medCeilY) <= flatTol) {
      if (curL < 0) curL = x;
      if (x - curL > bestRunR - bestRunL) {
        bestRunL = curL;
        bestRunR = x;
      }
    } else {
      curL = -1;
    }
  }
  if (bestRunR - bestRunL < Math.round(w * 0.18)) {
    return [{ binary: compBin, alpha: compAlpha }];
  }
  flatL = bestRunL;
  flatR = bestRunR;

  const splits: number[] = [];
  const minSideW = Math.round(w * 0.12);
  const minRise = Math.round(h * 0.055);

  if (flatL - xMin >= minSideW) {
    let minLeftTop = h;
    let maxLeftBot = 0;
    for (let x = xMin; x < flatL; x++) {
      if (topY[x] >= 0 && topY[x] < minLeftTop) minLeftTop = topY[x];
      if (botY[x] > maxLeftBot) maxLeftBot = botY[x];
    }
    if (medCeilY - minLeftTop >= minRise && (minLeftTop <= 4 || maxLeftBot - botY[flatL] >= minRise)) {
      splits.push(flatL);
    }
  }

  if (xMax - flatR >= minSideW) {
    let minRightTop = h;
    let maxRightBot = 0;
    for (let x = flatR + 1; x <= xMax; x++) {
      if (topY[x] >= 0 && topY[x] < minRightTop) minRightTop = topY[x];
      if (botY[x] > maxRightBot) maxRightBot = botY[x];
    }
    if (medCeilY - minRightTop >= minRise && (minRightTop <= 4 || maxRightBot - botY[flatR] >= minRise)) {
      splits.push(flatR);
    }
  }

  if (!splits.length) {
    return [{ binary: compBin, alpha: compAlpha }];
  }

  const bounds = [0, ...splits, w];
  const faces: { binary: Uint8Array; alpha: Uint8Array }[] = [];
  for (let s = 0; s < bounds.length - 1; s++) {
    const x0 = bounds[s];
    const x1 = bounds[s + 1];
    const fb = new Uint8Array(w * h);
    const fa = new Uint8Array(w * h);
    let hasPixels = false;
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = x0; x < x1; x++) {
        const idx = row + x;
        if (compBin[idx]) {
          fb[idx] = 255;
          fa[idx] = compAlpha[idx];
          hasPixels = true;
        }
      }
    }
    if (hasPixels) faces.push({ binary: fb, alpha: fa });
  }
  return faces.length ? faces : [{ binary: compBin, alpha: compAlpha }];
}

function cleanSingleSurfaceMask(
  rawMask: Uint8Array,
  protectedMask: Uint8Array,
  w: number,
  h: number,
  kernelSize: 3 | 5,
  sigma: number,
  cv?: OpenCVApi,
  lum?: Float32Array,
  forbidReleaseMask?: Uint8Array,
): { binary: Uint8Array; alpha: Uint8Array } {
  if (!rawMask.some(Boolean)) {
    return { binary: new Uint8Array(w * h), alpha: new Uint8Array(w * h) };
  }

  let cleaned: Uint8Array;
  let alpha: Uint8Array;

  if (cv && typeof cv.morphologyEx === 'function' && typeof cv.findContours === 'function') {
    const srcMat = cv.matFromArray(h, w, cv.CV_8UC1, rawMask);
    const protMat = cv.matFromArray(h, w, cv.CV_8UC1, protectedMask);
    const protDilMat = new cv.Mat();
    const protCoreMat = new cv.Mat();
    const notProtDilMat = new cv.Mat();
    const notProtCoreMat = new cv.Mat();
    const maskedMat = new cv.Mat();
    const closedMat = new cv.Mat();
    const openedMat = new cv.Mat();
    const contours = new cv.MatVector();
    const hierarchy = new cv.Mat();
    const smoothMat = cv.Mat.zeros(h, w, cv.CV_8UC1);
    const blurMat = new cv.Mat();
    const kernel = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(kernelSize, kernelSize));
    const smallK = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(3, 3));
    const snapReleaseMask = new Uint8Array(w * h);

    try {
      // 1. Strict OpenCV bitwise subtraction BEFORE polygon smoothing
      cv.erode(protMat, protCoreMat, smallK);
      cv.bitwise_not(protMat, notProtDilMat);
      cv.bitwise_and(srcMat, notProtDilMat, maskedMat);

      // 2. Morphological close + open to remove upscaling stair-steps before contour extraction
      cv.morphologyEx(maskedMat, closedMat, cv.MORPH_CLOSE, kernel);
      cv.morphologyEx(closedMat, openedMat, cv.MORPH_OPEN, kernel);
      cv.bitwise_and(openedMat, notProtDilMat, openedMat);

      // 3. approxPolyDP + architectural straight-line snapping + drawContours(LINE_AA)
      cv.findContours(openedMat, contours, hierarchy, cv.RETR_CCOMP, cv.CHAIN_APPROX_SIMPLE);
      const hData = hierarchy.data32S;
      const minOuterArea = Math.max(128, Math.round(w * h * 0.002));

      const rasterizePolygon = (idx: number, fillVal: number, minArea: number, isOuter: boolean) => {
        const cnt = contours.get(idx);
        const area = cv.contourArea(cnt);
        if (area < minArea) {
          cnt.delete();
          return;
        }
        const peri = cv.arcLength(cnt, true);
        const approx = new cv.Mat();
        cv.approxPolyDP(cnt, approx, 0.001 * peri, true);
        let polyToDraw: InstanceType<OpenCVApi['Mat']> = approx;
        let customMat: InstanceType<OpenCVApi['Mat']> | null = null;
        if (approx.rows >= 4) {
          const rawData = approx.data32S;
          const pts: IntPt[] = [];
          let minY = h, minX = w, maxX = 0;
          for (let k = 0; k < rawData.length; k += 2) {
            const px = rawData[k], py = rawData[k + 1];
            pts.push({ x: px, y: py });
            if (py < minY) minY = py;
            if (px < minX) minX = px;
            if (px > maxX) maxX = px;
          }
          // Discard isolated ceiling-bleed contours touching the top border inside the central ceiling span
          if (isOuter && minY <= 1 && minX > Math.round(w * 0.22) && maxX < Math.round(w * 0.78)) {
            approx.delete();
            cnt.delete();
            return;
          }
          if (isOuter) {
            const regPts = regularizeArchitecturalPolygon(pts, w, h, lum, snapReleaseMask, forbidReleaseMask);
            if (regPts.length >= 3) {
              const flat = new Int32Array(regPts.length * 2);
              for (let k = 0; k < regPts.length; k++) {
                flat[k * 2] = regPts[k].x;
                flat[k * 2 + 1] = regPts[k].y;
              }
              customMat = cv.matFromArray(regPts.length, 1, cv.CV_32SC2, flat);
              polyToDraw = customMat;
            }
          }
        }
        const vec = new cv.MatVector();
        vec.push_back(polyToDraw);
        if (typeof cv.fillPoly === 'function') {
          cv.fillPoly(smoothMat, vec, new cv.Scalar(fillVal), cv.LINE_AA);
        } else {
          cv.drawContours(smoothMat, vec, 0, new cv.Scalar(fillVal), -1, cv.LINE_AA);
        }
        vec.delete();
        customMat?.delete();
        approx.delete();
        cnt.delete();
      };

      for (let i = 0; i < contours.size(); i++) {
        if (hData[i * 4 + 3] === -1) rasterizePolygon(i, 255, minOuterArea, true);
      }
      for (let i = 0; i < contours.size(); i++) {
        if (hData[i * 4 + 3] !== -1) rasterizePolygon(i, 0, 64, false);
      }

      // Allow snapped architectural lines (e.g. ceiling lip / window frame) to remain straight
      const coreData = protCoreMat.data;
      for (let i = 0; i < snapReleaseMask.length; i++) {
        if (snapReleaseMask[i]) coreData[i] = 0;
      }
      cv.bitwise_not(protCoreMat, notProtCoreMat);

      // Clamp strictly against protectedMask via bitwise_and(notProt) so zero pixels overlap fixtures
      cv.bitwise_and(smoothMat, notProtCoreMat, smoothMat);
      cv.threshold(smoothMat, smoothMat, 127, 255, cv.THRESH_BINARY);
      cleaned = new Uint8Array(smoothMat.data);

      // 4. Opacity 1.0 (255) across entire surface interior with 1px smooth anti-aliased edge
      cv.GaussianBlur(smoothMat, blurMat, new cv.Size(3, 3), 0.9, 0.9, cv.BORDER_DEFAULT);
      cv.erode(smoothMat, closedMat, smallK);
      cv.max(blurMat, closedMat, blurMat);
      cv.bitwise_and(blurMat, smoothMat, blurMat);
      alpha = new Uint8Array(blurMat.data);
    } finally {
      srcMat.delete();
      protMat.delete();
      protDilMat.delete();
      protCoreMat.delete();
      notProtDilMat.delete();
      notProtCoreMat.delete();
      maskedMat.delete();
      closedMat.delete();
      openedMat.delete();
      contours.delete();
      hierarchy.delete();
      smoothMat.delete();
      blurMat.delete();
      kernel.delete();
      smallK.delete();
    }
    return { binary: cleaned, alpha };
  }

  const opened = morphologicalOpening(rawMask, w, h, kernelSize);
  const filled = reflectionSafeHoleFill(opened, protectedMask, w, h);
  cleaned = removeIslands(filled, w, h, 0.008);
  for (let i = 0; i < cleaned.length; i++) {
    if (protectedMask[i]) cleaned[i] = 0;
  }
  alpha = gaussianAlphaFeather(cleaned, protectedMask, w, h, sigma);
  return { binary: cleaned, alpha };
}

/**
 * Full-resolution Color-Affinity / Joint Edge-Guided Boundary Snapping (~10 ms via integral images).
 * Eliminates the 2-4px upscaling halo between surfaces (wall/floor) and high-contrast foreground objects
 * (velvet armchairs, sofas, rugs, frames, sconces, cabinets) while leaving low-contrast straight seams untouched.
 */
function refineBoundaryBandFullRes(
  binary: Uint8Array,
  alpha: Uint8Array,
  protectedMask: Uint8Array,
  forbidOtherSurf: Uint8Array | null,
  roomRgba: Uint8ClampedArray,
  w: number,
  h: number,
): void {
  const total = w * h;
  const surfCore = erodeMask(erodeMask(binary, w, h, 5), w, h, 5);
  const objMask = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    if (!binary[i] && (!forbidOtherSurf || !forbidOtherSurf[i])) objMask[i] = 255;
  }
  const objCore = erodeMask(erodeMask(objMask, w, h, 5), w, h, 5);

  const W1 = w + 1;
  const nInt = W1 * (h + 1);
  const iSC = new Int32Array(nInt);
  const iSR = new Float64Array(nInt);
  const iSG = new Float64Array(nInt);
  const iSB = new Float64Array(nInt);
  const iOC = new Int32Array(nInt);
  const iOR = new Float64Array(nInt);
  const iOG = new Float64Array(nInt);
  const iOB = new Float64Array(nInt);

  for (let y = 0; y < h; y++) {
    let rsc = 0, rsr = 0, rsg = 0, rsb = 0;
    let roc = 0, ror = 0, rog = 0, rob = 0;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const idx = row + x;
      const p = idx * 4;
      const r = roomRgba[p], g = roomRgba[p + 1], b = roomRgba[p + 2];
      if (surfCore[idx]) {
        rsc++; rsr += r; rsg += g; rsb += b;
      } else if (objCore[idx]) {
        roc++; ror += r; rog += g; rob += b;
      }
      const k = (y + 1) * W1 + (x + 1);
      const ka = k - W1;
      iSC[k] = iSC[ka] + rsc;
      iSR[k] = iSR[ka] + rsr;
      iSG[k] = iSG[ka] + rsg;
      iSB[k] = iSB[ka] + rsb;
      iOC[k] = iOC[ka] + roc;
      iOR[k] = iOR[ka] + ror;
      iOG[k] = iOG[ka] + rog;
      iOB[k] = iOB[ka] + rob;
    }
  }

  const origBin = binary.slice();
  const isStraightArchEdge = (cx: number, cy: number): boolean => {
    const span = 8;
    // Check straight vertical architectural edge (e.g. window frame, door jamb, niche side)
    if (cy >= span && cy < h - span && cx >= 3 && cx < w - 3) {
      let refEdgeX = -999;
      let straightV = true;
      for (let dy = -span; dy <= span; dy += 2) {
        const rr = (cy + dy) * w;
        const leftVal = origBin[rr + cx - 3];
        const rightVal = origBin[rr + cx + 3];
        if (leftVal === rightVal) { straightV = false; break; }
        let ex = cx - 3;
        for (let k = cx - 2; k <= cx + 3; k++) {
          if (origBin[rr + k] !== leftVal) { ex = k; break; }
        }
        if (refEdgeX === -999) refEdgeX = ex;
        else if (Math.abs(ex - refEdgeX) > 1) { straightV = false; break; }
      }
      if (straightV) return true;
    }
    // Check straight horizontal architectural edge (e.g. ceiling line, niche shelf, window header/sill)
    if (cx >= span && cx < w - span && cy >= 3 && cy < h - 3) {
      let refEdgeY = -999;
      let straightH = true;
      for (let dx = -span; dx <= span; dx += 2) {
        const cc = cx + dx;
        const topVal = origBin[(cy - 3) * w + cc];
        const botVal = origBin[(cy + 3) * w + cc];
        if (topVal === botVal) { straightH = false; break; }
        let ey = cy - 3;
        for (let k = cy - 2; k <= cy + 3; k++) {
          if (origBin[k * w + cc] !== topVal) { ey = k; break; }
        }
        if (refEdgeY === -999) refEdgeY = ey;
        else if (Math.abs(ey - refEdgeY) > 1) { straightH = false; break; }
      }
      if (straightH) return true;
    }
    return false;
  };

  const R = Math.max(5, Math.round(Math.max(w, h) * 0.006));
  for (let y = 1; y < h - 1; y++) {
    const ya = Math.max(0, y - R);
    const yb = Math.min(h, y + R + 1);
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const idx = row + x;
      if (surfCore[idx] || objCore[idx]) continue;
      if (forbidOtherSurf && forbidOtherSurf[idx]) continue;
      if (isStraightArchEdge(x, y)) continue;

      const xa = Math.max(0, x - R);
      const xb = Math.min(w, x + R + 1);
      const a = ya * W1 + xa, b = ya * W1 + xb, c = yb * W1 + xa, d = yb * W1 + xb;
      const sc = iSC[d] - iSC[b] - iSC[c] + iSC[a];
      const oc = iOC[d] - iOC[b] - iOC[c] + iOC[a];
      if (sc < 8 || oc < 8) continue;

      const sr = (iSR[d] - iSR[b] - iSR[c] + iSR[a]) / sc;
      const sg = (iSG[d] - iSG[b] - iSG[c] + iSG[a]) / sc;
      const sb = (iSB[d] - iSB[b] - iSB[c] + iSB[a]) / sc;
      const or = (iOR[d] - iOR[b] - iOR[c] + iOR[a]) / oc;
      const og = (iOG[d] - iOG[b] - iOG[c] + iOG[a]) / oc;
      const ob = (iOB[d] - iOB[b] - iOB[c] + iOB[a]) / oc;

      const contrast = Math.hypot(sr - or, sg - og, sb - ob);
      if (contrast < 34) continue; // Preserve straight geometric boundaries on low/medium-contrast seams

      const p = idx * 4;
      const r = roomRgba[p], g = roomRgba[p + 1], bl = roomRgba[p + 2];
      const dSurf = Math.hypot(r - sr, g - sg, bl - sb);
      const dObj = Math.hypot(r - or, g - og, bl - ob);
      const aff = (dObj - dSurf) / Math.max(1, dObj + dSurf);

      if (aff > 0.14) {
        binary[idx] = 255;
        alpha[idx] = aff >= 0.30 ? 255 : Math.round(150 + ((aff - 0.14) / 0.16) * 105);
        protectedMask[idx] = 0;
      } else if (aff < -0.10) {
        binary[idx] = 0;
        alpha[idx] = 0;
        protectedMask[idx] = 255;
      } else if (binary[idx]) {
        alpha[idx] = Math.max(48, Math.min(240, Math.round(((aff + 0.10) / 0.24) * 240)));
      }
    }
  }
}

/**
 * Execute Stage 3 sequentially at full output resolution (up to 1920px long edge).
 */
/** Full-resolution dark hardware recovery. Local black-hat finds narrow dark
 * objects without mistaking broad shadows or the entire shower arch for furniture.
 * Reject long straight grout/architectural lines and require strong local contrast.
 * No room-specific coordinates or stored masks. */
function recoverThinWallHardware(
  rgba: Uint8ClampedArray, wall: Uint8Array, protectedMask: Uint8Array,
  w: number, h: number, cv: OpenCVApi,
): void {
  const src = cv.matFromArray(h, w, cv.CV_8UC4, rgba);
  const gray = new cv.Mat();
  const blackhat = new cv.Mat();
  const seed = new cv.Mat();
  const labels = new cv.Mat();
  const stats = new cv.Mat();
  const centroids = new cv.Mat();
  const k = Math.max(9, Math.round(Math.min(w,h)*0.018) | 1);
  const kernel = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(k,k));
  try {
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    cv.morphologyEx(gray, blackhat, cv.MORPH_BLACKHAT, kernel);
    const n = w*h;
    const cand = new Uint8Array(n);
    for (let i=0;i<n;i++) {
      const g=gray.data[i], contrast=blackhat.data[i];
      if ((wall[i] || protectedMask[i]) && g < 146 && contrast >= 30 &&
          g < (g+contrast)*0.78) cand[i]=255;
    }
    const cm=cv.matFromArray(h,w,cv.CV_8UC1,cand);
    const join=cv.getStructuringElement(cv.MORPH_ELLIPSE,new cv.Size(3,3));
    try { cv.morphologyEx(cm,seed,cv.MORPH_CLOSE,join); }
    finally { cm.delete();join.delete(); }
    const count=cv.connectedComponentsWithStats(seed,labels,stats,centroids,8,cv.CV_32S);
    const sd=stats.data32S, ld=labels.data32S;
    const keep=new Uint8Array(count);
    const darkCount=new Uint32Array(count), contrastSum=new Float64Array(count), attached=new Uint32Array(count);
    for(let i=0;i<n;i++) {
      const id=ld[i]; if(id<=0 || !cand[i]) continue;
      darkCount[id]++; contrastSum[id]+=blackhat.data[i]; if(protectedMask[i]) attached[id]++;
    }
    for(let id=1;id<count;id++) {
      const bw=sd[id*5+2],bh=sd[id*5+3],area=sd[id*5+4];
      const len=Math.max(bw,bh),short=Math.min(bw,bh);
      if(area<Math.max(8,Math.round(n*0.000008)) || area>n*0.0018 ||
         len>Math.min(w,h)*0.23 || len<5 || short<2 ||
         darkCount[id]<area*0.65 ||
         contrastSum[id]/Math.max(1,darkCount[id])<40) continue;
      // Long single straight horizontal grout lines aren't objects.
      if(bw>bh*5 && !attached[id]) continue;
      // An unanchored component must be compact or thin vertical hardware.
      if(!attached[id] && (short>Math.min(w,h)*0.045 || area>bw*bh*0.88 && len>30)) continue;
      keep[id]=1;
    }
    for(let i=0;i<n;i++) if(ld[i]>0 && keep[ld[i]] && cand[i] && wall[i]) protectedMask[i]=255;
  } finally {
    src.delete();gray.delete();blackhat.delete();seed.delete();labels.delete();
    stats.delete();centroids.delete();kernel.delete();
  }
}

export function runStage3Morphology(
  floorRaw: Uint8Array,
  wallRaw: Uint8Array,
  wallComponentsRaw: Uint8Array[],
  protectedRaw: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  cv?: OpenCVApi,
  roomRgba?: Uint8ClampedArray,
): Stage3Result {
  const start = performance.now();
  const total = dstW * dstH;
  // Centered 0.5 iso-contour threshold (127) avoids 2px outward bloat around furniture/rugs
  const protectedMask = resizeBinaryMask(protectedRaw, srcW, srcH, dstW, dstH, cv, 127);
  const floorUp = resizeBinaryMask(floorRaw, srcW, srcH, dstW, dstH, cv, 127);
  const wallUp = resizeBinaryMask(wallRaw, srcW, srcH, dstW, dstH, cv, 127);

  let lum: Float32Array | undefined;
  if (roomRgba && roomRgba.length === total * 4) {
    lum = new Float32Array(total);
    for (let i = 0; i < total; i++) {
      const p = i * 4;
      lum[i] = 0.299 * roomRgba[p] + 0.587 * roomRgba[p + 1] + 0.114 * roomRgba[p + 2];
    }
  }

  const kernelSize: 3 | 5 = Math.max(dstW, dstH) > 900 ? 5 : 3;
  const sigma = 2.0;

  // Clean floor against non-surface protectedMask (NOT wallUp) so floor-to-wall smoothing never opens a seam crack!
  const floorClean = cleanSingleSurfaceMask(floorUp, protectedMask, dstW, dstH, kernelSize, sigma, cv, lum);
  if (roomRgba && roomRgba.length === total * 4) {
    refineBoundaryBandFullRes(floorClean.binary, floorClean.alpha, protectedMask, wallUp, roomRgba, dstW, dstH);
  }

  // Any surface pixel released along floor's smoothed wall seam transfers seamlessly to wall
  const wallOnlyProt = new Uint8Array(total);
  const wallSeamlessSeed = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    wallOnlyProt[i] = protectedMask[i] || floorClean.binary[i] ? 255 : 0;
    if (!wallOnlyProt[i] && (wallUp[i] || (floorUp[i] && !floorClean.binary[i]))) {
      wallSeamlessSeed[i] = 255;
    }
  }

  const wallComponentsBinary: Uint8Array[] = [];
  const wallComponentsAlpha: Uint8Array[] = [];
  for (let cIdx = 0; cIdx < wallComponentsRaw.length; cIdx++) {
    const compUp = resizeBinaryMask(wallComponentsRaw[cIdx], srcW, srcH, dstW, dstH, cv, 127);
    // Attach released floor-wall seam pixels to the adjacent wall component via fast C++ OpenCV dilate
    let compDil: Uint8Array;
    if (cv && typeof cv.dilate === 'function' && typeof cv.matFromArray === 'function') {
      const cm = cv.matFromArray(dstH, dstW, cv.CV_8UC1, compUp);
      const dm = new cv.Mat();
      const dk = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5));
      try {
        cv.dilate(cm, dm, dk);
        compDil = new Uint8Array(dm.data);
      } finally {
        cm.delete();
        dm.delete();
        dk.delete();
      }
    } else {
      compDil = dilateMask(compUp, dstW, dstH, 5);
    }
    for (let i = 0; i < total; i++) {
      if (!wallOnlyProt[i] && floorUp[i] && !floorClean.binary[i] && compDil[i]) {
        compUp[i] = 255;
      }
    }
    const cleanedComp = cleanSingleSurfaceMask(
      compUp,
      wallOnlyProt,
      dstW,
      dstH,
      kernelSize,
      sigma,
      cv,
      lum,
      floorClean.binary,
    );
    if (cleanedComp.binary.some(Boolean)) {
      if (roomRgba && roomRgba.length === total * 4) {
        refineBoundaryBandFullRes(
          cleanedComp.binary,
          cleanedComp.alpha,
          protectedMask,
          floorClean.binary,
          roomRgba,
          dstW,
          dstH,
        );
      }
      const splitFaces = splitWallComponentAtRoomCorners(cleanedComp.binary, cleanedComp.alpha, dstW, dstH);
      for (const face of splitFaces) {
        wallComponentsBinary.push(face.binary);
        wallComponentsAlpha.push(face.alpha);
      }
    }
  }

  let wallClean: { binary: Uint8Array; alpha: Uint8Array };
  if (wallComponentsAlpha.length > 0) {
    wallClean = { binary: new Uint8Array(total), alpha: new Uint8Array(total) };
    for (let c = 0; c < wallComponentsAlpha.length; c++) {
      const cb = wallComponentsBinary[c];
      const ca = wallComponentsAlpha[c];
      for (let i = 0; i < ca.length; i++) {
        if (cb[i]) wallClean.binary[i] = 255;
        if (ca[i] > wallClean.alpha[i]) wallClean.alpha[i] = ca[i];
      }
    }
  } else {
    wallClean = cleanSingleSurfaceMask(
      wallSeamlessSeed,
      wallOnlyProt,
      dstW,
      dstH,
      kernelSize,
      sigma,
      cv,
      lum,
      floorClean.binary,
    );
  }

  if (cv && roomRgba && roomRgba.length === total*4 &&
      typeof cv.connectedComponentsWithStats === 'function') {
    recoverThinWallHardware(roomRgba, wallClean.binary, protectedMask, dstW, dstH, cv);
  }
  // Preserve the geometrically refined baseline. Enforce ownership and exact
  // protection only after snapping, not before it (which caused jagged ceilings).
  for (let i = 0; i < total; i++) {
    if (protectedMask[i]) {
      floorClean.binary[i] = 0; floorClean.alpha[i] = 0;
      wallClean.binary[i] = 0; wallClean.alpha[i] = 0;
      for (let c = 0; c < wallComponentsBinary.length; c++) {
        wallComponentsBinary[c][i] = 0; wallComponentsAlpha[c][i] = 0;
      }
      continue;
    }
    if (floorClean.binary[i]) {
      wallClean.binary[i] = 0; wallClean.alpha[i] = 0;
      for (let c = 0; c < wallComponentsBinary.length; c++) {
        wallComponentsBinary[c][i] = 0; wallComponentsAlpha[c][i] = 0;
      }
    } else {
      floorClean.alpha[i] = 0;
      let claim = -1;
      for (let c = 0; c < wallComponentsBinary.length; c++) {
        if (wallComponentsBinary[c][i] && (claim < 0 || wallComponentsAlpha[c][i] > wallComponentsAlpha[claim][i])) claim = c;
      }
      if (wallComponentsBinary.length) {
        for (let c = 0; c < wallComponentsBinary.length; c++) {
          if (c !== claim) { wallComponentsBinary[c][i] = 0; wallComponentsAlpha[c][i] = 0; }
        }
        wallClean.binary[i] = claim < 0 ? 0 : 255;
        wallClean.alpha[i] = claim < 0 ? 0 : wallComponentsAlpha[claim][i];
      } else if (!wallClean.binary[i]) wallClean.alpha[i] = 0;
    }
  }
  return {
    width: dstW,
    height: dstH,
    floorBinary: floorClean.binary,
    wallBinary: wallClean.binary,
    wallComponentsBinary,
    floorAlpha: floorClean.alpha,
    wallAlpha: wallClean.alpha,
    wallComponentsAlpha,
    protectedMask,
    morphologyMs: performance.now() - start,
  };
}
