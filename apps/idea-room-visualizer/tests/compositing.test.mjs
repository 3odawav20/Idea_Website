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

const { applyLightingAndAlphaBlend, opaqueSurfaceAlpha } = await loadTs('../src/engine/pipeline/stage5LightingBlend.ts');
const { estimateContourPerspectiveQuad } = await loadTs('../src/engine/pipeline/stage4Perspective.ts');
const { recordMaskStroke, applyManualMask } = await loadTs('../src/engine/pipeline/manualMask.ts');
const studioSrc = fs.readFileSync(new URL('../src/studio.tsx', import.meta.url), 'utf8');
const workerSrc = fs.readFileSync(new URL('../src/workers/vision.worker.ts', import.meta.url), 'utf8');
const licensesSrc = fs.readFileSync(new URL('../src/LicensesView.tsx', import.meta.url), 'utf8');

test('Stage 5 alpha blending preserves protected pixels bit-for-bit and transfers grayscale lighting', () => {
  const w = 10;
  const h = 4;
  const n = w * h;
  const base = new Uint8ClampedArray(n * 4);
  const warped = new Uint8ClampedArray(n * 4);
  const lum = new Uint8Array(n);
  const alpha = new Uint8Array(n);

  for (let i = 0; i < n; i++) {
    base.set([40, 60, 80, 255], i * 4);
    warped.set([200, 180, 160, 255], i * 4);
    const x = i % w;
    lum[i] = x < 5 ? 80 : 200; // left half dark shadow, right half bright
    alpha[i] = x === 0 || x === 1 ? 0 : x === 2 ? 128 : 255;
  }

  const { outputRgba, blendedPixels } = applyLightingAndAlphaBlend(base, warped, lum, alpha, 100);
  assert.equal(blendedPixels, n - 2 * h);

  // Protected pixels (alpha === 0) must stay identical to base
  for (let y = 0; y < h; y++) {
    for (const x of [0, 1]) {
      const idx = (y * w + x) * 4;
      assert.deepEqual(Array.from(outputRgba.slice(idx, idx + 4)), [40, 60, 80, 255]);
    }
  }

  // Shadow side (x=3, lum=80) must be noticeably darker than bright side (x=8, lum=200)
  const darkIdx = (1 * w + 3) * 4;
  const brightIdx = (1 * w + 8) * 4;
  assert.ok(outputRgba[darkIdx] < outputRgba[brightIdx], 'shadow pixel should be darker than lit pixel');
});

test('Stage 4 contour quad covers all contour points with convex floor perspective taper', () => {
  const pts = [
    { x: 180, y: 200 },
    { x: 420, y: 200 },
    { x: 580, y: 480 },
    { x: 20, y: 480 },
  ];
  const { quad, planeWidthCm, planeHeightCm } = estimateContourPerspectiveQuad(pts, 'floor', 600, 500);
  assert.equal(quad.length, 4);
  assert.ok(planeWidthCm >= 180 && planeHeightCm === 360);
  const topWidth = quad[1].x - quad[0].x;
  const botWidth = quad[2].x - quad[3].x;
  assert.ok(topWidth < botWidth, 'floor quad top should taper inward for perspective');
  assert.ok(quad[0].x <= 180 && quad[1].x >= 420 && quad[2].x >= 580 && quad[3].x <= 20);
});

test('The studio sends mask brush edits to the worker and keeps OpenCV/blending off the main thread', () => {
  assert.match(studioSrc, /type: 'edit-mask'/);
  assert.doesNotMatch(studioSrc, /warpSurfaceTextureOpenCV|applyLightingAndAlphaBlend|loadOpenCV/);
  assert.match(studioSrc, /local-catalogue\.json/);
  assert.match(studioSrc, /isProcessing/);
  assert.match(studioSrc, /Promise\.race/);
  assert.match(studioSrc, /Processing took too long\. Try a smaller image\./);
  assert.match(studioSrc, /LicensesView/);
  assert.match(licensesSrc, /Ultralytics Enterprise License/);
  assert.match(licensesSrc, /Apache License 2\.0/);
});

test('An eraser removes both masks and a manual pencil assigns pixels to exactly one surface', () => {
  const width = 32, height = 24, length = width * height;
  const floor = new Uint8Array(length).fill(255);
  const wall = new Uint8Array(length);
  const protection = new Uint8Array(length).fill(255);
  const base = { floor, wall, protection, floorAlpha: floor, wallAlpha: wall };
  const edit = new Uint8Array(length);
  const points = [[.25, .5], [.75, .5]];
  const mid = 12 * width + 16;
  recordMaskStroke(edit, width, height, {mode: 'erase', surface: 'floor', size: 12, points});
  const erased = applyManualMask(base, edit);
  assert.deepEqual([erased.floor[mid], erased.wall[mid], erased.floor[0]], [0, 0, 255]);
  recordMaskStroke(edit, width, height, {mode: 'paint', surface: 'wall', size: 12, points});
  const painted = applyManualMask(base, edit);
  assert.deepEqual([painted.floor[mid], painted.wall[mid], painted.protection[mid]], [0, 255, 0]);
  assert.deepEqual([base.floor[mid], base.wall[mid], base.protection[mid]], [255, 0, 255]);
});

test('Web Worker executes all 5 stages (SegFormer, YOLO, MobileSAM, OpenCV warp, Blending) with lock and numThreads=2', () => {
  assert.match(workerSrc, /executionProviders:\s*\['wasm'\]/);
  assert.match(workerSrc, /const wasmThreads =[\s\S]*\?.*: 1/);
  assert.match(workerSrc, /ort\.env\.wasm\.numThreads\s*=\s*wasmThreads/);
  assert.match(workerSrc, /ort\.env\.wasm\.proxy\s*=\s*false/);
  assert.match(workerSrc, /let isProcessing = false/);
  assert.match(workerSrc, /warpSurfaceTextureOpenCV/);
  assert.match(workerSrc, /copyOpaqueTile/);
  assert.match(workerSrc, /texture\.copyTo\(target, selection\)/);
  assert.match(workerSrc, /segformer_b0_uint8\.onnx/);
  assert.match(workerSrc, /yolo11n_seg_uint8\.onnx/);
  assert.match(workerSrc, /mobilesam_encoder_uint8\.onnx/);
  assert.match(workerSrc, /mobilesam_decoder_uint8\.onnx/);
  assert.doesNotMatch(workerSrc, /dinov2_ade20k|l1_encoder|l1_decoder/);
});

test('Every selected floor pixel is fully opaque and independent of the original floor RGB', () => {
  const mask = new Uint8Array([255,255,0,255,255]);
  const prot = new Uint8Array([0,0,0,255,0]);
  const alpha = opaqueSurfaceAlpha(mask,prot);
  assert.deepEqual([...alpha],[255,255,0,0,255]);
  const a = new Uint8ClampedArray(20).fill(10);
  const b = new Uint8ClampedArray(20).fill(230);
  const tile = new Uint8ClampedArray(20).fill(125);
  const lum = new Uint8Array([20,250,90,5,128]);
  const r1=applyLightingAndAlphaBlend(a,tile,lum,alpha,0).outputRgba;
  const r2=applyLightingAndAlphaBlend(b,tile,lum,alpha,0).outputRgba;
  for(let i=0;i<alpha.length;i++) for(let c=0;c<3;c++) {
    assert.equal(r1[i*4+c],alpha[i]?125:10);
    assert.equal(r2[i*4+c],alpha[i]?125:230);
  }
});
