import type { OpenCVApi } from './stage4Perspective';

type Candidate = { from: number; to: number; score: number };

export function alignFloorWallJoin(cv: OpenCVApi, rgba: Uint8ClampedArray, width: number, height: number,
  wall: Uint8Array, floor: Uint8Array, protection: Uint8Array) {
  const started = performance.now();
  const source = new cv.Mat(height, width, cv.CV_8UC4);
  const gray = new cv.Mat(), work = new cv.Mat(), edges = new cv.Mat(), lines = new cv.Mat();
  let wallToFloor = 0, floorToWall = 0;
  try {
    source.data.set(rgba);
    cv.cvtColor(source, gray, cv.COLOR_RGBA2GRAY);
    const scale = Math.min(1, 1050 / Math.max(width, height));
    const workWidth = Math.round(width * scale), workHeight = Math.round(height * scale);
    cv.resize(gray, work, new cv.Size(workWidth, workHeight), 0, 0, cv.INTER_AREA);
    cv.GaussianBlur(work, work, new cv.Size(5, 5), 0, 0, cv.BORDER_DEFAULT);
    cv.Canny(work, edges, 9, 24);

    // Restrict line fitting to a narrow band of actual wall-to-floor transitions.
    // A floor joint, fixture or shadow wholly inside one mask cannot seed a line.
    const band = Math.max(3, Math.min(18, Math.round(height * .020)));
    const joins: number[][] = Array.from({ length: width }, () => []);
    const edgeBand = new Uint8Array(workWidth * workHeight);
    for (let y = 2; y < height - 1; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        if (!floor[i] || !floor[i + width] || !wall[i - width] ||
            !wall[i - 2 * width] || protection[i] || protection[i - width]) continue;
        joins[x].push(y);
        const wx = Math.floor(x * workWidth / width);
        const low = Math.floor(Math.max(0, y - band) * workHeight / height);
        const high = Math.floor(Math.min(height - 1, y + band) * workHeight / height);
        for (let wy = low; wy <= high; wy++) edgeBand[wy * workWidth + wx] = 1;
      }
    }
    const edgePixels = edges.data;
    for (let i = 0; i < edgeBand.length; i++) if (!edgeBand[i]) edgePixels[i] = 0;

    const minimumLength = Math.max(18, Math.round(workWidth * .045));
    cv.HoughLinesP(edges, lines, 1, Math.PI / 180, 20, minimumLength, 6);
    const minimumSpan = Math.max(18, Math.round(width * .045));
    const winners: (Candidate | undefined)[] = Array(width);
    const data = lines.data32S;
    const fittedEdges = edges.data;
    for (let i = 0; i + 3 < data.length; i += 4) {
      let x0 = data[i], y0 = data[i + 1], x1 = data[i + 2], y1 = data[i + 3];
      if (x0 > x1) {
        [x0, x1] = [x1, x0];
        [y0, y1] = [y1, y0];
      }
      if (x1 - x0 < minimumLength * .8 || Math.abs(y1 - y0) > 1.3 * (x1 - x0)) continue;
      const start = Math.ceil(x0 * width / workWidth);
      const end = Math.min(width - 1, Math.floor(x1 * width / workWidth));
      const span = end - start + 1;
      const slope = (y1 - y0) / (x1 - x0);
      const columns: { x: number; from: number; to: number }[] = [];
      let shift = 0, supportedByPhoto = 0;
      for (let x = start; x <= end; x++) {
        const workX = x * workWidth / width;
        const workY = y0 + (workX - x0) * slope;
        const to = Math.round(workY * height / workHeight);
        let distance = band + 1, from = -1;
        for (const y of joins[x]) {
          const difference = Math.abs(y - to);
          if (difference >= distance) continue;
          distance = difference;
          from = y;
        }
        if (from < 0) continue;
        columns.push({ x, from, to });
        shift += distance;
        const pixel = Math.round(workY) * workWidth + Math.round(workX);
        if (fittedEdges[pixel - workWidth] || fittedEdges[pixel] || fittedEdges[pixel + workWidth]) {
          supportedByPhoto++;
        }
      }
      const coverage = columns.length / span;
      if (columns.length < minimumSpan || coverage < .72 || supportedByPhoto / columns.length < .55) continue;
      const score = coverage + Math.min(.3, span / width) - shift / columns.length / (4 * band);
      for (const { x, from, to } of columns) {
        const previous = winners[x];
        if (!previous || score > previous.score) winners[x] = { from, to, score };
      }
    }

    for (let x = 0; x < width; x++) {
      const winner = winners[x];
      if (!winner || winner.from === winner.to) continue;
      const { from, to } = winner;
      const first = Math.min(from, to), last = Math.max(from, to);
      const sourceMask = to < from ? wall : floor;
      const targetMask = to < from ? floor : wall;
      let clear = true;
      for (let y = first; y < last; y++) {
        const i = y * width + x;
        if (!sourceMask[i] || protection[i]) { clear = false; break; }
      }
      if (!clear) continue;
      for (let y = first; y < last; y++) {
        const i = y * width + x;
        sourceMask[i] = 0;
        targetMask[i] = 255;
      }
      if (to < from) wallToFloor += last - first;
      else floorToWall += last - first;
    }
  } finally {
    source.delete();
    gray.delete();
    work.delete();
    edges.delete();
    lines.delete();
  }
  return { wallToFloor, floorToWall, ms: Math.round(performance.now() - started) };
}
