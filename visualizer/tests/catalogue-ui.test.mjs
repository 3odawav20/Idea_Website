import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const root = new URL('../', import.meta.url);

test('the complete IDEA catalogue is available to the visualizer', async () => {
  const catalogue = JSON.parse(await readFile(new URL('public/local-catalogue.json', root), 'utf8'));

  assert.equal(catalogue.count, 475);
  assert.equal(catalogue.items.length, 475);
  assert.ok(catalogue.items.every((product) => product.id && product.name));
  assert.ok(catalogue.items.every((product) => Array.isArray(product.tiles) && product.tiles.length > 0));
});

test('product cards apply inside the visualizer instead of navigating away', async () => {
  const source = await readFile(new URL('src/studio.tsx', root), 'utf8');

  assert.match(source, /data-product-id=\{product\.id\}/);
  assert.match(source, /onClick=\{\(\) => void pickProduct\(product\)\}/);
  assert.match(source, /await applySurfaceMaterial\(product,\s*undefined,\s*targetSurface\)/);
  assert.doesNotMatch(source, /OfficialCatalogueFrame|<iframe|href=\{[^}]*product/i);
});

test('the right catalogue and iPhone safe-area layout remain responsive', async () => {
  const [css, html] = await Promise.all([
    readFile(new URL('src/studio.css', root), 'utf8'),
    readFile(new URL('index.html', root), 'utf8'),
  ]);

  assert.match(html, /viewport-fit=cover/);
  assert.match(css, /grid-template-columns:\s*minmax\(190px,\s*220px\).*minmax\(330px,\s*390px\)/s);
  assert.match(css, /@media \(max-width: 820px\)/);
  assert.match(css, /\.viewport\s*\{\s*order:\s*1/);
  assert.match(css, /\.material-panel\s*\{\s*order:\s*2/);
  assert.match(css, /env\(safe-area-inset-bottom\)/);
  assert.match(css, /-webkit-overflow-scrolling:\s*touch/);
  assert.match(css, /-webkit-text-size-adjust:\s*100%/);
  assert.doesNotMatch(css, /color-mix\(/);
});

test('verified mobile memory and Model Cache v3 safeguards remain intact', async () => {
  const [studio, worker] = await Promise.all([
    readFile(new URL('src/studio.tsx', root), 'utf8'),
    readFile(new URL('src/workers/vision.worker.ts', root), 'utf8'),
  ]);

  assert.match(studio, /MAX_MOBILE_PHOTO_DIM = 1280/);
  assert.match(studio, /handheld \? 512 : MAX_INFERENCE_DIM/);
  assert.match(worker, /MODEL_CACHE_NAME = 'idea-wasm-models-v3'/);
  assert.match(worker, /const mobileRuntime = \/Android\|iPhone\|iPad\|iPod\|Mobile/);
  assert.match(worker, /await value\.release\(\)/);
  assert.match(worker, /safeDisposeTensor\(embedding\)/);
});

test('catalogue tracks retain their intrinsic height and logos use the approved assets', async () => {
  const [css, studio, branding] = await Promise.all([
    readFile(new URL('src/studio.css', root), 'utf8'),
    readFile(new URL('src/studio.tsx', root), 'utf8'),
    readFile(new URL('src/brandingWordmark.ts', root), 'utf8'),
  ]);
  assert.match(css, /grid-auto-rows:\s*max-content/);
  assert.match(css, /\.catalogue \.product\s*\{\s*min-height:\s*108px\s*!important/);
  assert.match(css, /\.product-image\s*\{\s*flex:\s*0 0 auto/);
  assert.match(studio, /src=\{visualizerWordmark\}/);
  assert.match(branding, /data:image\/png;base64,/);
});
test('mobile toolbar keeps labeled actions and rhythm; wordmark shadow is light-mode only', async () => {
  const [css, studio] = await Promise.all([
    readFile(new URL('src/studio.css', root), 'utf8'),
    readFile(new URL('src/studio.tsx', root), 'utf8'),
  ]);
  assert.match(css, /--mobile-control: 44px/);
  assert.doesNotMatch(css, /\.topbar nav[^\n]+nth-of-type/);
  assert.match(css, /\.day \.wordmark\s*\{\s*filter:\s*drop-shadow\(0 1px 2px rgba\(0,0,0,/);
  assert.match(studio, /aria-pressed=\{selected === key\}/);
  assert.match(studio, /<bdi>\{currentMat\.settings\.groutMm\}<\/bdi>/);
});

test('cold mobile detection looks ahead one model without changing session creation order', async () => {
  const worker = await readFile(new URL('src/workers/vision.worker.ts', root), 'utf8');
  assert.match(worker, /mobileRuntime && !runtimeReady\s*\? prefetchModel\(STAGE1_SEMANTIC_MODEL\)/);
  assert.match(worker, /const bytes = await \(prefetchedBytes \?\? fetchModelBytes\(modelFile\)\)/);
  assert.match(worker, /await session\(rt\.segformer, STAGE1_SEMANTIC_MODEL, firstModel\);\s*firstModel = undefined;/);
  assert.match(worker, /prefetchModel\(STAGE2_ENCODER\)[\s\S]*runStage1Detection\(job\.inferenceBitmap[\s\S]*await releaseMobile\(yolo\)[\s\S]*session\(rt\.samEncoder, STAGE2_ENCODER, encoderBytes\)/);
  assert.match(worker, /prefetchModel\(STAGE2_DECODER\)[\s\S]*encodeImageSam\(job\.inferenceBitmap[\s\S]*await releaseMobile\(encoder\)[\s\S]*session\(rt\.samDecoder, STAGE2_DECODER, decoderBytes\)/);
});
