import type { OpenCVApi } from './stage4Perspective';
import { resizeRgbaBilinear } from './rgbaUtil';

/**
 * Stage 5.1: Worker-native Grayscale Lighting Map extraction.
 * Downscales room RGBA onto an <=640px lighting grid via OffscreenCanvas, applies OpenCV median + bilateral
 * filtering to preserve real room shadows and highlights while stripping old grout lines, and upsamples
 * cleanly to target resolution so bilateralFilter never blocks on multi-megapixel images (~15 ms total).
 */
export function extractGrayscaleLightingMapWorker(
  cv: OpenCVApi,
  roomRgba: Uint8ClampedArray,
  roomW: number,
  roomH: number,
): Uint8Array {
  const maxLightDim = 640;
  const scale = Math.min(1, maxLightDim / Math.max(roomW, roomH));
  const lw = Math.max(32, Math.round(roomW * scale));
  const lh = Math.max(32, Math.round(roomH * scale));

  let rgbaSmall: Uint8ClampedArray;
  if (lw === roomW && lh === roomH) {
    rgbaSmall = roomRgba;
  } else if (typeof OffscreenCanvas === 'undefined') {
    rgbaSmall = resizeRgbaBilinear({ data: roomRgba, width: roomW, height: roomH }, lw, lh);
  } else {
    const srcCanvas = new OffscreenCanvas(roomW, roomH);
    const srcCtx = srcCanvas.getContext('2d')!;
    srcCtx.putImageData(new ImageData(new Uint8ClampedArray(roomRgba), roomW, roomH), 0, 0);
    const dstCanvas = new OffscreenCanvas(lw, lh);
    const dstCtx = dstCanvas.getContext('2d', { willReadFrequently: true })!;
    dstCtx.drawImage(srcCanvas, 0, 0, lw, lh);
    rgbaSmall = dstCtx.getImageData(0, 0, lw, lh).data;
  }

  const src = new cv.Mat(lh, lw, cv.CV_8UC4);
  src.data.set(rgbaSmall);
  const gray = new cv.Mat();
  const closed = new cv.Mat();
  const bilat = new cv.Mat();
  const smooth = new cv.Mat();
  const closeKSize = Math.max(15, (Math.round(Math.max(lw, lh) * 0.035) | 1));
  const closeKernel = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(closeKSize, closeKSize));
  let resized: InstanceType<OpenCVApi['Mat']> | null = null;

  try {
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    // 1. Morphological closing erases dark floor patterns (e.g. black marble diamonds & old grout lines)
    cv.morphologyEx(gray, closed, cv.MORPH_CLOSE, closeKernel);
    // 2. Strong bilateral filter + broad Gaussian pass keeps only room-scale ambient shadows, zero old tile texture
    cv.bilateralFilter(closed, bilat, 9, 75, 75, cv.BORDER_DEFAULT);
    cv.bilateralFilter(bilat, smooth, 15, 24, 18, cv.BORDER_DEFAULT);

    if (lw === roomW && lh === roomH) {
      const out = new Uint8Array(smooth.data.length);
      out.set(smooth.data);
      return out;
    }

    resized = new cv.Mat();
    cv.resize(smooth, resized, new cv.Size(roomW, roomH), 0, 0, cv.INTER_LINEAR);
    const out = new Uint8Array(resized.data.length);
    out.set(resized.data);
    return out;
  } finally {
    src.delete();
    gray.delete();
    closed.delete();
    bilat.delete();
    smooth.delete();
    closeKernel.delete();
    resized?.delete();
  }
}

/**
 * Upsample a low-res mask (maskW x maskH) to full-resolution room dimensions (dstW x dstH) inside the worker.
 */
export function upsampleMaskInWorker(
  mask: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  bilinear: boolean,
): Uint8Array {
  if (srcW === dstW && srcH === dstH) return mask;
  const out = new Uint8Array(dstW * dstH);
  if (!bilinear) {
    const columns = Int32Array.from({ length: dstW }, (_, x) =>
      Math.min(srcW - 1, Math.floor(((x + 0.5) * srcW) / dstW)));
    for (let y = 0; y < dstH; y++) {
      const sy = Math.min(srcH - 1, Math.floor(((y + 0.5) * srcH) / dstH));
      const sOff = sy * srcW;
      const dOff = y * dstW;
      for (let x = 0; x < dstW; x++) {
        out[dOff + x] = mask[sOff + columns[x]] > 127 ? 255 : 0;
      }
    }
    return out;
  }

  for (let y = 0; y < dstH; y++) {
    const sy = Math.max(0, Math.min(srcH - 1, ((y + 0.5) * srcH) / dstH - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(srcH - 1, y0 + 1);
    const fy = sy - y0;
    const dOff = y * dstW;
    const row0 = y0 * srcW;
    const row1 = y1 * srcW;
    for (let x = 0; x < dstW; x++) {
      const sx = Math.max(0, Math.min(srcW - 1, ((x + 0.5) * srcW) / dstW - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(srcW - 1, x0 + 1);
      const fx = sx - x0;
      const a = mask[row0 + x0] * (1 - fx) + mask[row0 + x1] * fx;
      const b = mask[row1 + x0] * (1 - fx) + mask[row1 + x1] * fx;
      out[dOff + x] = Math.round(a * (1 - fy) + b * fy);
    }
  }
  return out;
}

/**
 * Stage 5.2 & 5.3: Multiply the warped texture by the normalized Grayscale Lighting Map
 * and composite via Alpha Blending using Stage 3's Gaussian-feathered alpha mask.
 * Pixels with alpha === 0 remain bit-for-bit identical to baseRgba.
 */
export function opaqueSurfaceAlpha(binary: Uint8Array, protection: Uint8Array): Uint8Array {
  if (binary.length !== protection.length) throw new Error('Mask dimensions mismatch');
  const alpha = new Uint8Array(binary.length);
  for (let i=0;i<alpha.length;i++) alpha[i] = binary[i] && !protection[i] ? 255 : 0;
  return alpha;
}

export function applyLightingAndAlphaBlend(
  baseRgba: Uint8ClampedArray,
  warpedTextureRgba: Uint8ClampedArray,
  lightingMap: Uint8Array,
  featheredAlpha: Uint8Array,
  lightingStrength = 80,
): { outputRgba: Uint8ClampedArray<ArrayBuffer>; blendedPixels: number; stage5Ms: number } {
  const start = performance.now();
  const out = new Uint8ClampedArray(baseRgba.length);
  out.set(baseRgba);
  const totalPixels = lightingMap.length;

  const strength = Math.max(0, Math.min(1, lightingStrength / 100));
  let blendedPixels = 0;

  // Fast opaque product-true path when lighting modulation is disabled (lightingStrength === 0)
  if (strength <= 0.001) {
    for (let i = 0; i < totalPixels; i++) {
      const aByte = featheredAlpha[i];
      if (aByte === 0) continue;
      blendedPixels++;
      const idx = i * 4;
      if (aByte === 255) {
        out[idx] = warpedTextureRgba[idx];
        out[idx + 1] = warpedTextureRgba[idx + 1];
        out[idx + 2] = warpedTextureRgba[idx + 2];
      } else {
        const alpha = aByte / 255;
        const invAlpha = 1 - alpha;
        out[idx] = Math.round(baseRgba[idx] * invAlpha + warpedTextureRgba[idx] * alpha);
        out[idx + 1] = Math.round(baseRgba[idx + 1] * invAlpha + warpedTextureRgba[idx + 1] * alpha);
        out[idx + 2] = Math.round(baseRgba[idx + 2] * invAlpha + warpedTextureRgba[idx + 2] * alpha);
      }
    }
    return {
      outputRgba: out,
      blendedPixels,
      stage5Ms: performance.now() - start,
    };
  }

  const hist = new Uint32Array(256);
  let activeCount = 0;
  for (let i = 0; i < totalPixels; i++) {
    if (featheredAlpha[i] > 128) {
      hist[lightingMap[i]]++;
      activeCount++;
    }
  }
  let refLum = 160;
  if (activeCount > 0) {
    const targetRank = Math.floor(activeCount * 0.72);
    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= targetRank) {
        refLum = Math.max(36, v);
        break;
      }
    }
  }

  for (let i = 0; i < totalPixels; i++) {
    const aByte = featheredAlpha[i];
    if (aByte === 0) continue;

    blendedPixels++;
    const alpha = aByte / 255;
    const invAlpha = 1 - alpha;
    const idx = i * 4;

    const rawRatio = lightingMap[i] / refLum;
    const clampedRatio = Math.max(0.24, Math.min(1.38, rawRatio));
    const lightGain = 1 + (clampedRatio - 1) * strength;
    const highlightLift = Math.max(0, (lightingMap[i] - 215) / 40) * 14 * strength;

    const texR = Math.min(255, warpedTextureRgba[idx] * lightGain + highlightLift);
    const texG = Math.min(255, warpedTextureRgba[idx + 1] * lightGain + highlightLift);
    const texB = Math.min(255, warpedTextureRgba[idx + 2] * lightGain + highlightLift);

    out[idx] = Math.round(baseRgba[idx] * invAlpha + texR * alpha);
    out[idx + 1] = Math.round(baseRgba[idx + 1] * invAlpha + texG * alpha);
    out[idx + 2] = Math.round(baseRgba[idx + 2] * invAlpha + texB * alpha);
    out[idx + 3] = baseRgba[idx + 3];
  }

  return {
    outputRgba: out,
    blendedPixels,
    stage5Ms: performance.now() - start,
  };
}
