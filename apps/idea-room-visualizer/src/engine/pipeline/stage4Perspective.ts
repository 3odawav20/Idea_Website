import type { Point2D, SurfaceKind, TileInstallationSettings } from './types';
import { parseHexColorRgb, readRaster, type RasterSource, type RawRgbaImage } from './rgbaUtil';

export type OpenCVApi = typeof import('@techstark/opencv-js') & {
  HEAPU8?: Uint8Array;
};

let workerCvPromise: Promise<OpenCVApi> | null = null;

/**
 * Load static OpenCV.js runtime ONCE inside a Web Worker (or browser context) without DOM `<script>` tags.
 * Properly awaits modularized Emscripten `cv(Module)` Promises so initialization never hangs.
 */
export function loadOpenCVInWorker(baseUrl = '/idea-visualizer/'): Promise<OpenCVApi> {
  if (workerCvPromise) return workerCvPromise;

  workerCvPromise = (async () => {
    const g = globalThis as unknown as {
      cv?: unknown;
      Module?: Record<string, unknown>;
    };

    const resolveCvCandidate = async (candidate: unknown): Promise<OpenCVApi> => {
      let resolved: any = candidate;
      if (typeof resolved === 'function') {
        resolved = resolved({});
      }
      // CRITICAL FIX: Emscripten opencv.js attaches a self-referential `Module.then` method.
      // Using `await resolved` or returning `resolved` from an `async` function without deleting `.then`
      // triggers an infinite V8 Promise-assimilation microtask loop that hangs the thread forever!
      if (resolved && typeof resolved.then === 'function') {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('OPENCV_THENABLE_TIMEOUT')), 15000);
          resolved.then((instance: any) => {
            clearTimeout(timer);
            if (instance) {
              try {
                delete instance.then;
              } catch {
                instance.then = undefined;
              }
              resolved = instance;
            }
            resolve();
          });
        });
      }
      if (resolved?.Mat) {
        try {
          delete resolved.then;
        } catch {
          resolved.then = undefined;
        }
        return resolved as OpenCVApi;
      }
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('OPENCV_RUNTIME_INIT_TIMEOUT')), 15000);
        const prev = resolved?.onRuntimeInitialized;
        if (resolved) {
          resolved.onRuntimeInitialized = () => {
            clearTimeout(timer);
            try {
              delete resolved.then;
            } catch {
              resolved.then = undefined;
            }
            if (typeof prev === 'function') prev();
            resolve();
          };
        } else {
          clearTimeout(timer);
          reject(new Error('OPENCV_UNDEFINED'));
        }
      });
      return resolved as OpenCVApi;
    };

    if (g.cv) {
      const existing = await resolveCvCandidate(g.cv);
      g.cv = existing;
      return existing;
    }

    const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
    const url = new URL(`${normalizedBase}runtime/opencv.js`, self.location.origin).href;
    const response = await fetch(url);
    if (!response.ok) {
      workerCvPromise = null;
      throw new Error(`OPENCV_FETCH_HTTP_${response.status}`);
    }
    const scriptText = await response.text();
    const factoryEval = new Function(
      'root',
      `${scriptText}\nreturn typeof cv !== 'undefined' ? cv : root.cv;`,
    );
    const rawCv = factoryEval(g);
    const cv = await resolveCvCandidate(rawCv);
    g.cv = cv;
    return cv;
  })().catch((err) => {
    workerCvPromise = null;
    throw err;
  });

  return workerCvPromise;
}

/**
 * Build a flat tiled texture buffer using OffscreenCanvas (100% worker-safe, zero DOM usage).
 */
export function buildTiledTextureImageData(
  textureSource: RasterSource,
  settings: TileInstallationSettings,
  surfaceWidthCm: number,
  surfaceHeightCm: number,
  canvasSize = 1024,
): RawRgbaImage {
  const pitchW = Math.max(5, settings.tileW + settings.groutMm / 10);
  const pitchH = Math.max(5, settings.tileH + settings.groutMm / 10);
  const tilesX = Math.max(2, Math.min(28, surfaceWidthCm / pitchW));
  const tilesY = Math.max(2, Math.min(24, surfaceHeightCm / pitchH));

  const cellW = canvasSize / tilesX;
  const cellH = canvasSize / tilesY;
  const minGroutPx = settings.groutMm > 0 ? 1.15 : 0;
  const groutPxX = Math.max(minGroutPx, (settings.groutMm / 10 / pitchW) * cellW);
  const groutPxY = Math.max(minGroutPx, (settings.groutMm / 10 / pitchH) * cellH);

  const rows = Math.ceil(tilesY) + 1;
  const cols = Math.ceil(tilesX) + 2;
  const dw = Math.max(1, cellW - groutPxX);
  const dh = Math.max(1, cellH - groutPxY);
  const raster = 'data' in textureSource ? textureSource : null;
  const tileW = Math.max(1, Math.round(dw)), tileH = Math.max(1, Math.round(dh));
  const swatch = raster ? readRaster(raster, tileW, tileH) : null;
  const pixels = swatch ? new Uint8ClampedArray(canvasSize * canvasSize * 4) : null;
  const context = raster ? null : new OffscreenCanvas(canvasSize, canvasSize).getContext('2d', { willReadFrequently: true });
  if (pixels) {
    const [r, g, b] = parseHexColorRgb(settings.groutColor);
    for (let i = 0; i < pixels.length; i += 4) {
      pixels[i] = r;
      pixels[i + 1] = g;
      pixels[i + 2] = b;
      pixels[i + 3] = 255;
    }
  } else if (context) {
    context.fillStyle = settings.groutColor || '#b8b4ac';
    context.fillRect(0, 0, canvasSize, canvasSize);
  }

  for (let r = 0; r < rows; r++) {
    const staggerShift = settings.pattern === 'stagger' && r % 2 === 1 ? -cellW * 0.5 : 0;
    for (let c = -1; c < cols; c++) {
      const dx = c * cellW + staggerShift + groutPxX * 0.5;
      const dy = r * cellH + groutPxY * 0.5;
      if (pixels && swatch) {
        const x0 = Math.round(dx), y0 = Math.round(dy);
        for (let y = Math.max(0, y0); y < Math.min(canvasSize, y0 + tileH); y++) {
          for (let x = Math.max(0, x0); x < Math.min(canvasSize, x0 + tileW); x++) {
            const from = ((y - y0) * tileW + x - x0) * 4;
            const to = (y * canvasSize + x) * 4;
            const alpha = swatch[from + 3] / 255;
            for (let channel = 0; channel < 3; channel++) {
              pixels[to + channel] = swatch[from + channel] * alpha + pixels[to + channel] * (1 - alpha);
            }
          }
        }
      } else if (context && !('data' in textureSource)) {
        context.drawImage(textureSource, dx, dy, dw, dh);
      }
    }
  }

  return pixels ? { width: canvasSize, height: canvasSize, data: pixels }
    : context!.getImageData(0, 0, canvasSize, canvasSize);
}

/**
 * Estimate a strictly convex 4-corner perspective quad [TL, TR, BR, BL] from contour points.
 * Guarantees 100% coverage of the surface mask while applying realistic vanishing-point taper.
 */
export function estimateContourPerspectiveQuad(
  points: Point2D[],
  surface: SurfaceKind,
  imgW: number,
  imgH: number,
): { quad: [Point2D, Point2D, Point2D, Point2D]; planeWidthCm: number; planeHeightCm: number } {
  let xMin = imgW;
  let xMax = 0;
  let yMin = imgH;
  let yMax = 0;
  for (const p of points) {
    if (p.x < xMin) xMin = p.x;
    if (p.x > xMax) xMax = p.x;
    if (p.y < yMin) yMin = p.y;
    if (p.y > yMax) yMax = p.y;
  }

  const spanW = Math.max(8, xMax - xMin);
  const spanH = Math.max(8, yMax - yMin);

  if (surface === 'floor') {
    const topBandY = yMin + spanH * 0.22;
    const botBandY = yMin + spanH * 0.82;
    let topL = imgW, topR = 0, botL = imgW, botR = 0;
    for (const p of points) {
      if (p.y <= topBandY) {
        if (p.x < topL) topL = p.x;
        if (p.x > topR) topR = p.x;
      }
      if (p.y >= botBandY) {
        if (p.x < botL) botL = p.x;
        if (p.x > botR) botR = p.x;
      }
    }
    if (topR <= topL) { topL = xMin; topR = xMax; }
    if (botR <= botL) { botL = xMin; botR = xMax; }

    const padY = 4;
    const yt = Math.max(0, yMin - padY);
    const yb = Math.min(imgH, yMax + padY);
    const denomH = Math.max(8, yb - yt);

    // Camera horizon sits above floor yMin; lock projective 1/Z depth taper ratio so recessed
    // floor bays (e.g. walk-in showers) never flatten floor perspective into an orthographic grid.
    const vy = Math.min(yt - spanH * 0.82, imgH * 0.43);
    const taper = Math.max(0.45, Math.min(0.55, (yt - vy) / Math.max(1, yb - vy)));

    const centerBot = (botL + botR) * 0.5;
    const roomCenterX = imgW * 0.5;
    const centerTop = centerBot * 0.35 + roomCenterX * 0.65;

    const visibleBotW = Math.max(spanW * 0.65, Math.min(imgW, botR - botL));
    let halfBot = Math.max(visibleBotW * 0.5, ((topR - topL) * 0.5) / taper);

    // Uniformly scale halfBot while keeping taper strictly constant so 100% of floor contour
    // points lie inside the perspective trapezoid without losing 3D foreshortening.
    for (const p of points) {
      const t = Math.max(0, Math.min(1, (p.y - yt) / denomH));
      const cx = centerTop * (1 - t) + centerBot * t;
      const dist = Math.abs(p.x - cx);
      const scaleAtT = taper * (1 - t) + t;
      const reqHalfBot = (dist + 6) / Math.max(0.25, scaleAtT);
      if (reqHalfBot > halfBot) halfBot = reqHalfBot;
    }
    const halfTop = halfBot * taper;

    const tl: Point2D = { x: centerTop - halfTop, y: yt };
    const tr: Point2D = { x: centerTop + halfTop, y: yt };
    const br: Point2D = { x: centerBot + halfBot, y: yb };
    const bl: Point2D = { x: centerBot - halfBot, y: yb };

    const planeHeightCm = 360;
    const visibleAspect = visibleBotW / Math.max(1, spanH);
    const visibleWidthCm = Math.max(180, Math.min(480, planeHeightCm * visibleAspect * 0.55));
    const quadScale = (halfBot * 2) / Math.max(1, visibleBotW);
    const planeWidthCm = Math.round(Math.max(180, Math.min(1400, visibleWidthCm * quadScale)));
    return { quad: [tl, tr, br, bl], planeWidthCm, planeHeightCm };
  }

  const bins = 12;
  const binW = spanW / bins;
  const topPts: Point2D[] = [];
  const botPts: Point2D[] = [];
  for (let b = 0; b < bins; b++) {
    const bx0 = xMin + b * binW;
    const bx1 = bx0 + binW;
    let bMinY = imgH;
    let bMaxY = 0;
    let found = false;
    for (const p of points) {
      if (p.x >= bx0 && p.x <= bx1) {
        if (p.y < bMinY) bMinY = p.y;
        if (p.y > bMaxY) bMaxY = p.y;
        found = true;
      }
    }
    if (found) {
      const cx = (bx0 + bx1) * 0.5;
      topPts.push({ x: cx, y: bMinY });
      botPts.push({ x: cx, y: bMaxY });
    }
  }

  const fitSlope = (pts: Point2D[]): number => {
    if (pts.length < 3) return 0;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (const p of pts) {
      sx += p.x; sy += p.y; sxx += p.x * p.x; sxy += p.x * p.y;
    }
    const n = pts.length;
    const denom = n * sxx - sx * sx;
    if (Math.abs(denom) < 1e-6) return 0;
    return (n * sxy - sx * sy) / denom;
  };

  // Measure ceiling slope only on points below top image clip (y > 3px) when available
  const unclippedTop = topPts.filter((p) => p.y > 3);
  const topSlopeRaw = fitSlope(unclippedTop.length >= 3 ? unclippedTop : topPts);
  const botSlopeRaw = fitSlope(botPts);

  const xl = Math.max(0, xMin - 4);
  const xr = Math.min(imgW, xMax + 4);
  const vx = imgW * 0.5;
  const vy = imgH * 0.43;

  const isLeftSideWall =
    xMin <= imgW * 0.08 &&
    xMax <= imgW * 0.44 &&
    (topSlopeRaw > 0.14 || (yMin <= 4 && topPts[topPts.length - 1]?.y > imgH * 0.06));

  const isRightSideWall =
    xMax >= imgW * 0.92 &&
    xMin >= imgW * 0.56 &&
    (topSlopeRaw < -0.14 || botSlopeRaw > 0.18 || (yMin <= 4 && topPts[0]?.y > imgH * 0.06));

  if (isLeftSideWall && xr < vx - 24) {
    // 3D Left Side Wall: top & bottom horizontal edges converge rightward to room vanishing point (vx, vy)
    const denomR = Math.max(40, vx - xr);
    const sLeft = Math.max(1.2, Math.min(2.6, (vx - xl) / denomR));
    let dTopR = Math.max(80, vy - yMin);
    let dBotR = Math.max(80, yMax - vy) / sLeft;
    for (const p of points) {
      const sp = Math.max(0.4, (vx - p.x) / denomR);
      if (p.y - 4 < vy) {
        const reqTop = (vy - (p.y - 4)) / sp;
        if (reqTop > dTopR) dTopR = reqTop;
      }
      if (p.y + 4 >= vy) {
        const reqBot = (p.y + 4 - vy) / sp;
        if (reqBot > dBotR) dBotR = reqBot;
      }
    }
    const tl: Point2D = { x: xl, y: vy - dTopR * sLeft };
    const tr: Point2D = { x: xr, y: vy - dTopR };
    const br: Point2D = { x: xr, y: vy + dBotR };
    const bl: Point2D = { x: xl, y: vy + dBotR * sLeft };
    const farH = Math.max(40, dTopR + dBotR);
    const planeHeightCm = 270;
    const planeWidthCm = Math.round(Math.max(120, Math.min(480, planeHeightCm * (spanW / farH) * 1.45)));
    return { quad: [tl, tr, br, bl], planeWidthCm, planeHeightCm };
  }

  if (isRightSideWall && xl > vx + 24) {
    // 3D Right Side Wall: top & bottom horizontal edges converge leftward to room vanishing point (vx, vy)
    const denomL = Math.max(40, xl - vx);
    const sRight = Math.max(1.2, Math.min(2.6, (xr - vx) / denomL));
    let dTopL = Math.max(80, vy - yMin);
    let dBotL = Math.max(80, yMax - vy) / sRight;
    for (const p of points) {
      const sp = Math.max(0.4, (p.x - vx) / denomL);
      if (p.y - 4 < vy) {
        const reqTop = (vy - (p.y - 4)) / sp;
        if (reqTop > dTopL) dTopL = reqTop;
      }
      if (p.y + 4 >= vy) {
        const reqBot = (p.y + 4 - vy) / sp;
        if (reqBot > dBotL) dBotL = reqBot;
      }
    }
    const tl: Point2D = { x: xl, y: vy - dTopL };
    const tr: Point2D = { x: xr, y: vy - dTopL * sRight };
    const br: Point2D = { x: xr, y: vy + dBotL * sRight };
    const bl: Point2D = { x: xl, y: vy + dBotL };
    const farH = Math.max(40, dTopL + dBotL);
    const planeHeightCm = 270;
    const planeWidthCm = Math.round(Math.max(120, Math.min(480, planeHeightCm * (spanW / farH) * 1.45)));
    return { quad: [tl, tr, br, bl], planeWidthCm, planeHeightCm };
  }

  // Frontal / Back Wall: strictly level horizontal courses and plumb vertical joints
  const yt = Math.max(0, yMin - 4);
  const yb = Math.min(imgH, yMax + 4);
  const tl: Point2D = { x: xl, y: yt };
  const tr: Point2D = { x: xr, y: yt };
  const br: Point2D = { x: xr, y: yb };
  const bl: Point2D = { x: xl, y: yb };

  const avgH = Math.max(1, yb - yt);
  const planeHeightCm = 270;
  const planeWidthCm = Math.round(Math.max(90, Math.min(900, planeHeightCm * (spanW / avgH))));
  return { quad: [tl, tr, br, bl], planeWidthCm, planeHeightCm };
}

/**
 * Stage 4: Worker-native Perspective Transform using OpenCV.js
 * (cv.findContours, cv.getPerspectiveTransform, cv.warpPerspective) with strict Mat disposal.
 */
export function warpSurfaceTextureOpenCV(
  cv: OpenCVApi,
  binaryMask: Uint8Array,
  maskW: number,
  maskH: number,
  outW: number,
  outH: number,
  textureSource: RasterSource,
  surface: SurfaceKind,
  settings: TileInstallationSettings,
): { warpedRgba: Uint8ClampedArray; quad: [Point2D, Point2D, Point2D, Point2D]; contourArea: number; stage4Ms: number } | null {
  const start = performance.now();
  const maskMat = new cv.Mat(maskH, maskW, cv.CV_8UC1);
  maskMat.data.set(binaryMask);
  const contours = new cv.MatVector();
  const hierarchy = new cv.Mat();

  let texMat: InstanceType<OpenCVApi['Mat']> | null = null;
  let srcQuad: InstanceType<OpenCVApi['Mat']> | null = null;
  let dstQuad: InstanceType<OpenCVApi['Mat']> | null = null;
  let H: InstanceType<OpenCVApi['Mat']> | null = null;
  let warpedMat: InstanceType<OpenCVApi['Mat']> | null = null;

  try {
    cv.findContours(maskMat, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
    const numContours = contours.size();
    if (!numContours) return null;

    let bestIdx = -1;
    let bestArea = 0;
    const scaleX = outW / maskW;
    const scaleY = outH / maskH;
    const allPoints: Point2D[] = [];

    for (let i = 0; i < numContours; i++) {
      const cnt = contours.get(i);
      const area = cv.contourArea(cnt);
      if (area > bestArea) {
        bestArea = area;
        bestIdx = i;
      }
      const data = cnt.data32S;
      for (let j = 0; j < data.length; j += 2) {
        allPoints.push({ x: data[j] * scaleX, y: data[j + 1] * scaleY });
      }
      cnt.delete();
    }

    if (bestIdx < 0 || bestArea < 24 || !allPoints.length) return null;

    const { quad, planeWidthCm, planeHeightCm } = estimateContourPerspectiveQuad(allPoints, surface, outW, outH);

    const texSize = Math.max(outW, outH) > 1200 ? 1280 : 1024;
    const tiledImgData = buildTiledTextureImageData(textureSource, settings, planeWidthCm, planeHeightCm, texSize);
    texMat = new cv.Mat(texSize, texSize, cv.CV_8UC4);
    texMat.data.set(tiledImgData.data);

    srcQuad = cv.matFromArray(4, 1, cv.CV_32FC2, [
      0, 0,
      texSize, 0,
      texSize, texSize,
      0, texSize,
    ]);
    dstQuad = cv.matFromArray(4, 1, cv.CV_32FC2, [
      quad[0].x, quad[0].y,
      quad[1].x, quad[1].y,
      quad[2].x, quad[2].y,
      quad[3].x, quad[3].y,
    ]);

    H = cv.getPerspectiveTransform(srcQuad, dstQuad);
    warpedMat = new cv.Mat();
    cv.warpPerspective(
      texMat,
      warpedMat,
      H,
      new cv.Size(outW, outH),
      cv.INTER_LINEAR,
      cv.BORDER_REFLECT_101,
    );

    const warpedRgba = new Uint8ClampedArray(warpedMat.data.length);
    warpedRgba.set(warpedMat.data);
    return {
      warpedRgba,
      quad,
      contourArea: bestArea * scaleX * scaleY,
      stage4Ms: performance.now() - start,
    };
  } finally {
    maskMat.delete();
    contours.delete();
    hierarchy.delete();
    texMat?.delete();
    srcQuad?.delete();
    dstQuad?.delete();
    H?.delete();
    warpedMat?.delete();
  }
}
