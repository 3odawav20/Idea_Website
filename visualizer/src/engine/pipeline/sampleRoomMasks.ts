// Built-in pictures are immutable, known compositions. The guides below were
// traced against their vetted source pixels; uploaded photos must never use them.
type Point = readonly [number, number];
type Polygon = readonly Point[];
type Region = { outer: Polygon; cutouts?: readonly Polygon[] };
type Guide = {
  width: number;
  height: number;
  floors: readonly Region[];
  walls: readonly Region[];
};

const asEllipse = (x: number, y: number, rx: number, ry: number): Polygon =>
  Array.from({ length: 96 }, (_, i) => {
    const a = (2 * Math.PI * i) / 96;
    return [x + Math.cos(a) * rx, y + Math.sin(a) * ry] as const;
  });

const guides = {
  bathroom: {
    width: 750,
    height: 422,
    floors: [
      { outer: [[14, 422], [81, 375], [105, 351], [212, 288], [284, 288], [376, 289],
        [394, 299], [524, 300], [540, 294], [550, 287], [583, 287], [623, 311],
        [680, 312], [750, 366], [750, 422]], cutouts: [
          [[548, 278], [571, 277], [576, 295], [567, 304], [550, 304]],
        ] },
      { outer: [[659, 282], [700, 285], [721, 293], [721, 337], [682, 309], [658, 309]] },
    ],
    walls: [
      // Left wall; mirror, vanity and plant stay as photographed.
      { outer: [[0, 0], [117, 0], [170, 43], [170, 216], [145, 212], [120, 217],
        [89, 219], [62, 225], [61, 246], [37, 247], [19, 254], [0, 260]],
        cutouts: [
          [[21, 0], [38, 0], [68, 21], [117, 58], [145, 83], [149, 160], [146, 185],
            [135, 188], [38, 184], [25, 179], [17, 164], [15, 130], [16, 35]],
          [[95, 177], [114, 144], [147, 140], [169, 146], [174, 198], [172, 222],
            [145, 224], [131, 215], [104, 207]], [[60, 194], [105, 194], [114, 209], [110, 216], [63, 214]],
        ] },
      // Central wall; protect niche, bath and visible plumbing.
      { outer: [[285, 48], [579, 48], [579, 284], [551, 285], [557, 267], [556, 212],
        [541, 232], [381, 231], [362, 236], [361, 261], [372, 285], [285, 285]],
        cutouts: [
          [[375, 159], [489, 159], [489, 207], [375, 207]],
          [[530, 177], [553, 177], [570, 197], [575, 200], [581, 283], [568, 297],
            [548, 297], [553, 210], [551, 194], [532, 194]],
        ] },
      // Right-facing wall stops at the arched opening and shower step.
      { outer: [[582, 48], [639, 0], [750, 0], [750, 362], [723, 342], [723, 48],
        [719, 27], [708, 10], [696, 8], [681, 12], [653, 30], [642, 46], [636, 65],
        [633, 84], [633, 308], [623, 308], [582, 284]] },
      // Interior shower wall, excluding rain head and handset.
      { outer: [[659, 80], [682, 66], [720, 47], [720, 289], [700, 282], [658, 278]],
        cutouts: [
          [[660, 86], [686, 85], [694, 93], [688, 99], [660, 99]],
          [[699, 148], [712, 148], [713, 271], [699, 275], [695, 259], [698, 221]],
        ] },
    ],
  },
  livingRoom: {
    width: 750,
    height: 491,
    floors: [
      // Separate foreground, under-table notch, sofa outline and thin cabinet legs.
      { outer: [[0, 239], [29, 219], [68, 181], [88, 153], [121, 146], [153, 136],
        [197, 159], [200, 172], [233, 180], [252, 177], [267, 177], [271, 199],
        [276, 198], [278, 176], [300, 161], [323, 136], [342, 140], [344, 152],
        [353, 164], [371, 171], [390, 172], [407, 168], [418, 155], [418, 135],
        [438, 126], [457, 109], [471, 93], [557, 116], [583, 105], [585, 115],
        [591, 115], [590, 99], [611, 106], [644, 120], [647, 131], [652, 132],
        [653, 123], [702, 142], [707, 148], [713, 148], [716, 137], [728, 142],
        [727, 162], [749, 172], [750, 491], [0, 491]] },
    ],
    // There isn't an exposed architectural wall on this tight floor crop.
    walls: [],
  },
  marbleVanity: {
    width: 750,
    height: 569,
    floors: [
      { outer: [[0, 538], [35, 538], [36, 548], [56, 555], [90, 557], [117, 553],
        [131, 546], [133, 533], [151, 535], [155, 541], [169, 541], [173, 536],
        [646, 536], [663, 551], [750, 551], [750, 569], [0, 569]] },
    ],
    walls: [
      { outer: [[0, 26], [645, 26], [645, 532], [132, 532], [134, 395], [35, 392], [34, 534], [0, 534]],
        cutouts: [
          asEllipse(102, 239, 175, 172),
          // Basin, foreground faucet, pendants and fixtures interrupt the wall.
          [[0, 352], [39, 348], [132, 350], [134, 553], [36, 558], [35, 400], [0, 397]],
          [[149, 535], [149, 391], [149, 372], [145, 365], [148, 352], [153, 347],
            [151, 326], [145, 313], [129, 307], [112, 312], [100, 323], [91, 336],
            [79, 341], [78, 331], [84, 315], [98, 303], [119, 289], [142, 285],
            [165, 296], [178, 313], [183, 332], [183, 346], [194, 352], [194, 369],
            [179, 379], [174, 389], [173, 537]],
          [[245, 115], [254, 98], [267, 95], [283, 99], [295, 113], [294, 130],
            [288, 142], [278, 148], [276, 168], [267, 172], [259, 165], [257, 148],
            [248, 138]],
          [[283, 164], [292, 149], [308, 144], [322, 149], [331, 166], [330, 183],
            [319, 193], [316, 210], [308, 217], [300, 215], [294, 205], [293, 194],
            [284, 184]],
          [[0, 22], [22, 22], [34, 44], [28, 51], [17, 49], [5, 33]],
          [[181, 22], [201, 22], [214, 34], [215, 46], [202, 50], [183, 37]],
          [[366, 22], [388, 22], [390, 37], [386, 48], [373, 48], [367, 39]],
          [[543, 22], [568, 22], [576, 39], [570, 49], [557, 48], [545, 36]],
        ] },
    ],
  },
} as const satisfies Record<string, Guide>;

export type SampleRoomId = keyof typeof guides;

const fixturePaths: ReadonlyMap<string, SampleRoomId> = new Map([
  ['/rooms/location test .png', 'bathroom'],
  ['/rooms/catalogue-acacia-floor-room.jpg', 'livingRoom'],
  ['/rooms/catalogue-acacia-grey-room.jpg', 'marbleVanity'],
]);

export function sampleRoomIdFromAssetPath(path: string): SampleRoomId | undefined {
  return fixturePaths.get(path);
}

export interface SampleRoomMasks {
  floor: Uint8Array;
  wall: Uint8Array;
  wallPlanes: Uint8Array[];
  protected: Uint8Array;
}

// Scan a polygon by pixel centre. Fill only alternating spans so both convex
// and concave traces stay correct, even when output resolution differs.
function rasterize(
  out: Uint8Array, width: number, height: number, polygon: Polygon,
  guide: Guide, value: number,
) {
  const scaleX = width / guide.width;
  const scaleY = height / guide.height;
  const edges = polygon.flatMap(([x1, y1], i) => {
    const [x2, y2] = polygon[(i + 1) % polygon.length];
    return y1 === y2 ? [] : [{ x1, y1, low: Math.min(y1, y2), high: Math.max(y1, y2), slope: (x2 - x1) / (y2 - y1) }];
  });
  const crossings: number[] = [];
  for (let y = 0; y < height; y++) {
    const py = (y + 0.5) / scaleY;
    crossings.length = 0;
    for (const edge of edges) {
      if (py >= edge.low && py < edge.high) crossings.push(edge.x1 + (py - edge.y1) * edge.slope);
    }
    crossings.sort((a, b) => a - b);
    for (let j = 0; j + 1 < crossings.length; j += 2) {
      const from = Math.min(width, Math.max(0, Math.ceil(crossings[j] * scaleX - 0.5)));
      const to = Math.min(width, Math.max(0, Math.ceil(crossings[j + 1] * scaleX - 0.5)));
      if (to > from) out.fill(value, y * width + from, y * width + to);
    }
  }
}

export function createSampleRoomMasks(
  id: SampleRoomId, width: number, height: number,
): SampleRoomMasks | undefined {
  if (!Object.hasOwn(guides, id) || !Number.isInteger(width) || !Number.isInteger(height) ||
      width < 1 || height < 1 || width * height > 2_000_000) return undefined;
  const guide: Guide = guides[id];
  // Reject changed asset aspect ratios/crops, allowing less than a pixel of
  // incidental resampling on either axis.
  if (Math.abs(width / guide.width - height / guide.height) * Math.min(guide.width, guide.height) > 1.5) return undefined;

  const floor = new Uint8Array(width * height);
  const wall = new Uint8Array(width * height);
  const protectedPixels = new Uint8Array(width * height).fill(255);
  function regionInto(out: Uint8Array, region: Region) {
    rasterize(out, width, height, region.outer, guide, 255);
    for (const cutout of region.cutouts ?? []) rasterize(out, width, height, cutout, guide, 0);
  }
  for (const area of guide.floors) regionInto(floor, area);
  const wallPlanes = guide.walls.map((area) => {
    const plane = new Uint8Array(width * height);
    regionInto(plane, area);
    for (let i = 0; i < plane.length; i++) {
      if (floor[i] || wall[i]) plane[i] = 0;
      if (plane[i]) wall[i] = 255;
    }
    return plane;
  });
  for (let i = 0; i < protectedPixels.length; i++) {
    if (floor[i] || wall[i]) protectedPixels[i] = 0;
  }
  return { floor, wall, wallPlanes, protected: protectedPixels };
}
