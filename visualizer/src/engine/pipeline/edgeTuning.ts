import type { OpenCVApi } from './stage4Perspective';

export const EDGE_LIMITS = {
  floor: [-12, 12],
  wall: [-12, 12],
  softness: [0, 4],
  protection: [0, 8],
} as const;

export type EdgeTuning = Record<keyof typeof EDGE_LIMITS, number>;

export const DEFAULT_EDGE_TUNING: EdgeTuning = { floor: 0, wall: 0, softness: 0, protection: 0 };
export const SURFACE_TINT = { floor: [246, 165, 103], wall: [130, 174, 210] } as const;

function clampRadius(key: keyof EdgeTuning, value: number): number {
  const [min, max] = EDGE_LIMITS[key];
  return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.round(value))) : 0;
}

function moveMask(cv: OpenCVApi, mask: Uint8Array, w: number, h: number, distance: number): Uint8Array {
  if (!distance) return mask;
  const input = cv.matFromArray(h, w, cv.CV_8UC1, mask);
  const output = new cv.Mat();
  const size = 2 * Math.abs(distance) + 1;
  const kernel = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(size, size));
  try {
    if (distance > 0) cv.dilate(input, output, kernel);
    else cv.erode(input, output, kernel);
    return new Uint8Array(output.data);
  } finally { input.delete(); output.delete(); kernel.delete(); }
}

function featherInside(cv: OpenCVApi, mask: Uint8Array, neighbor: Uint8Array, w: number, h: number,
  radius: number): Uint8Array {
  if (!radius) return mask;
  const closeToNeighbor = moveMask(cv, neighbor, w, h, radius);
  const alpha = mask.slice();
  for (let level = radius; level > 0; level--) {
    const core = moveMask(cv, mask, w, h, -level);
    const opacity = Math.round(255 * level / (radius + 1));
    for (let i = 0; i < alpha.length; i++) {
      if (mask[i] && !core[i] && !closeToNeighbor[i]) alpha[i] = opacity;
    }
  }
  return alpha;
}

export function tuneSurfaceMasks(cv: OpenCVApi, source: {
  floor: Uint8Array; wall: Uint8Array; protection: Uint8Array;
}, w: number, h: number, settings: EdgeTuning) {
  const floorOffset = clampRadius('floor', settings.floor);
  const wallOffset = clampRadius('wall', settings.wall);
  const clearance = clampRadius('protection', settings.protection);
  const softness = clampRadius('softness', settings.softness);
  const protection = moveMask(cv, source.protection, w, h, clearance);
  const floor = floorOffset || clearance ? moveMask(cv, source.floor, w, h, floorOffset).slice() : source.floor;
  const wall = wallOffset || clearance ? moveMask(cv, source.wall, w, h, wallOffset).slice() : source.wall;
  if (floor !== source.floor || wall !== source.wall) {
    for (let i = 0; i < floor.length; i++) {
      const keepFloor = floor[i] && !protection[i] && !source.wall[i];
      const keepWall = wall[i] && !protection[i] && !source.floor[i];
      if (floor !== source.floor && (!keepFloor || (keepWall && !source.floor[i]))) floor[i] = 0;
      if (wall !== source.wall && (!keepWall || (keepFloor && !source.wall[i]))) wall[i] = 0;
    }
  }
  return {
    floor, wall, protection, softness,
    floorAlpha: featherInside(cv, floor, wall, w, h, softness),
    wallAlpha: featherInside(cv, wall, floor, w, h, softness),
  };
}
