import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import ts from 'typescript';

const source = readFileSync(new URL('../src/workers/modelAssetLoader.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
});
const { createModelAssetLoader, modelAssetSpecs } =
  await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));

const modelUrl = 'https://example.test/ai-room-visualizer/models/fixture.onnx';
const fixtureBytes = Uint8Array.from([8, 3, 5, 7, 12]);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const spec = { size_bytes: fixtureBytes.length, sha256: sha256(fixtureBytes) };
const binary = (bytes = fixtureBytes) => new Response(bytes, {
  headers: { 'content-type': 'application/octet-stream' },
});

test('worker specs always match the public model manifest', () => {
  const { models } = JSON.parse(
    readFileSync(new URL('../public/models/manifest.json', import.meta.url), 'utf8'),
  );
  assert.deepEqual(modelAssetSpecs, Object.fromEntries(
    models.map(({ file, size_bytes, sha256 }) => [file, { size_bytes, sha256 }]),
  ));
});

test('coalesces requests and retries a transient response once with HTTP cache reload', async () => {
  const attempts = [];
  const load = createModelAssetLoader({
    retryDelayMs: 0,
    fetchResponse: async (url, init) => {
      attempts.push([new URL(url).searchParams.get('v'), init.cache]);
      return attempts.length === 1 ? new Response('', { status: 503 }) : binary();
    },
  });
  const first = load(modelUrl, spec);
  const second = load(modelUrl, spec);
  assert.equal(first, second);
  assert.deepEqual(await first, fixtureBytes);
  assert.deepEqual(attempts, [
    [spec.sha256.slice(0, 16), 'default'],
    [spec.sha256.slice(0, 16), 'reload'],
  ]);
});

test('aborts a stalled body before retrying and accepts the fresh response', async () => {
  let count = 0;
  let aborted = false;
  const load = createModelAssetLoader({
    retryDelayMs: 0,
    attemptTimeoutMs: 15,
    fetchResponse: async (_url, { signal }) => {
      if (++count > 1) return binary();
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(Uint8Array.of(fixtureBytes[0]));
          signal.addEventListener('abort', () => {
            aborted = true;
            controller.error(signal.reason);
          }, { once: true });
        },
      }));
    },
  });
  assert.deepEqual(await load(modelUrl, spec), fixtureBytes);
  assert.equal(aborted, true);
  assert.equal(count, 2);
});

test('cuts off an oversized response at the manifest byte limit, then recovers', async () => {
  let canceled = false;
  let count = 0;
  const load = createModelAssetLoader({
    retryDelayMs: 0,
    fetchResponse: async () => {
      if (++count > 1) return binary();
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(Uint8Array.of(8, 1, 2, 3, 4, 5)); },
        cancel() { canceled = true; },
      }));
    },
  });
  assert.deepEqual(await load(modelUrl, spec), fixtureBytes);
  assert.equal(canceled, true);
});

test('allows the user to retry later after failure without retrying a 404 inside the load', async () => {
  let count = 0;
  const load = createModelAssetLoader({
    retryDelayMs: 0,
    fetchResponse: async () => ++count === 1 ? new Response('', { status: 404 }) : binary(),
  });
  await assert.rejects(load(modelUrl, spec), /HTTP 404/);
  assert.equal(count, 1);
  assert.deepEqual(await load(modelUrl, spec), fixtureBytes);
});

test('keeps matching cached bytes from before the upgrade with no repeated network transfer', async () => {
  let requests = 0;
  const load = createModelAssetLoader({
    openCache: async () => ({ match: async () => binary() }),
    digest: async (bytes) => sha256(bytes),
    fetchResponse: async () => { requests++; return binary(); },
  });
  assert.deepEqual(await load(modelUrl, spec), fixtureBytes);
  assert.equal(requests, 0);
});

test('refreshes stale cached bytes with the same length, avoids waiting for disk, and reuses a warm cache', async () => {
  let cacheValue = binary(Uint8Array.from([8, 7, 7, 7, 7]));
  let requests = 0;
  let deletes = 0;
  let puts = 0;
  let resolvePut;
  let finishPut;
  const putStarted = new Promise((resolve) => { resolvePut = resolve; });
  const cache = {
    match: async () => cacheValue?.clone(),
    delete: async () => { deletes++; cacheValue = undefined; return true; },
    put: async (_url, response) => {
      puts++;
      await new Promise((resolve) => { finishPut = resolve; resolvePut(); });
      cacheValue = response;
    },
  };
  const firstVisit = createModelAssetLoader({
    openCache: async () => cache,
    digest: async (bytes) => sha256(bytes),
    fetchResponse: async () => { requests++; return binary(); },
  });
  const bytes = await firstVisit(modelUrl, spec);
  await putStarted;
  assert.equal(deletes, 1);
  assert.equal(puts, 1);
  assert.deepEqual(bytes, fixtureBytes, 'inference can begin while CacheStorage put is pending');
  finishPut();
  await new Promise((resolve) => setImmediate(resolve));
  const nextVisit = createModelAssetLoader({
    openCache: async () => cache,
    fetchResponse: async () => { requests++; return binary(); },
  });
  assert.deepEqual(await nextVisit(modelUrl, spec), fixtureBytes);
  assert.equal(requests, 1);
});

test('cache storage denial cannot prevent first load', async () => {
  const load = createModelAssetLoader({
    openCache: async () => { throw new Error('CacheStorage unavailable'); },
    fetchResponse: async () => binary(),
  });
  assert.deepEqual(await load(modelUrl, spec), fixtureBytes);
});

test('detects a same-length corrupted network file that otherwise passes the header check', async () => {
  let requests = 0;
  const load = createModelAssetLoader({
    retryDelayMs: 0,
    digest: async (bytes) => sha256(bytes),
    fetchResponse: async () => {
      requests++;
      return binary(Uint8Array.from([8, 7, 7, 7, 7]));
    },
  });
  await assert.rejects(load(modelUrl, spec), /MODEL_ASSET_LOAD_FAILED:.*checksum/);
  assert.equal(requests, 2);
});
