import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = fs.readFileSync(new URL('../src/engine/pipeline/sampleRoomMasks.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText;
const { createSampleRoomMasks, sampleRoomIdFromAssetPath } = await import(
  'data:text/javascript;base64,' + Buffer.from(compiled).toString('base64')
);

const locations = [
  ['/rooms/location test .png', 'bathroom'],
  ['/rooms/catalogue-acacia-floor-room.jpg', 'livingRoom'],
  ['/rooms/catalogue-acacia-grey-room.jpg', 'marbleVanity'],
];
const rooms = [
  { id: 'bathroom', w: 750, h: 422, floors: [[330, 355], [619, 383]], walls: [[334, 134], [608, 184]],
    protectedPoints: [[402, 18], [241, 152], [416, 250], [40, 310], [125, 123], [421, 181], [557, 214]] },
  { id: 'livingRoom', w: 750, h: 491, floors: [[399, 312], [65, 325], [606, 174], [248, 205]], walls: [],
    protectedPoints: [[110, 66], [140, 120], [382, 89], [380, 155], [710, 40], [636, 92], [274, 190]] },
  { id: 'marbleVanity', w: 750, h: 569, floors: [[375, 551], [681, 560]], walls: [[380, 116], [505, 317], [574, 475]],
    protectedPoints: [[440, 11], [93, 175], [86, 444], [166, 477], [271, 122], [305, 174], [678, 290]] },
];

test('guide IDs only match exact built-in room paths', () => {
  for (const [path, id] of locations) assert.equal(sampleRoomIdFromAssetPath(path), id);
  for (const alternate of [
    'blob:https://idea-dh.com/a1b3', 'data:image/png,xyz', 'https://not-idea.test/rooms/location test .png',
    '/rooms/location%20test%20.png', '/rooms/location test .png?custom', '/rooms/room-user.jpg',
  ]) assert.equal(sampleRoomIdFromAssetPath(alternate), undefined);
});

test('invalid or unexpectedly cropped assets never receive guides', () => {
  assert.equal(createSampleRoomMasks('toString', 750, 491), undefined);
  assert.equal(createSampleRoomMasks('livingRoom', 750, 420), undefined);
  assert.equal(createSampleRoomMasks('livingRoom', 0, 0), undefined);
  assert.equal(createSampleRoomMasks('livingRoom', 7500, 4910), undefined);
});

for (const { id, w, h, floors, walls, protectedPoints } of rooms) {
  test(`${id}: same intended surfaces and protected details on mobile and desktop`, () => {
    for (const width of [512, 1024]) {
      const height = Math.round((width * h) / w);
      const masks = createSampleRoomMasks(id, width, height);
      assert.ok(masks);
      const offset = ([x, y]) => Math.floor(y * height / h) * width + Math.floor(x * width / w);
      for (const pt of floors) assert.equal(masks.floor[offset(pt)], 255, `floor ${pt}`);
      for (const pt of walls) assert.equal(masks.wall[offset(pt)], 255, `wall ${pt}`);
      for (const pt of protectedPoints) assert.equal(masks.protected[offset(pt)], 255, `fixture ${pt}`);
      if (!walls.length) {
        assert.equal(masks.wall.some(Boolean), false, 'no architectural wall visible');
        assert.equal(masks.wallPlanes.length, 0);
      }
      // Every pixel has exactly one classification. Wall planes are also disjoint.
      let failures = 0;
      for (let i = 0; i < width * height; i++) {
        const componentCount = masks.wallPlanes.reduce((n, plane) => n + Number(Boolean(plane[i])), 0);
        if (componentCount !== Number(Boolean(masks.wall[i])) ||
            masks.floor[i] + masks.wall[i] + masks.protected[i] !== 255) failures++;
      }
      assert.equal(failures, 0);
    }
  });
}
