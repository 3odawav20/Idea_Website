export interface ModelAssetSpec {
  size_bytes: number;
  sha256: string;
}

// Kept in sync with public/models/manifest.json by the loader contract test.
export const modelAssetSpecs: Readonly<Record<string, ModelAssetSpec>> = {
  'segformer_b0_uint8.onnx': {
    size_bytes: 4159098,
    sha256: '4348c9a8a9131e2655ee96134c74aa7ff612e0aeaf8236184b17fcc9f5fdb636',
  },
  'yolo11n_seg_uint8.onnx': {
    size_bytes: 3274416,
    sha256: '361853f8c8e6d8154109b701f0c8764097390c6224a92e0e4ce9e65accf0d61c',
  },
  'mobilesam_encoder_uint8.onnx': {
    size_bytes: 11098270,
    sha256: '857a3cf7856f434a63613c21796971a5da39ef3f2cb4c8926fcc09b895ecaac7',
  },
  'mobilesam_decoder_uint8.onnx': {
    size_bytes: 4648761,
    sha256: '5e3cc7da62e6197b107852a66b00e903c71b3647b83cf46c4131c68c4407cea8',
  },
};

interface ModelAssetLoaderOptions {
  fetchResponse: typeof fetch;
  openCache?: () => Promise<Cache>;
  digest?: (bytes: Uint8Array<ArrayBuffer>) => Promise<string>;
  attemptTimeoutMs?: number;
  retryDelayMs?: number;
}

const VERSION_HEADER = 'x-idea-model-sha256';

class ModelAssetError extends Error {
  constructor(message: string, readonly canRetry: boolean) {
    super(message);
  }
}

async function readExpectedBytes(
  response: Response,
  spec: ModelAssetSpec,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.ok) {
    const status = response.status;
    void response.body?.cancel().catch(() => {});
    throw new ModelAssetError(`Model download returned HTTP ${status}`,
      status === 408 || status === 425 || status === 429 || status >= 500);
  }
  if (/text\/html|application\/json/i.test(response.headers.get('content-type') || '')) {
    void response.body?.cancel().catch(() => {});
    throw new ModelAssetError('Model request returned a web page instead of model data', true);
  }

  // Preallocate exactly the manifest size instead of buffering arbitrary responses
  // or cloning a network stream whose second branch can queue the entire file.
  const reader = response.body?.getReader();
  if (!reader) throw new ModelAssetError('Model response had no data stream', true);
  const bytes = new Uint8Array(spec.size_bytes);
  let offset = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength === 0) continue;
      if (offset + value.byteLength > bytes.byteLength || (offset === 0 && value[0] !== 8)) {
        void reader.cancel().catch(() => {});
        throw new ModelAssetError('Model response did not match the expected binary', true);
      }
      bytes.set(value, offset);
      offset += value.byteLength;
    }
    if (offset !== bytes.byteLength || bytes[0] !== 8) {
      throw new ModelAssetError('Model download was incomplete or invalid', true);
    }
    return bytes;
  } finally {
    reader.releaseLock();
  }
}

/** One download per asset in this worker; CacheStorage is optional and never
 * blocks inference on writes. A single write caps transient copies on mobile. */
export function createModelAssetLoader(options: ModelAssetLoaderOptions) {
  const current = new Map<string, Promise<Uint8Array<ArrayBuffer>>>();
  let cachePromise: Promise<Cache | undefined> | undefined;
  let writing = false;
  const timeoutMs = options.attemptTimeoutMs ?? 90_000;

  function getCache() {
    if (!cachePromise) {
      cachePromise = Promise.resolve().then(() => options.openCache?.()).catch(() => undefined);
    }
    return cachePromise;
  }

  async function readFromNetwork(url: string, spec: ModelAssetSpec, reload: boolean) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await options.fetchResponse(url, {
        cache: reload ? 'reload' : 'default',
        signal: controller.signal,
      });
      const bytes = await readExpectedBytes(response, spec);
      if (options.digest && await options.digest(bytes) !== spec.sha256) {
        throw new ModelAssetError('Model data did not match its manifest checksum', true);
      }
      return bytes;
    } finally {
      clearTimeout(timer);
    }
  }

  function save(cache: Cache, url: string, spec: ModelAssetSpec, bytes: Uint8Array<ArrayBuffer>) {
    if (writing) return;
    writing = true;
    // CacheStorage is optional (for example Safari private mode or quota limits).
    // Do not put a disk write on the path to the first inference.
    void Promise.resolve().then(() => cache.put(url, new Response(bytes, {
      headers: { 'content-type': 'application/octet-stream', [VERSION_HEADER]: spec.sha256 },
    }))).catch(() => {}).finally(() => { writing = false; });
  }

  async function read(url: string, spec: ModelAssetSpec) {
    const cache = await getCache();
    if (cache) {
      try {
        const hit = await cache.match(url);
        if (hit) {
          const version = hit.headers.get(VERSION_HEADER);
          if (version === spec.sha256) return await readExpectedBytes(hit, spec);
          // Existing installations already have unversioned entries. Keep those
          // downloads usable after upgrade only if they match the current manifest.
          if (!version && options.digest) {
            const bytes = await readExpectedBytes(hit, spec);
            if (await options.digest(bytes) === spec.sha256) return bytes;
          } else {
            void hit.body?.cancel().catch(() => {});
          }
          throw new ModelAssetError('Stored model requires refreshing', true);
        }
      } catch {
        // A failed get/delete must not prevent the network fallback.
        void cache.delete(url).catch(() => {});
      }
    }
    const versionedUrl = new URL(url);
    versionedUrl.searchParams.set('v', spec.sha256.slice(0, 16));
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = await readFromNetwork(versionedUrl.href, spec, false);
    } catch (error) {
      if (error instanceof ModelAssetError && !error.canRetry) throw error;
      const delay = options.retryDelayMs ?? 350;
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      bytes = await readFromNetwork(versionedUrl.href, spec, true);
    }
    if (cache) save(cache, url, spec, bytes);
    return bytes;
  }

  return (url: string, spec: ModelAssetSpec) => {
    const key = `${url}|${spec.sha256}`;
    let promise = current.get(key);
    if (!promise) {
      promise = read(url, spec).catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`MODEL_ASSET_LOAD_FAILED: ${detail}`, { cause: error });
      }).finally(() => { current.delete(key); });
      current.set(key, promise);
    }
    return promise;
  };
}
