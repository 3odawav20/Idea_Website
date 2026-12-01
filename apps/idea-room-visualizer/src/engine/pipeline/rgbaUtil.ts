export interface RawRgbaImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export type RasterSource = ImageBitmap | OffscreenCanvas | RawRgbaImage;
export type TransferableRaster = ImageBitmap | RawRgbaImage;

export function readRaster(
  source: RasterSource, width = source.width, height = source.height, flip = false,
): Uint8ClampedArray {
  if ('data' in source) {
    return width === source.width && height === source.height && !flip
      ? source.data : resizeRgbaBilinear(source, width, height, flip);
  }
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d', { willReadFrequently: true })!;
  if (flip) context.setTransform(-1, 0, 0, 1, width, 0);
  context.drawImage(source, 0, 0, width, height);
  const result = context.getImageData(0, 0, width, height).data;
  canvas.width = 1;
  canvas.height = 1;
  return result;
}

export function closeRaster(source?: TransferableRaster | null): void {
  if (source && 'close' in source) source.close();
}

/**
 * Pure typed-array bilinear RGBA resizer (zero OffscreenCanvas / zero DOM / zero iOS WebKit IOSurface allocation).
 * Supports optional horizontal flip and optional letterbox destination offset.
 */
export function resizeRgbaBilinear(
  src: RawRgbaImage,
  dstW: number,
  dstH: number,
  flipHorizontal = false,
): Uint8ClampedArray {
  const sw = src.width;
  const sh = src.height;
  const sData = src.data;
  if (sw === dstW && sh === dstH && !flipHorizontal) {
    const copy = new Uint8ClampedArray(sData.length);
    copy.set(sData);
    return copy;
  }

  const out = new Uint8ClampedArray(dstW * dstH * 4);
  const x0Arr = new Int32Array(dstW);
  const x1Arr = new Int32Array(dstW);
  const wxArr = new Float32Array(dstW);

  for (let dx = 0; dx < dstW; dx++) {
    const tx = flipHorizontal ? dstW - 1 - dx : dx;
    const gx = Math.max(0, Math.min(sw - 1, ((tx + 0.5) * sw) / dstW - 0.5));
    const x0 = Math.floor(gx);
    x0Arr[dx] = x0 * 4;
    x1Arr[dx] = Math.min(sw - 1, x0 + 1) * 4;
    wxArr[dx] = gx - x0;
  }

  const rowStride = sw * 4;
  for (let dy = 0; dy < dstH; dy++) {
    const gy = Math.max(0, Math.min(sh - 1, ((dy + 0.5) * sh) / dstH - 0.5));
    const y0 = Math.floor(gy);
    const y1 = Math.min(sh - 1, y0 + 1);
    const wy = gy - y0;
    const wy0 = 1 - wy;
    const r0 = y0 * rowStride;
    const r1 = y1 * rowStride;
    const outRow = dy * dstW * 4;

    for (let dx = 0; dx < dstW; dx++) {
      const i0 = x0Arr[dx];
      const i1 = x1Arr[dx];
      const wx = wxArr[dx];
      const wx0 = 1 - wx;
      const p00 = r0 + i0;
      const p01 = r0 + i1;
      const p10 = r1 + i0;
      const p11 = r1 + i1;
      const dst = outRow + dx * 4;

      out[dst] = Math.round(
        (sData[p00] * wx0 + sData[p01] * wx) * wy0 + (sData[p10] * wx0 + sData[p11] * wx) * wy,
      );
      out[dst + 1] = Math.round(
        (sData[p00 + 1] * wx0 + sData[p01 + 1] * wx) * wy0 +
          (sData[p10 + 1] * wx0 + sData[p11 + 1] * wx) * wy,
      );
      out[dst + 2] = Math.round(
        (sData[p00 + 2] * wx0 + sData[p01 + 2] * wx) * wy0 +
          (sData[p10 + 2] * wx0 + sData[p11 + 2] * wx) * wy,
      );
      out[dst + 3] = Math.round(
        (sData[p00 + 3] * wx0 + sData[p01 + 3] * wx) * wy0 +
          (sData[p10 + 3] * wx0 + sData[p11 + 3] * wx) * wy,
      );
    }
  }
  return out;
}

export function parseHexColorRgb(hex: string): [number, number, number] {
  const clean = (hex || '#b8b4ac').replace('#', '').trim();
  if (clean.length === 3) {
    return [
      parseInt(clean[0] + clean[0], 16),
      parseInt(clean[1] + clean[1], 16),
      parseInt(clean[2] + clean[2], 16),
    ];
  }
  if (clean.length >= 6) {
    return [
      parseInt(clean.slice(0, 2), 16),
      parseInt(clean.slice(2, 4), 16),
      parseInt(clean.slice(4, 6), 16),
    ];
  }
  return [184, 180, 172];
}
