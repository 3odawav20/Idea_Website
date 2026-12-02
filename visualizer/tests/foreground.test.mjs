import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';

function loadTs(relPath) {
  const source = fs.readFileSync(new URL(relPath, import.meta.url), 'utf8');
  const js = ts.transpileModule(source.replace("'./rgbaUtil'", JSON.stringify(new URL('./rgbaUtil.ts',
    new URL(relPath, import.meta.url)).href)), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  return import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
}

const { classifyAde20kGroup, COCO_FURNITURE_CLASSES, RUG_CLASSES } = await loadTs('../src/engine/pipeline/stage1Detect.ts');
const { evaluateIouGate, MANDATORY_IOU_THRESHOLD } = await loadTs('../src/engine/pipeline/stage2RefineSam.ts');
const archDoc = fs.readFileSync(new URL('../ARCHITECTURE.md', import.meta.url), 'utf8');
const {
  morphologicalOpening,
  reflectionSafeHoleFill,
  removeIslands,
  gaussianAlphaFeather,
  runStage3Morphology,
} = await loadTs('../src/engine/pipeline/stage3Morphology.ts');

test('Stage 1 maps floor, wall, ceiling, furniture, rug (SegFormer-only), and chair classes cleanly', () => {
  assert.equal(classifyAde20kGroup(3), 'floor');
  assert.equal(classifyAde20kGroup(0), 'wall');
  assert.equal(classifyAde20kGroup(5), 'ceiling');
  assert.equal(classifyAde20kGroup(28), 'rug');
  assert.equal(classifyAde20kGroup(19), 'chair');
  assert.equal(classifyAde20kGroup(23), 'furniture'); // sofa
  assert.equal(classifyAde20kGroup(24), 'furniture'); // shelf
  assert.equal(classifyAde20kGroup(37), 'furniture'); // bathtub
  assert.ok(RUG_CLASSES.has(28));
  assert.ok(!Object.values(COCO_FURNITURE_CLASSES).includes('rug'), 'COCO-80 has no rug class');
  assert.match(archDoc, /COCO.*no.*rug/i);
});

test('Stage 2 enforces mandatory IoU >= 0.70 rejection gate', () => {
  assert.equal(MANDATORY_IOU_THRESHOLD, 0.7);
  const low = evaluateIouGate(0.69);
  assert.equal(low.accepted, false);
  assert.match(low.message, /insufficient/i);

  const exact = evaluateIouGate(0.7);
  assert.equal(exact.accepted, true);
});

test('Stage 3 morphological opening removes single-pixel edge noise and protrusions', () => {
  const w = 9;
  const h = 9;
  const mask = new Uint8Array(w * h);
  for (let y = 2; y <= 6; y++) for (let x = 2; x <= 6; x++) mask[y * w + x] = 255;
  mask[0] = 255; // isolated speckle
  mask[2 * w + 7] = 255; // 1-px protrusion
  const opened = morphologicalOpening(mask, w, h, 3);
  assert.equal(opened[0], 0);
  assert.equal(opened[2 * w + 7], 0);
  assert.equal(opened[4 * w + 4], 255);
});

test('Stage 3 hole-filling closes reflection gaps but never overwrites protected furniture', () => {
  const w = 16;
  const h = 16;
  const mask = new Uint8Array(w * h).fill(255);
  const prot = new Uint8Array(w * h);

  // Exterior border = 0 so holes are strictly interior
  for (let x = 0; x < w; x++) { mask[x] = 0; mask[(h - 1) * w + x] = 0; }
  for (let y = 0; y < h; y++) { mask[y * w] = 0; mask[y * w + w - 1] = 0; }

  // Reflection hole at (4,4) with no protected pixels
  mask[4 * w + 4] = 0;
  // Chair hole at (10..11, 10..11) marked in protectedMask
  for (let y = 10; y <= 11; y++) {
    for (let x = 10; x <= 11; x++) {
      mask[y * w + x] = 0;
      prot[y * w + x] = 255;
    }
  }

  const filled = reflectionSafeHoleFill(mask, prot, w, h);
  assert.equal(filled[4 * w + 4], 255, 'reflection gap should be filled');
  assert.equal(filled[10 * w + 10], 0, 'protected furniture must never be filled');
});

test('Stage 3 island removal deletes small isolated false positives and Gaussian feather clamps protected pixels to 0', () => {
  const w = 40;
  const h = 40;
  const mask = new Uint8Array(w * h);
  const prot = new Uint8Array(w * h);
  for (let y = 10; y < 32; y++) for (let x = 10; x < 32; x++) mask[y * w + x] = 255;
  // Tiny 4-pixel island
  mask[2 * w + 2] = 255; mask[2 * w + 3] = 255; mask[3 * w + 2] = 255; mask[3 * w + 3] = 255;
  // Protected chair leg inside floor
  for (let y = 18; y <= 24; y++) prot[y * w + 20] = 255;

  const cleaned = removeIslands(mask, w, h, 0.02);
  assert.equal(cleaned[2 * w + 2], 0, 'small island should be removed');
  assert.equal(cleaned[15 * w + 15], 255);

  const alpha = gaussianAlphaFeather(cleaned, prot, w, h, 1.5);
  for (let y = 18; y <= 24; y++) {
    assert.equal(alpha[y * w + 20], 0, 'protected leg must have zero alpha');
  }
  assert.equal(alpha[15 * w + 15], 255, 'interior surface stays opaque');
  assert.ok(alpha[10 * w + 15] > 0 && alpha[10 * w + 15] < 255, 'boundary pixel is smoothly feathered');

  const s3 = runStage3Morphology(mask, new Uint8Array(w * h), [], prot, w, h, w, h);
  assert.equal(s3.floorAlpha[20 * w + 20], 0);
});

test('final refinement cannot paint a protected fixture or cross floor/wall ownership', () => {
  const w = 80, h = 60, n = w * h;
  const floor = new Uint8Array(n), wall = new Uint8Array(n), prot = new Uint8Array(n);
  const rgba = new Uint8ClampedArray(n * 4).fill(180);
  for (let y=0; y<h; y++) for (let x=0; x<w; x++) {
    const i=y*w+x;
    if (y<30) wall[i]=255; else floor[i]=255;
    if (x===40 || (x>=12 && x<=22 && y>=10 && y<=20)) prot[i]=255;
    rgba[i*4+3]=255;
  }
  const result=runStage3Morphology(floor,wall,[wall],prot,w,h,w,h,undefined,rgba);
  for(let i=0;i<n;i++) {
    assert.ok(!(result.floorAlpha[i] && result.wallAlpha[i]),'exclusive surfaces');
    if(prot[i]) {
      assert.equal(result.floorAlpha[i],0);
      assert.equal(result.wallAlpha[i],0);
      for(const m of result.wallComponentsAlpha) assert.equal(m[i],0);
    }
  }
});
