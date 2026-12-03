import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';

const bundle = new URL('../visualizer/dist/', import.meta.url);

test('the checked-in cPanel visualizer entrypoints and worker all exist', () => {
  const html = readFileSync(new URL('index.html', bundle), 'utf8');
  const references = [...html.matchAll(/(?:href|src)="\/ai-room-visualizer\/(assets\/[\w.-]+\.(?:css|js))"/g)]
    .map((match) => match[1]);
  assert.ok(references.some((file) => /^assets\/shared-header-.+\.css$/.test(file)), 'missing shared header styles');
  assert.ok(references.some((file) => /^assets\/shared-header-.+\.js$/.test(file)), 'missing shared header script');
  assert.ok(references.some((file) => /^assets\/index-.+\.css$/.test(file)), 'missing visualizer styles');
  const main = references.find((file) => /^assets\/index-.+\.js$/.test(file));
  assert.ok(main, 'missing visualizer entry script');
  for (const file of references) assert.ok(statSync(new URL(file, bundle)).size > 0, file);
  const script = readFileSync(new URL(main, bundle), 'utf8');
  const worker = script.match(/assets\/vision\.worker-[\w-]+\.js/)?.[0];
  assert.ok(worker, 'missing vision worker reference');
  assert.ok(statSync(new URL(worker, bundle)).size > 0, worker);
});
