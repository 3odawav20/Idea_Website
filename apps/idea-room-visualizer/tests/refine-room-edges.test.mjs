import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const source = readFileSync(new URL('../src/engine/pipeline/refineRoomEdges.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
});
const { refineRoomEdges, restoreVisibleFloorBorder } =
  await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));

function fixture(w, h, paint) {
  const floor = new Uint8Array(w * h), wall = new Uint8Array(w * h);
  const foreground = new Uint8Array(w * h), hard = new Uint8Array(w * h);
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x, pixel = paint(x, y);
      floor[i] = pixel.floor ? 255 : 0;
      wall[i] = pixel.wall ? 255 : 0;
      foreground[i] = pixel.foreground ? 255 : 0;
      hard[i] = pixel.hard ? 255 : 0;
      rgba.set([pixel.light, pixel.light, pixel.light, 255], i * 4);
    }
  }
  return { rgba, floor, wall, foreground, hard };
}

test('cabinet contact follows an image edge and preserves the visible floor below it', () => {
  const w = 160, h = 140, i = (x, y) => y * w + x;
  const { rgba, floor, wall, foreground, hard } = fixture(w, h, (x, y) => {
    const cabinet = x >= 13 && x < 65;
    return {
      floor: y >= 81,
      foreground: cabinet && y >= 54 && y < 81,
      light: cabinet && y >= 54 && y < 86 ? 83 : 171,
    };
  });
  const report = refineRoomEdges(rgba, floor, wall, foreground, w, h, w, h,
    { cabinets: [{ box: [13, 54, 65, 83] }], sinks: [] }, hard);
  assert.ok(report.cabinetPixels > 0);
  assert.equal(floor[i(42, 83)], 0);
  assert.equal(floor[i(42, 92)], 255);
  assert.equal(floor[i(95, 83)], 255);
  assert.equal(floor[i(42, h - 1)], 255);
});

test('floor border repair stops at foreground and keeps a missing floor unselected', () => {
  const w = 80, h = 60;
  const { floor, wall, foreground } = fixture(w, h, (x, y) => ({
    floor: x > 7 && x < 60 && y > 39 && y < h - 2,
    foreground: y >= h - 2 && x === 25,
    light: 120,
  }));
  assert.ok(restoreVisibleFloorBorder(floor, wall, foreground, w, h) > 0);
  assert.equal(floor[(h - 1) * w + 24], 255);
  assert.equal(floor[(h - 1) * w + 25], 0);
  assert.equal(floor[(h - 1) * w + 70], 0);
});

test('enclosed holes recover continuous wall material and keep a protected opening', () => {
  const w = 96, h = 72;
  const { rgba, floor, wall, foreground, hard } = fixture(w, h, (x, y) => {
    const gap = x >= 19 && x < 30 && y >= 20 && y < 29;
    const opening = x >= 55 && x < 62 && y >= 30 && y < 43;
    return {
      wall: !gap && !opening,
      foreground: gap || opening,
      hard: opening,
      light: opening ? 101 : 159,
    };
  });
  const report = refineRoomEdges(rgba, floor, wall, foreground, w, h, w, h, { cabinets: [], sinks: [] }, hard);
  assert.equal(report.wallHoles, 99);
  assert.equal(wall[24 * w + 23], 255);
  assert.equal(wall[36 * w + 58], 0);
  assert.equal(foreground[36 * w + 58], 255);
});

test('wall repair keeps dark hardware with a wall-colored edge', () => {
  const w = 120, h = 88;
  const { rgba, floor, wall, foreground, hard } = fixture(w, h, (x, y) => {
    const object = x >= 32 && x < 57 && y >= 28 && y < 43;
    const core = x >= 33 && x < 56 && y >= 29 && y < 42;
    return { wall: !object, foreground: object, light: core ? 86 : 151 };
  });
  const report = refineRoomEdges(rgba, floor, wall, foreground, w, h, w, h, { cabinets: [], sinks: [] }, hard);
  assert.equal(report.wallHoles, 0);
  assert.equal(wall[34 * w + 45], 0);
  assert.equal(foreground[34 * w + 45], 255);
});
