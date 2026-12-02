type Line = [number, number, number, number];
const FLOOR = 1, WALL = 2, OTHER = 3;
const UNREACHED = 1e6;

function boundaryDistance(groups: Uint8Array, w: number, h: number) {
  const distance = new Uint8Array(groups.length).fill(200);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if ((x && groups[i - 1] !== groups[i]) || (y && groups[i - w] !== groups[i]) ||
        (x + 1 < w && groups[i + 1] !== groups[i]) || (y + 1 < h && groups[i + w] !== groups[i])) distance[i] = 0;
    else {
      if (x) distance[i] = Math.min(distance[i], distance[i - 1] + 1);
      if (y) distance[i] = Math.min(distance[i], distance[i - w] + 1);
    }
  }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
    const i = y * w + x;
    if (x + 1 < w) distance[i] = Math.min(distance[i], distance[i + 1] + 1);
    if (y + 1 < h) distance[i] = Math.min(distance[i], distance[i + w] + 1);
  }
  return distance;
}

function colorCosts(photo: Uint8ClampedArray, w: number, h: number) {
  const across = new Float32Array(w * h), down = new Float32Array(w * h);
  const cost = (a: number, b: number) => {
    const contrast = (Math.abs(photo[a] - photo[b]) + Math.abs(photo[a + 1] - photo[b + 1]) +
      Math.abs(photo[a + 2] - photo[b + 2])) / 3;
    return 1 + Math.min(38, Math.pow(Math.max(0, contrast - 3) / 10, 1.55));
  };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (x) across[i] = cost(i * 4, (i - 1) * 4);
    if (y) down[i] = cost(i * 4, (i - w) * 4);
  }
  return { across, down };
}

function propagate(groups: Uint8Array, band: Uint8Array, locked: Uint8Array,
  kind: number, { across, down }: ReturnType<typeof colorCosts>, w: number, h: number) {
  const distance = new Float32Array(groups.length).fill(UNREACHED);
  for (let i = 0; i < groups.length; i++) {
    if ((locked[i] || (!band[i] && groups[i] === kind))) distance[i] = (locked[i] || groups[i]) === kind ? 0 : UNREACHED;
  }
  for (let pass = 0; pass < 2; pass++) {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!band[i] || locked[i]) continue;
      if (x) distance[i] = Math.min(distance[i], distance[i - 1] + across[i]);
      if (y) distance[i] = Math.min(distance[i], distance[i - w] + down[i]);
    }
    for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
      const i = y * w + x;
      if (!band[i] || locked[i]) continue;
      if (x + 1 < w) distance[i] = Math.min(distance[i], distance[i + 1] + across[i + 1]);
      if (y + 1 < h) distance[i] = Math.min(distance[i], distance[i + w] + down[i + w]);
    }
  }
  return distance;
}

function lockRoomLines(groups: Uint8Array, band: Uint8Array, locked: Uint8Array,
  w: number, h: number, lines: Line[], radius: number) {
  const at = (x: number, y: number) => {
    const u = Math.round(x), v = Math.round(y);
    return u >= 0 && u < w && v >= 0 && v < h ? v * w + u : -1;
  };
  let snapped = 0;
  for (const [x1, y1, x2, y2] of lines) {
    const dx = x2 - x1, dy = y2 - y1, length = Math.hypot(dx, dy);
    if (length < Math.max(w, h) * .105) continue;
    const nx = -dy / length, ny = dx / length;
    const left = new Uint32Array(4), right = new Uint32Array(4);
    const local = (x: number, y: number, offset: number) => groups[at(x + nx * offset, y + ny * offset)] || 0;
    let samples = 0;
    for (let t = .06; t < .95; t += .05) {
      const x = x1 + t * dx, y = y1 + t * dy;
      left[local(x, y, -radius)]++; right[local(x, y, radius)]++;
      samples++;
    }
    const dominant = (counts: Uint32Array) => [FLOOR, WALL, OTHER].reduce((best, next) => counts[next] > counts[best] ? next : best);
    const a = dominant(left), b = dominant(right);
    if (a === b || (a !== WALL && b !== WALL) || Math.min(left[a], right[b]) < samples * .82) continue;
    let changes = 0;
    for (let k = 0; k < Math.ceil(length); k++) {
      const x = x1 + k * dx / length, y = y1 + k * dy / length;
      if (local(x, y, -radius) !== a || local(x, y, radius) !== b) continue;
      for (let s = -radius * .55; s <= radius * .55; s++) {
        const i = at(x + nx * s, y + ny * s);
        if (i < 0 || !band[i] || locked[i]) continue;
        locked[i] = s < 0 ? a : b;
        changes++;
      }
    }
    if (changes) snapped++;
  }
  return snapped;
}

function protectThinDetails(photo: Uint8ClampedArray, groups: Uint8Array, locked: Uint8Array,
  hardProtection: Uint8Array, w: number, h: number) {
  const luminance = Float32Array.from(groups, (_, i) =>
    photo[i * 4] * .2126 + photo[i * 4 + 1] * .7152 + photo[i * 4 + 2] * .0722);
  const ridge = new Uint8Array(groups.length);
  const steps = [1, w, w - 1, w + 1], radius = Math.max(3, Math.round(Math.min(w, h) * .006));
  const radii = [Math.max(2, radius - 2), radius, radius + 3];
  const maxRadius = radii[2];
  for (let y = maxRadius; y < h - maxRadius; y++) for (let x = maxRadius; x < w - maxRadius; x++) {
    const index = y * w + x, center = luminance[index];
    if (center > 161) continue;
    if (steps.some(step => radii.some(scale => {
      const a = luminance[index - scale * step], b = luminance[index + scale * step];
      return Math.min(a, b) - center >= 25 && Math.abs(a - b) < 62;
    }))) ridge[index] = 1;
  }
  const queue = new Int32Array(groups.length);
  let protectedPixels = 0;
  for (let index = 0; index < ridge.length; index++) {
    if (!ridge[index]) continue;
    let end = 1, anchors = 0, stretches = 0, wallPixels = 0, toneSum = 0;
    let left = w, right = 0, top = h, bottom = 0;
    queue[0] = index;
    ridge[index] = 0;
    for (let start = 0; start < end; start++) {
      const at = queue[start], x = at % w, y = Math.floor(at / w);
      const nearObject = locked[at] === OTHER || [radius, radius * 2].some(offset =>
        (x >= offset && locked[at - offset] === OTHER) ||
        (x + offset < w && locked[at + offset] === OTHER) ||
        (y >= offset && locked[at - offset * w] === OTHER) ||
        (y + offset < h && locked[at + offset * w] === OTHER));
      anchors += Number(nearObject);
      stretches += Number(groups[at] !== OTHER);
      wallPixels += Number(groups[at] === WALL);
      toneSum += luminance[at];
      left = Math.min(left, x); right = Math.max(right, x);
      top = Math.min(top, y); bottom = Math.max(bottom, y);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const step = dy * w + dx;
        const adjacent = at + step;
        const next = ridge[adjacent] ? adjacent :
          luminance[adjacent] < luminance[at] + 25 ? at + step * 2 : adjacent;
        if (!ridge[next]) continue;
        ridge[next] = 0; queue[end++] = next;
      }
    }
    const length = Math.hypot(right - left, bottom - top);
    const width = Math.min(right - left, bottom - top);
    const attached = anchors >= Math.min(10, Math.max(3, end * .10));
    // A compact raised fitting can sit entirely on the wall with no semantic
    // seed. Require a dark, local contour with extent in both axes.
    const raisedFitting = wallPixels >= end * .92 && toneSum / end < 93 &&
      length >= 19 && length <= Math.min(w, h) * .18 && width >= 4 && end >= 19;
    // Follow narrow contrasting structure attached to an independently detected
    // object. Standalone tile joints and room shadows do not seed protection.
    if (length < 12 || end / length > radius * 2.6 || (!attached && !raisedFitting) || !stretches) continue;
    for (let i = 0; i < end; i++) {
      const at = queue[i];
      hardProtection[at] = 255;
      if (groups[at] === OTHER || locked[at]) continue;
      locked[at] = OTHER; protectedPixels++;
    }
  }
  return protectedPixels;
}

export function refineBoundaries(labels: Uint8Array, confirmedObjects: Uint8Array, objectCore: Uint8Array, risk: Uint8Array,
  sourceW: number, sourceH: number, image: Uint8ClampedArray, w: number, h: number, lines: Line[],
  contourRelease?: Uint8Array) {
  const groups = new Uint8Array(w * h), detailed = new Uint8Array(w * h), locked = new Uint8Array(w * h);
  const disputed = new Uint8Array(w * h), reconsider = new Uint8Array(w * h);
  const hardProtection = new Uint8Array(w * h), floorCandidates = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const from = Math.floor(y * sourceH / h) * sourceW + Math.floor(x * sourceW / w), i = y * w + x;
    const label = labels[from];
    detailed[i] = label;
    groups[i] = label === 3 ? FLOOR : label === 0 ? WALL : OTHER;
    reconsider[i] = contourRelease?.[from] || 0;
    if (confirmedObjects[from]) hardProtection[i] = 255;
    // A narrow disputed strip around larger objects may be floor in shadow.
    if (label === 3 || reconsider[i] || label === 37 || label === 23 || label === 10) floorCandidates[i] = 255;
    if (confirmedObjects[from] || (objectCore[from] && !reconsider[i])) locked[i] = OTHER;
    disputed[i] = risk[from];
  }
  const distance = boundaryDistance(groups, w, h);
  const radius = Math.max(6, Math.min(21, Math.round(Math.min(w, h) * .025)));
  const band = Uint8Array.from(distance, value => value < radius ? 1 : 0);
  const protectedDetails = protectThinDetails(image, groups, locked, hardProtection, w, h);
  const snappedLines = lockRoomLines(groups, band, locked, w, h, lines, radius);
  const costs = colorCosts(image, w, h);
  const floorCosts = propagate(groups, band, locked, FLOOR, costs, w, h);
  const wallCosts = propagate(groups, band, locked, WALL, costs, w, h);
  const objectCosts = propagate(groups, band, locked, OTHER, costs, w, h);
  const floor = new Uint8Array(w * h), wall = new Uint8Array(w * h), guard = new Uint8Array(w * h);
  let reassigned = 0;
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    let result = locked[i] || group;
    if (band[i] && !locked[i]) {
      // Require additional image evidence to paint a formerly protected pixel.
      const a = floorCosts[i] + (group === FLOOR ? 0 : 2);
      const b = wallCosts[i] + (group === WALL ? 0 : 2);
      const c = objectCosts[i] + (reconsider[i] ? 8 : group === OTHER || disputed[i] ? 0 : 3);
      if (Math.min(a, b, c) < UNREACHED) {
        result = c <= Math.min(a, b) + (group === OTHER ? 2 : 0) ? OTHER : a <= b ? FLOOR : WALL;
      }
    }
    if (result !== group) reassigned++;
    if (result === FLOOR) { floor[i] = 255; detailed[i] = 3; }
    else if (result === WALL) { wall[i] = 255; detailed[i] = 0; }
    else { guard[i] = 255; if (group !== OTHER) detailed[i] = 255; }
  }
  return { labels: detailed, floor, wall, guard, hardProtection, floorCandidates, reassigned, snappedLines, protectedDetails };
}

// RANSAC fits observations in depth space. Give each fit one spatially
// coherent seed region, then assign only connected wall pixels in photo space.
export function partitionWallPlanes(wall: Uint8Array, planes: Uint8Array[],
  image: Uint8ClampedArray, w: number, h: number) {
  if (planes.length < 2) return planes;
  const membership = new Uint8Array(w * h);
  for (let i = 0; i < membership.length; i++) {
    const plane = planes.findIndex(mask => mask[i] !== 0);
    if (wall[i] && plane >= 0) membership[i] = plane + 1;
  }
  const interiors = boundaryDistance(membership, w, h);
  const minimumInset = Math.max(2, Math.round(Math.min(w, h) * .007));
  const seen = new Uint8Array(w * h), queue = new Int32Array(w * h);
  const largest = Array.from({ length: planes.length + 1 }, () => new Int32Array());
  for (let i = 0; i < membership.length; i++) {
    const plane = membership[i];
    if (!plane || seen[i] || interiors[i] < minimumInset) continue;
    let end = 1;
    queue[0] = i; seen[i] = 1;
    for (let head = 0; head < end; head++) {
      const pixel = queue[head], x = pixel % w;
      for (const next of [x ? pixel - 1 : -1, x + 1 < w ? pixel + 1 : -1, pixel - w, pixel + w]) {
        if (membership[next] !== plane || seen[next] || interiors[next] < minimumInset) continue;
        queue[end++] = next; seen[next] = 1;
      }
    }
    if (end > largest[plane].length) largest[plane] = queue.slice(0, end);
  }
  const minCore = Math.max(45, wall.reduce((count, alpha) => count + Number(alpha > 0), 0) * .008);
  if (!largest.some(core => core.length >= minCore)) return planes;
  const selected = new Uint8Array(w * h);
  const distance = new Float32Array(w * h).fill(UNREACHED);
  largest.forEach((core, plane) => {
    if (core.length < minCore) return;
    for (const index of core) { selected[index] = plane; distance[index] = 0; }
  });
  const { across, down } = colorCosts(image, w, h);
  const relax = (i: number, other: number, cost: number) => {
    const candidate = distance[other] + cost;
    if (candidate < distance[i]) { distance[i] = candidate; selected[i] = selected[other]; }
  };
  for (let pass = 0; pass < 3; pass++) {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!wall[i] || !distance[i]) continue;
      if (x) relax(i, i - 1, across[i]);
      if (y) relax(i, i - w, down[i]);
    }
    for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
      const i = y * w + x;
      if (!wall[i] || !distance[i]) continue;
      if (x + 1 < w) relax(i, i + 1, across[i + 1]);
      if (y + 1 < h) relax(i, i + w, down[i + w]);
    }
  }
  const output = planes.map(() => new Uint8Array(w * h));
  // Keep a continuous architectural wall connected around an opening such as
  // a mirror while leaving disconnected regions without a reliable seed.
  const reach = Math.max(45, Math.min(w, h) * .95);
  for (let i = 0; i < selected.length; i++) {
    if (selected[i] && distance[i] <= reach) output[selected[i] - 1][i] = wall[i];
  }
  return output;
}
