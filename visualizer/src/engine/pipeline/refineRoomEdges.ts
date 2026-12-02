import type { BoundingBox } from './types';

type Fixture = { box: BoundingBox };

/** Move an existing object boundary to a nearby edge in the photograph.
 * Fixture boxes scope the search. Their area is never painted into a mask. */
function followFixtureEdge(
  light: Uint8Array, surface: Uint8Array, protectedPixels: Uint8Array, w: number, h: number,
  bounds: BoundingBox, direction: 1 | -1, reach: number,
): number {
  const [left, top, right, bottom] = bounds;
  const starts = new Int32Array(w).fill(-1), targets = new Int32Array(w).fill(-1);
  const sample = (x: number, y: number) =>
    light[y * w + x - 1] + light[y * w + x] + light[y * w + x + 1];
  for (let x = Math.max(1, left); x < Math.min(w - 1, right); x++) {
    for (let y = Math.max(8, top); y < Math.min(h - 8, bottom); y++) {
      const i = y * w + x;
      if (!surface[i] || !protectedPixels[i - direction * w] ||
          !protectedPixels[i - direction * 4 * w] || !protectedPixels[i - direction * 7 * w]) continue;
      let best = 12, target = y;
      for (let step = 0; step <= reach; step++) {
        const row = y + direction * step;
        if (row < 5 || row >= h - 5) break;
        const inner = sample(x, row - direction * 4) + sample(x, row - direction * 2);
        const outer = sample(x, row + direction * 2) + sample(x, row + direction * 4);
        const contrast = (outer - inner) / 6;
        const score = (direction > 0 ? contrast : Math.abs(contrast)) - step * .22;
        if (score > best) { best = score; target = row; }
      }
      if (Math.abs(target - y) < 2) continue;
      starts[x] = y;
      targets[x] = target;
      break;
    }
  }

  let moved = 0;
  const confirmed: number[] = [];
  for (let x = Math.max(1, left); x < Math.min(w - 1, right); x++) {
    if (starts[x] < 0) continue;
    let support = 0;
    for (let xx = Math.max(1, x - 5); xx <= Math.min(w - 2, x + 5); xx++) {
      if (xx !== x && targets[xx] >= 0 && Math.abs(targets[xx] - targets[x]) <= 3 + Math.abs(xx - x)) support++;
    }
    if (support < 3) continue;
    for (let y = starts[x]; y !== targets[x]; y += direction) {
      const i = y * w + x;
      if (!surface[i]) continue;
      surface[i] = 0;
      protectedPixels[i] = 255;
      confirmed.push(i);
      moved++;
    }
  }
  if (direction > 0) {
    const lateral = Math.max(3, Math.min(11, Math.round(w * .0065)));
    for (const seed of confirmed) {
      const x = seed % w, y = Math.floor(seed / w);
      for (let yy = Math.max(top, y - 4); yy <= Math.min(bottom - 1, y + 4); yy++) {
        for (let xx = Math.max(left, x - lateral); xx <= Math.min(right - 1, x + lateral); xx++) {
          const i = yy * w + xx;
          if (!surface[i] || Math.abs(light[i] - light[seed]) > 22) continue;
          surface[i] = 0;
          protectedPixels[i] = 255;
          moved++;
        }
      }
    }
  }
  return moved;
}

export function restoreVisibleFloorBorder(floor: Uint8Array, wall: Uint8Array, protectedPixels: Uint8Array,
  w: number, h: number): number {
  const limit = Math.max(2, Math.round(h * .013));
  let restored = 0;
  for (let x = 1; x < w - 1; x++) {
    for (let y = h - 1; y >= h - limit - 1; y--) {
      const i = y * w + x;
      if (wall[i] || protectedPixels[i]) break;
      if (!floor[i]) continue;
      if (floor[i - 1] && floor[i + 1] && floor[i - w]) {
        for (let yy = y + 1; yy < h; yy++) { floor[yy * w + x] = 255; restored++; }
      }
      break;
    }
  }
  return restored;
}

/** Recover an enclosed gap when its boundary has the same appearance as
 * the surrounding wall. Preserve real openings and fixture masks. */
function healWallHoles(
  rgba: Uint8ClampedArray, floor: Uint8Array, wall: Uint8Array, protectedPixels: Uint8Array,
  hardProtection: Uint8Array, w: number, h: number,
): number {
  const visited = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  const areaLimit = Math.max(16, Math.floor(w * h * .04));
  const minRepairArea = Math.max(28, Math.round(w * h * .00020));
  const luminance = (i: number) => {
    const p = i * 4;
    return .299 * rgba[p] + .587 * rgba[p + 1] + .114 * rgba[p + 2];
  };
  const colorDelta = (a: number, b: number) => {
    const i = a * 4, j = b * 4;
    return (Math.abs(rgba[i] - rgba[j]) + Math.abs(rgba[i + 1] - rgba[j + 1]) +
      Math.abs(rgba[i + 2] - rgba[j + 2])) / 3;
  };
  let repaired = 0;
  for (let start = 0; start < wall.length; start++) {
    if (visited[start] || floor[start] || wall[start] || hardProtection[start]) continue;
    visited[start] = 1;
    queue[0] = start;
    let count = 1, nearWall = 0, similar = 0, touchesExcluded = false;
    let insideLight = 0, wallLight = 0;
    let left = w, right = 0, top = h, bottom = 0;
    const advance = (from: number, next: number, stride: number) => {
      if (hardProtection[next] || floor[next]) { touchesExcluded = true; return; }
      if (wall[next]) {
        nearWall++;
        const sample = next + stride;
        const canLookAhead = stride === 1 ? next % w < w - 1 : stride === -1 ? next % w > 0 :
          sample >= 0 && sample < wall.length;
        const outside = canLookAhead && wall[sample] ? sample : next;
        wallLight += luminance(outside);
        if (colorDelta(from, outside) < 27) similar++;
      } else if (!visited[next]) {
        visited[next] = 1;
        queue[count++] = next;
      }
    };
    for (let head = 0; head < count; head++) {
      const i = queue[head], x = i % w, y = Math.floor(i / w);
      left = Math.min(left, x); right = Math.max(right, x);
      top = Math.min(top, y); bottom = Math.max(bottom, y);
      insideLight += luminance(i);
      if (!x || x === w - 1 || i < w || i >= wall.length - w) touchesExcluded = true;
      if (x > 0) advance(i, i - 1, -1);
      if (x < w - 1) advance(i, i + 1, 1);
      if (i >= w) advance(i, i - w, -w);
      if (i < wall.length - w) advance(i, i + w, w);
    }
    const spanX = right - left + 1, spanY = bottom - top + 1;
    // Preserve narrow, curved and disconnected hardware shapes.
    if (touchesExcluded || count < minRepairArea || count > areaLimit || nearWall < 10 ||
        Math.max(spanX, spanY) > Math.min(spanX, spanY) * 3.4 ||
        count < spanX * spanY * .44 || similar / nearWall < .85 ||
        Math.abs(insideLight / count - wallLight / nearWall) > 19) continue;
    for (let j = 0; j < count; j++) {
      const i = queue[j];
      wall[i] = 255;
      protectedPixels[i] = 0;
    }
    repaired += count;
  }
  return repaired;
}

export function refineRoomEdges(
  rgba: Uint8ClampedArray, floor: Uint8Array, wall: Uint8Array, protectedPixels: Uint8Array,
  w: number, h: number, sourceW: number, sourceH: number,
  fixtures: { cabinets: Fixture[]; sinks: Fixture[] }, hardProtection: Uint8Array,
) {
  const light = new Uint8Array(w * h);
  for (let i = 0; i < light.length; i++) {
    const p = i * 4;
    light[i] = Math.round(.299 * rgba[p] + .587 * rgba[p + 1] + .114 * rgba[p + 2]);
  }
  const scaled = ([x0, y0, x1, y1]: BoundingBox, margin: number): BoundingBox => [
    Math.max(0, Math.floor((x0 - (x1 - x0) * margin) * w / sourceW)),
    Math.max(0, Math.floor((y0 - (y1 - y0) * .18) * h / sourceH)),
    Math.min(w, Math.ceil((x1 + (x1 - x0) * margin) * w / sourceW)),
    Math.min(h, Math.ceil((y1 + (y1 - y0) * .12) * h / sourceH)),
  ];
  let cabinetPixels = 0, sinkPixels = 0;
  for (const { box } of fixtures.cabinets) {
    cabinetPixels += followFixtureEdge(light, floor, protectedPixels, w, h, scaled(box, .42), 1,
      Math.max(6, Math.round(h * .045)));
  }
  for (const { box } of fixtures.sinks) {
    sinkPixels += followFixtureEdge(light, wall, protectedPixels, w, h, scaled(box, .08), -1,
      Math.max(4, Math.round(h * .014)));
  }
  const wallHoles = healWallHoles(rgba, floor, wall, protectedPixels, hardProtection, w, h);
  const bottomStrip = restoreVisibleFloorBorder(floor, wall, protectedPixels, w, h);
  return { cabinetPixels, sinkPixels, bottomStrip, wallHoles };
}
