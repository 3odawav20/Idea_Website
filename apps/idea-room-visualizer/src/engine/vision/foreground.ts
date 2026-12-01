// ADE20K zero-based IDs for objects commonly touching editable surfaces.
export const foregroundClasses = [
  7, 8, 10, 12, 14, 15, 17, 18, 19, 22, 23, 24, 27, 28, 30, 31, 33, 35,
  36, 37, 39, 44, 45, 47, 50, 57, 62, 63, 64, 65, 69, 70, 73, 74, 75, 81,
  89, 97, 98, 110, 130, 134, 135, 145, 146, 147,
];

type Seed = { index: number; area: number; left: number; right: number; top: number; bottom: number; cls: number };
// Prompts for kinds where a missed contour can be particularly conspicuous.
const priority = new Map([27, 19, 15, 64, 30, 31, 75, 10, 37, 18, 47, 98, 135, 17, 8, 89, 65, 28, 23].map((id, i) => [id, i]));
export const detailedForeground = new Set([10, 12, 15, 17, 18, 19, 22, 23, 27, 28, 30, 31,
  33, 36, 37, 47, 64, 65, 75, 81, 89, 98, 130, 134, 135, 145, 146, 147]);

export function foregroundSeeds(labels: Uint8Array, w: number, h: number): Seed[] {
  const seen = new Uint8Array(labels.length);
  const queue = new Int32Array(labels.length);
  const seeds: Seed[] = [];
  const minArea = Math.max(20, Math.round(labels.length * 0.00016));
  for (let index = 0; index < labels.length; index++) {
    const cls = labels[index];
    if (seen[index] || !priority.has(cls)) continue;
    let count = 1, sumX = 0, sumY = 0, left = w, right = 0, top = h, bottom = 0;
    let touchesSurface = false;
    seen[index] = 1;
    queue[0] = index;
    for (let head = 0; head < count; head++) {
      const pixel = queue[head];
      const x = pixel % w, y = Math.floor(pixel / w);
      sumX += x; sumY += y;
      left = Math.min(left, x); right = Math.max(right, x);
      top = Math.min(top, y); bottom = Math.max(bottom, y);
      for (const next of [x ? pixel - 1 : -1, x + 1 < w ? pixel + 1 : -1, pixel - w, pixel + w]) {
        if (next < 0 || next >= labels.length) continue;
        if (labels[next] === 0 || labels[next] === 3) touchesSurface = true;
        if (labels[next] !== cls || seen[next]) continue;
        seen[next] = 1;
        queue[count++] = next;
      }
    }
    if (count < minArea || !touchesSurface) continue;
    let closest = Infinity, center = index;
    for (let i = 0; i < count; i++) {
      const pixel = queue[i], x = pixel % w, y = Math.floor(pixel / w);
      // Bias toward a point in the interior and away from ambiguous boundaries.
      const edge = labels[pixel - 1] !== cls || labels[pixel + 1] !== cls ||
        labels[pixel - w] !== cls || labels[pixel + w] !== cls;
      const distance = Math.hypot(x - sumX / count, y - sumY / count) + (edge ? w + h : 0);
      if (distance < closest) { closest = distance; center = pixel; }
    }
    seeds.push({ index: center, area: count, left, right, top, bottom, cls });
  }
  return seeds.sort((a, b) => priority.get(a.cls)! - priority.get(b.cls)! || b.area - a.area);
}

export function guardProposal(guard: Uint8Array, proposal: Uint8Array, labels: Uint8Array, w: number, h: number,
  seed: Seed, contour?: { release: Uint8Array; score: number }) {
  if (!proposal[seed.index]) return 0;
  const margin = Math.max(3, Math.round(Math.min(w, h) * .022));
  let supported = 0, area = 0;
  for (let i = 0; i < proposal.length; i++) {
    if (!proposal[i]) continue;
    area++;
    if (labels[i] === seed.cls && i % w >= seed.left && i % w <= seed.right &&
      Math.floor(i / w) >= seed.top && Math.floor(i / w) <= seed.bottom) supported++;
  }
  // A wall-sized prediction from a chair/mirror click is ambiguous. Keep the
  // original semantic guard and accept only bounded, corroborated proposals.
  if (supported < seed.area * .40 || supported < area * .19) return 0;
  const strongContour = contour && contour.score >= .72 && supported >= seed.area * .68 &&
    area <= seed.area * 1.55 && [10, 18, 27, 37, 47, 98, 135].includes(seed.cls);
  const changes: number[] = [];
  for (let y = Math.max(0, seed.top - margin); y <= Math.min(h - 1, seed.bottom + margin); y++) {
    for (let x = Math.max(0, seed.left - margin); x <= Math.min(w - 1, seed.right + margin); x++) {
      const i = y * w + x;
      if (strongContour && labels[i] === seed.cls) {
        if (proposal[i]) guard[i] = 255;
        else contour.release[i] = 255;
      }
      if (proposal[i] && !guard[i] && (labels[i] === 0 || labels[i] === 3)) changes.push(i);
    }
  }
  for (const index of changes) guard[index] = 255;
  return changes.length;
}

// Feather only on the editable side. Strong photo edges retain a firmer
// contour; soft transitions reduce pixel stair-stepping at working resolution.
export function featherInside(mask: Uint8Array, image: Uint8ClampedArray, w: number, h: number) {
  const result = mask.slice();
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const index = y * w + x;
      if (!mask[index]) continue;
      const neighbors = [x ? index - 1 : index, x + 1 < w ? index + 1 : index,
        y ? index - w : index, y + 1 < h ? index + w : index];
      let edge = false, contrast = 0;
      for (const next of neighbors) {
        if (mask[next]) continue;
        edge = true;
        const a = index * 4, b = next * 4;
        contrast = Math.max(contrast, (Math.abs(image[a] - image[b]) +
          Math.abs(image[a + 1] - image[b + 1]) + Math.abs(image[a + 2] - image[b + 2])) / 3);
      }
      if (edge) result[index] = Math.round(212 + 43 * Math.min(1, contrast / 55));
    }
  }
  return result;
}
