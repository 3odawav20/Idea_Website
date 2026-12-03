import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("storefront uses approved imports without the retired overrides route", async () => {
  const store = await readFile(new URL("../src/app/store/store.tsx", import.meta.url), "utf8");
  assert.match(store, /ART_CERAMIC_PRODUCTS/);
  assert.match(store, /fetchAbaElMozahemProducts\(\)/);
  assert.match(store, /filter\(\(product\) => product\.approved\)/);
  assert.doesNotMatch(store, /\/api\/catalogue\/overrides/);
});
