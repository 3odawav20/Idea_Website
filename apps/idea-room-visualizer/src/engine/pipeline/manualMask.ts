import type { SurfaceKind } from './types';

export type MaskStroke = {
  mode: 'paint' | 'erase';
  surface: SurfaceKind;
  size: number;
  points: [number, number][];
};

export function recordMaskStroke(mask: Uint8Array, width: number, height: number, stroke: MaskStroke) {
  const value = stroke.mode === 'erase' ? 3 : stroke.surface === 'floor' ? 1 : 2;
  const radius = Math.max(1, Math.round(Math.min(width, height) * Math.max(1, Math.min(16, stroke.size)) / 200));
  const stamp = (x: number, y: number) => {
    for (let row = Math.max(0, y - radius); row <= Math.min(height - 1, y + radius); row++) {
      const reach = Math.floor(Math.sqrt(radius * radius - (row - y) ** 2));
      mask.fill(value, row * width + Math.max(0, x - reach), row * width + Math.min(width, x + reach + 1));
    }
  };
  let previous: [number, number] | undefined;
  for (const [u, v] of stroke.points) {
    if (!Number.isFinite(u) || !Number.isFinite(v)) continue;
    const x = Math.round(Math.max(0, Math.min(1, u)) * (width - 1));
    const y = Math.round(Math.max(0, Math.min(1, v)) * (height - 1));
    if (previous) {
      const [oldX, oldY] = previous;
      const steps = Math.ceil(Math.hypot(x - oldX, y - oldY) / Math.max(1, radius * .35));
      for (let j = 1; j <= steps; j++) {
        stamp(Math.round(oldX + (x - oldX) * j / steps), Math.round(oldY + (y - oldY) * j / steps));
      }
    } else stamp(x, y);
    previous = [x, y];
  }
}

export function applyManualMask(automatic: {
  floor: Uint8Array;
  wall: Uint8Array;
  floorAlpha: Uint8Array;
  wallAlpha: Uint8Array;
  protection: Uint8Array;
}, overrides: Uint8Array) {
  const floor = automatic.floor.slice(), wall = automatic.wall.slice();
  const floorAlpha = automatic.floorAlpha.slice(), wallAlpha = automatic.wallAlpha.slice();
  const protection = automatic.protection.slice();
  let paintFloor = false, paintWall = false;
  for (let i = 0; i < overrides.length; i++) {
    const override = overrides[i];
    if (!override) continue;
    const floorPixel = override === 1, wallPixel = override === 2;
    floor[i] = floorAlpha[i] = floorPixel ? 255 : 0;
    wall[i] = wallAlpha[i] = wallPixel ? 255 : 0;
    if (floorPixel || wallPixel) protection[i] = 0;
    paintFloor ||= floorPixel;
    paintWall ||= wallPixel;
  }
  return { floor, wall, floorAlpha, wallAlpha, protection, paintFloor, paintWall };
}
