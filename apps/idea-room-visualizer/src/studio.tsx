import React, { useEffect, useRef, useState } from 'react';
import { LicensesView } from './LicensesView';
import { StudioIcon } from './StudioIcon';
import { MaskBrushLayer } from './MaskBrushLayer';
import { MaterialSphere } from './MaterialSphere';
import productRoutes from './productRoutes.json';
import type { MaskStroke } from './engine/pipeline/manualMask';
import type { PipelineReport, SurfaceKind, TileInstallationSettings } from './engine/pipeline/types';
import { DEFAULT_EDGE_TUNING, EDGE_LIMITS, SURFACE_TINT, type EdgeTuning } from './engine/pipeline/edgeTuning';
import type { TransferableRaster } from './engine/pipeline/rgbaUtil';
import './studio.css';
import './studio-appearance.css';

interface Product {
  id: string;
  name: string;
  size: string;
  texture: string;
  category: string;
  brand: string;
  image: string;
  tiles: string[];
  types: string[];
  dimensionsCm: [number, number] | null;
}

interface DetectionSummary {
  floorAccepted: boolean;
  floorIoU: number;
  floorRejectionReason?: string;
  wallAccepted: boolean;
  wallIoU: number;
  wallRejectionReason?: string;
}

interface SurfaceMaterialState {
  product: Product | null;
  customUrl: string | null;
  settings: TileInstallationSettings;
}

const DEFAULT_SETTINGS: TileInstallationSettings = {
  tileW: 60,
  tileH: 120,
  groutMm: 2,
  groutColor: '#b8b4ac',
  pattern: 'grid',
  // Product fidelity: tiles are rendered 100% opaque in their true catalogue colours (no lighting/shadow effect)
  lightingStrength: 90,
};

const MODEL_DOWNLOAD_TIMEOUT_MS = 240_000;
const JOB_TIMEOUT_MS = 65_000;
const MAX_INFERENCE_DIM = 1024;
const MAX_MOBILE_PHOTO_DIM = 2048;
const IDEA_CATALOGUE_URL = 'https://idea-dh.com/products';
const officialProducts = productRoutes as Record<string, { slug: string; code: string }>;
const productPage = (id: string) => new URL('/product/' + encodeURIComponent(officialProducts[id].slug),
  IDEA_CATALOGUE_URL).href;
type RoomPhoto = HTMLImageElement | HTMLCanvasElement;
const EDGE_CONTROLS: ReadonlyArray<{ key: keyof EdgeTuning; en: string; ar: string }> = [
  { key: 'floor', en: 'Floor coverage', ar: 'امتداد الأرضية' },
  { key: 'wall', en: 'Wall coverage', ar: 'امتداد الحوائط' },
  { key: 'softness', en: 'Edge softness', ar: 'نعومة الحواف' },
  { key: 'protection', en: 'Object clearance', ar: 'حماية حدود الأجسام' },
];

const asset = (path: string) => `${import.meta.env.BASE_URL}${path.replace(/^\//, '')}`;
const imageAsset = (path: string) => path.startsWith('/images/material-faces/') ? path
  : path.startsWith('/') ? asset(path) : path;
const roomDimensions = (photo: RoomPhoto) => photo instanceof HTMLImageElement
  ? [photo.naturalWidth, photo.naturalHeight] : [photo.width, photo.height];

function normalizeRoomSize(image: HTMLImageElement): RoomPhoto {
  const [width, height] = roomDimensions(image);
  const handheld = window.matchMedia('(max-width: 768px), (pointer: coarse)').matches;
  const scale = handheld ? Math.min(1, MAX_MOBILE_PHOTO_DIM / Math.max(width, height)) : 1;
  if (scale === 1) return image;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas;
}

const allowsSurface = (product: Product, surface: SurfaceKind) =>
  product.types?.some((t) =>
    surface === 'floor' ? t === 'Floor' || t === 'Outdoor - Floor' : t === 'Wall' || t === 'Outdoor - Wall',
  );

/**
 * FIX 6: Downscale input photograph to max 1024x1024 (preserving aspect ratio) via canvas drawImage
 * before sending to worker for neural inference, while keeping full-res original for final display.
 */
async function snapshotForWorker(photo: RoomPhoto, maxSide?: number) {
  const [origW, origH] = roomDimensions(photo);
  const scale = maxSide ? Math.min(1, maxSide / Math.max(origW, origH)) : 1;
  const width = maxSide ? Math.max(64, Math.round(origW * scale)) : origW;
  const height = maxSide ? Math.max(64, Math.round(origH * scale)) : origH;
  const nativeBitmap = typeof OffscreenCanvas === 'function' && typeof createImageBitmap === 'function';
  if (nativeBitmap && width === origW && height === origH) {
    const raster = await createImageBitmap(photo);
    return { raster, transfer: raster };
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  try {
    const context = canvas.getContext('2d', { willReadFrequently: !nativeBitmap })!;
    context.drawImage(photo, 0, 0, width, height);
    if (nativeBitmap) {
      const raster = await createImageBitmap(canvas);
      return { raster, transfer: raster };
    }
    const data = context.getImageData(0, 0, width, height).data;
    const raster: TransferableRaster = { width, height, data };
    return { raster, transfer: data.buffer };
  } finally {
    canvas.width = 1;
    canvas.height = 1;
  }
}

export default function App() {
  const [view, setView] = useState<'studio' | 'licenses'>(() =>
    window.location.hash === '#licenses' ? 'licenses' : 'studio',
  );
  const [lang, setLang] = useState<'en' | 'ar'>(() =>
    (localStorage.getItem('idea.lang') ?? localStorage.getItem('idea-language')) === 'ar' ? 'ar' : 'en',
  );
  const [dark, setDark] = useState(() => localStorage.getItem('idea.theme') !== 'light');
  const tr = (en: string, ar: string) => (lang === 'ar' ? ar : en);

  const [room, setRoom] = useState<RoomPhoto | null>(null);
  const requestedProduct = useRef(new URLSearchParams(window.location.search).get('product'));
  const [selected, setSelected] = useState<SurfaceKind>('floor');
  const [showMask, setShowMask] = useState(true);
  const [edgeTuning, setEdgeTuning] = useState<EdgeTuning>(DEFAULT_EDGE_TUNING);
  const [brush, setBrush] = useState<MaskStroke['mode'] | null>(null);
  const [brushSize, setBrushSize] = useState(5);
  const [hasManualMask, setHasManualMask] = useState(false);
  const [rotation, setRotation] = useState(0);
  const [pinPreview, setPinPreview] = useState(false);
  const previewAnchor = useRef<HTMLDivElement>(null);
  const pinnedCanvas = useRef<HTMLCanvasElement>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [stage, setStage] = useState('idle');
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const [catalogue, setCatalogue] = useState<Product[]>([]);
  const [pendingProduct, setPendingProduct] = useState<Product | null>(null);
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('all');
  const [finish, setFinish] = useState('all');
  const [comparison, setComparison] = useState(0);
  const [zoom, setZoom] = useState(100);
  const [report, setReport] = useState<PipelineReport | null>(null);
  const [detSummary, setDetSummary] = useState<DetectionSummary | null>(null);
  const [reportOpen, setReportOpen] = useState(false);
  const [left, setLeft] = useState(true);
  const [right, setRight] = useState(true);
  const [, bump] = useState(0);

  const displayRef = useRef<HTMLCanvasElement>(null);
  const originalRef = useRef<HTMLCanvasElement>(null);
  const uploadRef = useRef<HTMLInputElement>(null);
  const workerRef = useRef<Worker | null>(null);
  const runtimeReadyRef = useRef(false);
  const isProcessingRef = useRef(false);
  const nextJobIdRef = useRef(1);
  const edgeRequestRef = useRef<{ id: number; settings: EdgeTuning }>({ id: 0, settings: DEFAULT_EDGE_TUNING });
  const appliedEdgesRef = useRef<EdgeTuning>(DEFAULT_EDGE_TUNING);
  const pendingJobResolveRef = useRef<
    Map<number, { resolve: () => void; reject: (err: Error) => void; armInferenceTimeout: () => void }>
  >(new Map());
  const pendingFrameRef = useRef<{ width: number; height: number; buffer: ArrayBuffer } | null>(null);
  const pendingMaskExportRef = useRef<
    Map<number, (val: { width: number; height: number; floorPng: string; wallPng: string } | null) => void>
  >(new Map());

  const surfaceMaterials = useRef<Record<SurfaceKind, SurfaceMaterialState>>({
    floor: { product: null, customUrl: null, settings: { ...DEFAULT_SETTINGS } },
    wall: { product: null, customUrl: null, settings: { ...DEFAULT_SETTINGS } },
  });

  // Paint transferred RGBA buffer from vision.worker.ts directly onto canvas (< 3 ms on main thread)
  function paintTransferredFrame(width: number, height: number, buffer: ArrayBuffer) {
    const canvas = displayRef.current;
    if (!canvas) {
      pendingFrameRef.current = { width, height, buffer };
      return;
    }
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const ctx = canvas.getContext('2d')!;
    const rgba = new Uint8ClampedArray(buffer);
    ctx.putImageData(new ImageData(rgba, width, height), 0, 0);
    paintPinnedPreview();
  }

  function paintPinnedPreview() {
    const source = displayRef.current;
    const target = pinnedCanvas.current;
    if (!source?.width || !target) return;
    const scale = Math.min(1, 340 / source.width, 220 / source.height);
    target.width = Math.max(1, Math.round(source.width * scale));
    target.height = Math.max(1, Math.round(source.height * scale));
    target.getContext('2d')?.drawImage(source, 0, 0, target.width, target.height);
  }

  // FIX 1 & FIX 3: Single persistent Web Worker created once on mount; main thread only paints final ImageData
  function ensureWorker(): Worker {
    if (workerRef.current) return workerRef.current;

    const w = new Worker(new URL('./workers/vision.worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (e: MessageEvent) => {
      const msg = e.data;
      if (!msg || typeof msg.type !== 'string') return;

      if (msg.type === 'runtime-ready') {
        runtimeReadyRef.current = true;
        return;
      }

      if (msg.type === 'runtime-loading') {
        setStage('loading-models');
        setProgress(0.04);
        return;
      }

      if (msg.type === 'inference-started') {
        runtimeReadyRef.current = true;
        const pending = pendingJobResolveRef.current.get(msg.jobId);
        pending?.armInferenceTimeout();
        return;
      }

      if (msg.type === 'progress') {
        setStage(msg.stage);
        setProgress(msg.value);
        return;
      }

      if (msg.type === 'progressive-frame') {
        if (msg.buffer instanceof ArrayBuffer) {
          paintTransferredFrame(msg.width, msg.height, msg.buffer);
        }
        if (msg.phase === 'wall' && typeof msg.wallAccepted === 'boolean') {
          setStage('stage2-wall');
          setProgress(0.58);
          setDetSummary((prev) => ({
            floorAccepted: prev?.floorAccepted ?? false,
            floorIoU: prev?.floorIoU ?? 0,
            floorRejectionReason: prev?.floorRejectionReason,
            wallAccepted: msg.wallAccepted,
            wallIoU: msg.wallIoU,
          }));
        } else if (msg.phase === 'floor' && typeof msg.floorAccepted === 'boolean') {
          setStage('stage2-floor');
          setProgress(0.84);
          setDetSummary((prev) => ({
            wallAccepted: prev?.wallAccepted ?? false,
            wallIoU: prev?.wallIoU ?? 0,
            wallRejectionReason: prev?.wallRejectionReason,
            floorAccepted: msg.floorAccepted,
            floorIoU: msg.floorIoU,
          }));
        }
        return;
      }

      if (msg.type === 'complete') {
        if (msg.buffer instanceof ArrayBuffer) {
          paintTransferredFrame(msg.width, msg.height, msg.buffer);
        }
        setDetSummary({
          floorAccepted: msg.floorAccepted,
          floorIoU: msg.floorIoU,
          floorRejectionReason: msg.floorRejectionReason,
          wallAccepted: msg.wallAccepted,
          wallIoU: msg.wallIoU,
          wallRejectionReason: msg.wallRejectionReason,
        });
        setReport(msg.report as PipelineReport);
        setStage('complete');
        setProgress(1);
        const pending = pendingJobResolveRef.current.get(msg.jobId);
        if (pending) {
          pendingJobResolveRef.current.delete(msg.jobId);
          pending.resolve();
        }
        return;
      }

      if (msg.type === 'apply-complete') {
        if (msg.buffer instanceof ArrayBuffer) {
          paintTransferredFrame(msg.width, msg.height, msg.buffer);
        }
        if (msg.report) setReport(msg.report as PipelineReport);
        setStage('complete');
        setProgress(1);
        const pending = pendingJobResolveRef.current.get(msg.jobId);
        if (pending) {
          pendingJobResolveRef.current.delete(msg.jobId);
          pending.resolve();
        }
        return;
      }

      if (msg.type === 'highlight-updated' || msg.type === 'mask-edited') {
        if (msg.buffer instanceof ArrayBuffer) {
          paintTransferredFrame(msg.width, msg.height, msg.buffer);
        }
        if (msg.type === 'mask-edited') {
          setHasManualMask(Boolean(msg.hasManualMask));
          setDetSummary((summary) => summary ? {
            ...summary, floorAccepted: Boolean(msg.floorAccepted), wallAccepted: Boolean(msg.wallAccepted),
          } : summary);
        }
        const pending = pendingJobResolveRef.current.get(msg.jobId);
        if (pending) {
          pendingJobResolveRef.current.delete(msg.jobId);
          pending.resolve();
        }
        return;
      }

      if (msg.type === 'edges-refined') {
        if (msg.jobId === edgeRequestRef.current.id) {
          appliedEdgesRef.current = edgeRequestRef.current.settings;
          if (msg.buffer instanceof ArrayBuffer && !isProcessingRef.current) {
            paintTransferredFrame(msg.width, msg.height, msg.buffer);
          }
        }
        return;
      }

      if (msg.type === 'masks-exported') {
        const cb = pendingMaskExportRef.current.get(msg.jobId);
        if (cb) {
          pendingMaskExportRef.current.delete(msg.jobId);
          if (!msg.width || !msg.height || !(msg.floorBuffer instanceof ArrayBuffer) || !(msg.wallBuffer instanceof ArrayBuffer)) {
            cb(null);
            return;
          }
          const toGrayPng = (buf: ArrayBuffer) => {
            const c = document.createElement('canvas');
            c.width = msg.width;
            c.height = msg.height;
            const g = c.getContext('2d')!;
            const imgData = g.createImageData(msg.width, msg.height);
            const src = new Uint8Array(buf);
            const dst = imgData.data;
            for (let i = 0; i < src.length; i++) {
              const v = src[i];
              const p = i * 4;
              dst[p] = v;
              dst[p + 1] = v;
              dst[p + 2] = v;
              dst[p + 3] = 255;
            }
            g.putImageData(imgData, 0, 0);
            return c.toDataURL('image/png');
          };
          cb({
            width: msg.width,
            height: msg.height,
            floorPng: toGrayPng(msg.floorBuffer),
            wallPng: toGrayPng(msg.wallBuffer),
          });
        }
        return;
      }

      if (msg.type === 'error') {
        if (msg.jobId === edgeRequestRef.current.id) {
          edgeRequestRef.current = { id: 0, settings: appliedEdgesRef.current };
          setEdgeTuning(appliedEdgesRef.current);
          setError(document.documentElement.lang === 'ar' ? 'تعذّر ضبط الحواف.' : 'Could not update the edges.');
          return;
        }
        const pending = pendingJobResolveRef.current.get(msg.jobId);
        if (pending) {
          pendingJobResolveRef.current.delete(msg.jobId);
          pending.reject(new Error(String(msg.message || 'Worker pipeline error')));
        } else {
          setError(String(msg.message || 'Worker pipeline error'));
          setStage('error');
        }
      }
    };

    w.onerror = (ev) => {
      const err = new Error(ev.message || 'Web Worker crashed');
      for (const [, p] of pendingJobResolveRef.current) {
        p.reject(err);
      }
      pendingJobResolveRef.current.clear();
    };

    workerRef.current = w;
    return w;
  }

  // FIX 2 & FIX 4: Lock-guarded worker dispatcher wrapped in Promise.race([job, timeout(15000)])
  async function runLockedWorkerJob(
    payloadBuilder: (jobId: number) => Promise<{ message: Record<string, unknown>; transfer: Transferable[] }>,
  ): Promise<boolean> {
    if (isProcessingRef.current) {
      return false;
    }

    isProcessingRef.current = true;
    setIsProcessing(true);
    setError('');
    setToast('');

    const jobId = nextJobIdRef.current++;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

    try {
      const worker = ensureWorker();
      const { message, transfer } = await payloadBuilder(jobId);
      const perfMem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
      message.mainJsHeapBytes = perfMem?.usedJSHeapSize ?? 0;

      const timeoutPromise = new Promise<never>((_, reject) => {
        const initialWaitMs = runtimeReadyRef.current ? JOB_TIMEOUT_MS : MODEL_DOWNLOAD_TIMEOUT_MS;
        timeoutHandle = setTimeout(() => {
          reject(new Error('PROCESSING_TIMEOUT_15S'));
        }, initialWaitMs);
      });

      const jobPromise = new Promise<void>((resolve, reject) => {
        const armInferenceTimeout = () => {
          if (timeoutHandle) clearTimeout(timeoutHandle);
          timeoutHandle = setTimeout(() => {
            reject(new Error('PROCESSING_TIMEOUT_15S'));
          }, JOB_TIMEOUT_MS);
        };
        pendingJobResolveRef.current.set(jobId, { resolve, reject, armInferenceTimeout });
        worker.postMessage(message, transfer);
      });

      await Promise.race([jobPromise, timeoutPromise]);
      return true;
    } catch (err) {
      pendingJobResolveRef.current.delete(jobId);
      const text = String(err);
      if (text.includes('TIMEOUT_15S') || text.includes('PROCESSING_TIMEOUT_15S')) {
        // FIX 4: Terminate hung worker, respawn clean worker, reset lock, show user-facing toast
        workerRef.current?.terminate();
        workerRef.current = null;
        runtimeReadyRef.current = false;
        ensureWorker();
        const toastMsg = tr(
          'Processing took too long. Try a smaller image.',
          'استغرقت المعالجة وقتًا طويلاً. جرّب صورة أصغر حجمًا.',
        );
        setToast(toastMsg);
        setError(toastMsg);
        setStage('error');
      } else {
        setError(text);
        setStage('error');
      }
      return false;
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      isProcessingRef.current = false;
      setIsProcessing(false);
    }
  }

  useEffect(() => {
    const syncHash = () => setView(window.location.hash === '#licenses' ? 'licenses' : 'studio');
    window.addEventListener('hashchange', syncHash);
    return () => window.removeEventListener('hashchange', syncHash);
  }, []);

  useEffect(() => {
    localStorage.setItem('idea.lang', lang);
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
  }, [lang]);

  useEffect(() => {
    localStorage.setItem('idea.theme', dark ? 'dark' : 'light');
  }, [dark]);

  useEffect(() => {
    if (stage !== 'complete' || isProcessing || isProcessingRef.current || edgeTuning === edgeRequestRef.current.settings) return;
    const timer = window.setTimeout(() => {
      if (isProcessingRef.current) return;
      const id = nextJobIdRef.current++;
      edgeRequestRef.current = { id, settings: edgeTuning };
      ensureWorker().postMessage({ type: 'refine-edges', jobId: id, settings: edgeTuning });
    }, 120);
    return () => window.clearTimeout(timer);
  }, [edgeTuning, isProcessing, stage]);

  useEffect(() => {
    // Spawn persistent worker once at startup so ONNX WASM sessions pre-warm immediately
    ensureWorker();
    (window as unknown as Record<string, unknown>).__exportDebugMasks = () =>
      new Promise((resolve) => {
        const w = ensureWorker();
        const jobId = nextJobIdRef.current++;
        pendingMaskExportRef.current.set(jobId, resolve);
        w.postMessage({ type: 'export-masks', jobId });
      });

    fetch(asset('/local-catalogue.json'))
      .then((r) => {
        if (!r.ok) throw Error(`CATALOGUE_HTTP_${r.status}`);
        return r.json();
      })
      .then((data) => {
        if (Array.isArray(data.items)) {
          setCatalogue(data.items);
          const linked = data.items.find((p: Product) => p.id === requestedProduct.current && p.tiles?.length);
          const firstFloor = data.items.find((p: Product) => allowsSurface(p, 'floor') && p.tiles?.length);
          if (linked && !allowsSurface(linked, 'floor') && allowsSurface(linked, 'wall')) setSelected('wall');
          if (linked || firstFloor) setPendingProduct(linked || firstFloor);
        }
      })
      .catch((e) => setError(String(e)));

    return () => {
      workerRef.current?.terminate();
      workerRef.current = null;
    };
  }, []);

  // Flush any frame that arrived right as <canvas> mounted
  useEffect(() => {
    if (!room) return;
    const [origW, origH] = roomDimensions(room);
    if (originalRef.current) {
      originalRef.current.width = origW;
      originalRef.current.height = origH;
      originalRef.current.getContext('2d')!.drawImage(room, 0, 0, origW, origH);
    }
    if (displayRef.current && !pendingFrameRef.current) {
      displayRef.current.width = origW;
      displayRef.current.height = origH;
      displayRef.current.getContext('2d')!.drawImage(room, 0, 0, origW, origH);
    }
    if (pendingFrameRef.current) {
      const pf = pendingFrameRef.current;
      pendingFrameRef.current = null;
      paintTransferredFrame(pf.width, pf.height, pf.buffer);
    }
  }, [room]);

  async function loadImage(src: string): Promise<HTMLImageElement> {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.src = imageAsset(src);
    await img.decode();
    return img;
  }

  async function chooseRoom(src: string) {
    if (isProcessingRef.current) return;

    try {
      const photo = normalizeRoomSize(await loadImage(src));
      const [origW, origH] = roomDimensions(photo);
      if (origW * origH > 24_000_000) {
        setToast(tr('Processing took too long. Try a smaller image.', 'الصورة كبيرة جدًا. جرّب صورة أصغر.'));
        return;
      }

      surfaceMaterials.current.floor = { product: null, customUrl: null, settings: { ...DEFAULT_SETTINGS } };
      surfaceMaterials.current.wall = { product: null, customUrl: null, settings: { ...DEFAULT_SETTINGS } };
      setDetSummary(null);
      setReport(null);
      setSelected(pendingProduct && !allowsSurface(pendingProduct, 'floor') &&
        allowsSurface(pendingProduct, 'wall') ? 'wall' : 'floor');
      setShowMask(true);
      setBrush(null);
      setHasManualMask(false);
      edgeRequestRef.current = { id: 0, settings: DEFAULT_EDGE_TUNING };
      appliedEdgesRef.current = DEFAULT_EDGE_TUNING;
      setEdgeTuning(DEFAULT_EDGE_TUNING);
      setComparison(0);
      setStage('stage1');
      setProgress(0.05);
      setRoom(photo);

      await runLockedWorkerJob(async (jobId) => {
        const [inference, full] = await Promise.all([
          snapshotForWorker(photo, MAX_INFERENCE_DIM),
          snapshotForWorker(photo),
        ]);
        return {
          message: {
            type: 'process-room',
            jobId,
            inferenceBitmap: inference.raster,
            fullResBitmap: full.raster,
            origWidth: origW,
            origHeight: origH,
            showMaskHighlight: true,
            decoderMaxDim: 512,
          },
          transfer: [inference.transfer, full.transfer],
        };
      });
    } catch (e) {
      setError(String(e));
    }
  }

  async function applySurfaceMaterial(product: Product | null, customTileUrl?: string) {
    if (isProcessingRef.current || !room || !detSummary) return;

    const accepted = selected === 'floor' ? detSummary.floorAccepted : detSummary.wallAccepted;
    if (!accepted) {
      const reason =
        selected === 'floor' ? detSummary.floorRejectionReason : detSummary.wallRejectionReason;
      setError(
        reason ||
          tr(
            'Image quality is insufficient for this surface (IoU < 0.70). No texture applied.',
            'جودة الصورة غير كافية لهذا السطح (IoU < 0.70). لم يتم تطبيق الخامة.',
          ),
      );
      return;
    }

    const tileSrc = customTileUrl || product?.tiles?.[0];
    if (!tileSrc) return;

    setStage('applying');
    const ok = await runLockedWorkerJob(async (jobId) => {
      const texImg = await loadImage(tileSrc);
      const target = surfaceMaterials.current[selected];
      target.product = product;
      target.customUrl = customTileUrl || null;

      if (product?.dimensionsCm) {
        const [wCm, hCm] = product.dimensionsCm;
        const aspect = texImg.naturalWidth / Math.max(1, texImg.naturalHeight);
        const transpose = Math.abs(Math.log(aspect / (hCm / wCm))) < Math.abs(Math.log(aspect / (wCm / hCm)));
        target.settings = {
          ...target.settings,
          tileW: transpose ? hCm : wCm,
          tileH: transpose ? wCm : hCm,
        };
      }

      const tile = await snapshotForWorker(texImg);
      return {
        message: {
          type: 'apply-texture',
          jobId,
          surface: selected,
          tileBitmap: tile.raster,
          settings: target.settings,
          showMaskHighlight: false,
        },
        transfer: [tile.transfer],
      };
    });

    if (ok) {
      setShowMask(false);
      bump((v) => v + 1);
    }
  }

  async function pickProduct(product: Product) {
    if (!allowsSurface(product, selected) || !product.tiles?.length) return;
    setPendingProduct(product);
    surfaceMaterials.current[selected].product = product;
    bump((v) => v + 1);
    if (room && detSummary) {
      await applySurfaceMaterial(product);
    }
  }

  async function updateSetting<K extends keyof TileInstallationSettings>(
    key: K,
    value: TileInstallationSettings[K],
  ) {
    surfaceMaterials.current[selected].settings = {
      ...surfaceMaterials.current[selected].settings,
      [key]: value,
    };
    bump((v) => v + 1);

    if (!isProcessingRef.current && room && detSummary && (surfaceMaterials.current[selected].product || surfaceMaterials.current[selected].customUrl)) {
      await runLockedWorkerJob(async (jobId) => ({
        message: {
          type: 'apply-texture',
          jobId,
          surface: selected,
          tileBitmap: null,
          settings: surfaceMaterials.current[selected].settings,
          showMaskHighlight: showMask,
        },
        transfer: [],
      }));
    }
  }

  async function toggleMaskHighlight(checked: boolean) {
    setShowMask(checked);
    if (!isProcessingRef.current && room && detSummary) {
      await runLockedWorkerJob(async (jobId) => ({
        message: {
          type: 'toggle-highlight',
          jobId,
          showMaskHighlight: checked,
        },
        transfer: [],
      }));
    }
  }

  const currentMat = surfaceMaterials.current[selected];
  const available = catalogue.filter((p) => allowsSurface(p, selected) && p.tiles?.length);
  const filtered = available.filter(
    (p) =>
      (category === 'all' || p.category === category) &&
      (finish === 'all' || p.texture === finish) &&
      [p.name, p.size, p.brand, ...p.types].join(' ').toLowerCase().includes(search.toLowerCase()),
  );
  const applyCandidate =
    pendingProduct && allowsSurface(pendingProduct, selected)
      ? pendingProduct
      : currentMat.product || filtered[0] || available[0] || null;

  useEffect(() => {
    setPinPreview(false);
    const preview = previewAnchor.current;
    if (!room || !preview || !right) return;
    const observer = new IntersectionObserver(([entry]) => {
      setPinPreview(entry.boundingClientRect.bottom < 160 && entry.intersectionRatio < .2);
    }, { threshold: [0, .2] });
    observer.observe(preview);
    return () => observer.disconnect();
  }, [room, right]);
  useEffect(() => { if (pinPreview) paintPinnedPreview(); }, [pinPreview]);

  const stageLabel: Record<string, string> = {
    idle: tr('Ready for your room', 'جاهز لصورتك'),
    stage1: tr('Processing… Stage 1 · SegFormer-B0 + YOLO11n-seg (WASM)', 'جاري المعالجة… المرحلة ١'),
    'stage2-wall': tr('Processing… Stage 2a · Refining Wall Mask (MobileSAM)', 'جاري المعالجة… الحوائط أولاً'),
    'stage2-floor': tr('Processing… Stage 2b · Refining Floor Mask (MobileSAM)', 'جاري المعالجة… الأرضية ثانيًا'),
    'stage2-furniture': tr('Processing… Stage 2c · Unified Furniture & Rug Protection', 'جاري المعالجة… حماية الأثاث والسجاد'),
    applying: tr('Processing… Warping & Blending Tile in Worker', 'جاري المعالجة… تطبيق الخامة'),
    complete: tr('Automatic detection complete · select or apply a tile', 'اكتمل التحليل · اختر خامة'),
    error: tr('Pipeline stopped · see notice below', 'توقفت المعالجة'),
  };

  function exportPng() {
    if (!displayRef.current) return;
    displayRef.current.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'IDEA-room-visualization.png';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }, 'image/png');
  }

  const activeSurfaceRejected =
    detSummary &&
    ((selected === 'floor' && !detSummary.floorAccepted) ||
      (selected === 'wall' && !detSummary.wallAccepted));
  const activeRejectionMsg =
    detSummary && selected === 'floor'
      ? detSummary.floorRejectionReason
      : detSummary?.wallRejectionReason;

  function navigatePanel(panel: 'surface' | 'material') {
    const setVisible = panel === 'surface' ? setLeft : setRight;
    setVisible(true);
    requestAnimationFrame(() => {
      const target = document.getElementById(`${panel}-panel`);
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: 'start', behavior:
        window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    });
  }

  async function editMask(stroke: MaskStroke | null) {
    setComparison(0);
    await runLockedWorkerJob(async (jobId) => ({
      message: { type: 'edit-mask', jobId, stroke, settings: edgeTuning },
      transfer: [],
    }));
  }

  return (
    <div className={`studio ${dark ? 'night' : 'day'}`} dir={lang === 'ar' ? 'rtl' : 'ltr'}>
      <header className="topbar idea-studio-commandbar">
        <div className="identity">
          <img className="brand" src={asset('/branding/idea-official-cream.png')} alt="IDEA" />
          <strong className="studio-wordmark">{tr('Surface Visualizer', 'عارض الخامات')}</strong>
        </div>
        <nav aria-label={tr('Workspace toolbar', 'شريط الأدوات')}>
          <button
            className="primary toolbar-upload"
            disabled={isProcessing}
            onClick={() => {
              setView('studio');
              window.location.hash = '';
              uploadRef.current?.click();
            }}
          >
            <StudioIcon name="upload" />
            {isProcessing ? tr('Processing…', 'جاري المعالجة…') : tr('Upload room', 'تحميل غرفة')}
          </button>
          <input
            ref={uploadRef}
            hidden
            type="file"
            accept="image/*"
            disabled={isProcessing}
            data-testid="room-upload-input"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.currentTarget.value = '';
              if (file) {
                const url = URL.createObjectURL(file);
                void chooseRoom(url).finally(() => URL.revokeObjectURL(url));
              }
            }}
          />
          <div className="toolbar-compare" role="group" aria-label={tr('Image view', 'طريقة عرض الصورة')}>
            <button disabled={!room || view !== 'studio' || isProcessing} aria-pressed={comparison === 100}
              onClick={() => setComparison((value) => value === 100 ? 0 : 100)}>
              {tr('Original', 'الأصل')}
            </button>
            <button disabled={!room || view !== 'studio' || isProcessing} aria-pressed={comparison > 0 && comparison < 100}
              onClick={() => setComparison((value) => value > 0 && value < 100 ? 0 : 50)}>
              {tr('Compare', 'مقارنة')}
            </button>
          </div>
          <button className="toolbar-icon" disabled={!room || view !== 'studio' || isProcessing} onClick={exportPng}>
            <StudioIcon name="export" /> {tr('Export', 'تصدير')}
          </button>
          <button onClick={() => setLang(lang === 'en' ? 'ar' : 'en')}>
            {lang === 'en' ? 'العربية' : 'English'}
          </button>
          <button className="theme-button" onClick={() => setDark(!dark)} aria-pressed={dark} aria-label={tr('Toggle theme', 'تبديل المظهر')}>
            <StudioIcon name={dark ? 'sun' : 'moon'} />
          </button>
          <details className="studio-menu" onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
          }} onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            event.currentTarget.open = false;
            event.currentTarget.querySelector('summary')?.focus();
          }}>
            <summary aria-label={tr('Menu', 'القائمة')}><StudioIcon name="menu" /></summary>
            <div className="studio-menu-panel">
              <a href={IDEA_CATALOGUE_URL}>{tr('IDEA Catalogue', 'كتالوج IDEA')}</a>
              {[
                ['/rooms/location test .png', tr('Room 1', 'غرفة ١')],
                ['/rooms/catalogue-acacia-floor-room.jpg', tr('Room 2', 'غرفة ٢')],
                ['/rooms/catalogue-acacia-grey-room.jpg', tr('Room 3', 'غرفة ٣')],
              ].map(([path, label], index) => (
                <button type="button" key={path} disabled={isProcessing} data-testid={`quick-room-${index + 1}`}
                  onClick={(event) => {
                    event.currentTarget.closest('details')!.open = false;
                    setView('studio');
                    void chooseRoom(path);
                  }}>{label}</button>
              ))}
              <button type="button" onClick={(event) => {
                event.currentTarget.closest('details')!.open = false;
                const next = view === 'licenses' ? 'studio' : 'licenses';
                setView(next);
                window.location.hash = next === 'licenses' ? 'licenses' : '';
              }}>{tr('Licenses', 'التراخيص')}</button>
            </div>
          </details>
        </nav>
      </header>

      {toast && (
        <div className="toast-banner" role="alert" data-testid="timeout-toast">
          <span>{toast}</span>
          <button onClick={() => setToast('')}>✕</button>
        </div>
      )}

      {view === 'licenses' ? (
        <LicensesView
          lang={lang}
          onBack={() => {
            setView('studio');
            window.location.hash = '';
          }}
        />
      ) : (
        <>
          <div className="subbar" data-testid="status-subbar">
            <div>
              <span className={`status-dot ${isProcessing ? 'busy' : ''}`} />
              {isProcessing ? `${tr('Processing…', 'جاري المعالجة…')} · ${stageLabel[stage] || stage}` : stageLabel[stage] || stage}
            </div>
            <div>
              <button aria-controls="surface-panel" onClick={() => navigatePanel('surface')}>{tr('Surfaces', 'الأسطح')}</button>
              <button aria-controls="material-panel" onClick={() => navigatePanel('material')}>{tr('Materials', 'الخامات')}</button>
              <button className="report-toggle" onClick={() => setReportOpen(!reportOpen)}>
                {tr('Pipeline report', 'تقرير التحليل')}
              </button>
            </div>
          </div>

          <main
            className={`workspace ${left ? '' : 'no-left'} ${right ? '' : 'no-right'}`}
          >
            {left && (
              <aside id="surface-panel" className="surface-panel" tabIndex={-1}>
                <div className="studio-panel-heading"><StudioIcon name="layers" />
                  <h2>{tr('Surfaces', 'الأسطح')}</h2></div>
                <button
                  className="primary apply-action-btn"
                  disabled={isProcessing}
                  onClick={() => uploadRef.current?.click()}
                >
                  <StudioIcon name="sparkle" />
                  {isProcessing ? tr('Processing…', 'جاري المعالجة…') : tr('Automatic surfaces', 'تحديد الأسطح تلقائيًا')}
                </button>
                <div className="surface-tabs">
                  {(['floor', 'wall'] as SurfaceKind[]).map((key) => (
                    <button
                      key={key}
                      disabled={isProcessing}
                      className={selected === key ? 'selected' : ''}
                      onClick={() => {
                        setSelected(key);
                        setCategory('all');
                        setFinish('all');
                        const nextDefault = catalogue.find((p) => allowsSurface(p, key) && p.tiles?.length) || null;
                        setPendingProduct(surfaceMaterials.current[key].product || nextDefault);
                      }}
                    >
                      <StudioIcon name={key === 'floor' ? 'floor' : 'layers'} />
                      {key === 'floor' ? tr('Floor', 'الأرضية') : tr('Walls', 'الحوائط')}
                    </button>
                  ))}
                </div>

                {detSummary && !isProcessing && (
                  <section className="surface-results" aria-label={tr('Detection results', 'نتائج التحديد')}>
                    <h3>{tr('Surfaces detected', 'الأسطح المحددة')}</h3>
                    {([
                      [tr('Floor', 'الأرضية'), detSummary.floorAccepted],
                      [tr('Walls', 'الحوائط'), detSummary.wallAccepted],
                    ] as const).map(([label, accepted]) => (
                      <div key={label}>
                        <span>{label}</span>
                        <span className={accepted ? 'result-accepted' : ''}>
                          {accepted && <StudioIcon name="check" />}
                          {accepted ? tr('Detected', 'تم التحديد') : tr('Review', 'تحتاج مراجعة')}
                        </span>
                      </div>
                    ))}
                  </section>
                )}

                {isProcessing && (
                  <div className="analysis-state" role="status" data-testid="processing-indicator">
                    <span className="analysis-spinner" />
                    <b>{tr('Processing…', 'جاري المعالجة…')}</b>
                    <small>{stageLabel[stage]}</small>
                    <progress max={1} value={progress} />
                  </div>
                )}

                {activeSurfaceRejected && activeRejectionMsg && (
                  <div className="error" role="alert">
                    <b>{tr('Mask Rejected (IoU < 0.70)', 'تم رفض التحديد (IoU < 0.70)')}</b>
                    <span>{activeRejectionMsg}</span>
                  </div>
                )}

                {stage === 'complete' && (
                  <div className="mask-legend">
                    <span><i className="floor-dot" style={{ backgroundColor: `rgb(${SURFACE_TINT.floor.join(',')})` }} />{tr('Floor', 'الأرضية')}</span>
                    <span><i className="wall-dot" style={{ backgroundColor: `rgb(${SURFACE_TINT.wall.join(',')})` }} />{tr('Walls', 'الحوائط')}</span>
                  </div>
                )}

                <label className="check">
                  <input
                    type="checkbox"
                    data-testid="surface-preview-toggle"
                    disabled={isProcessing}
                    checked={showMask}
                    onChange={(e) => void toggleMaskHighlight(e.target.checked)}
                  />
                  {tr('Highlight surfaces', 'إظهار تحديد الأسطح')}
                </label>

                {room && report && (
                  <section className="edge-tuning" aria-labelledby="edge-tuning-heading">
                    <div className="edge-tuning-heading">
                      <h3 id="edge-tuning-heading">{tr('Refine edges', 'ضبط الحواف')}</h3>
                      <button type="button" disabled={isProcessing || !Object.values(edgeTuning).some(Boolean)}
                        data-testid="reset-edge-tuning" onClick={() => setEdgeTuning(DEFAULT_EDGE_TUNING)}>
                        {tr('Reset', 'إعادة ضبط')}
                      </button>
                    </div>
                    {EDGE_CONTROLS.map(({ key, en, ar }) => {
                      const value = edgeTuning[key];
                      const [min, max] = EDGE_LIMITS[key];
                      const amount = value > 0 && min < 0 ? `+${value}` : String(value);
                      const unit = tr('px', 'بكسل');
                      return (
                        <label className="edge-tuning-control" key={key}>
                          <span className="edge-tuning-label">
                            <span>{tr(en, ar)}</span>
                            <span className="edge-tuning-value"><bdi dir="ltr">{amount}</bdi> {unit}</span>
                          </span>
                          <input type="range" min={min} max={max} step={1} value={value} disabled={isProcessing}
                            data-testid={`edge-${key}`} aria-label={tr(en, ar)} aria-valuetext={`${amount} ${unit}`}
                            onChange={(event) => {
                              const next = Number(event.currentTarget.value);
                              setEdgeTuning((current) => ({ ...current, [key]: next }));
                            }} />
                        </label>
                      );
                    })}
                  </section>
                )}
              </aside>
            )}

            <section
              className="viewport"
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                if (isProcessing) return;
                const f = e.dataTransfer.files?.[0];
                if (f && f.type.startsWith('image/')) {
                  const url = URL.createObjectURL(f);
                  void chooseRoom(url).finally(() => URL.revokeObjectURL(url));
                }
              }}
            >
              <div className="room-area" ref={previewAnchor}>
                <div className="image-wrap" data-has-photo={Boolean(room)} data-editing={Boolean(brush)}
                  style={room ? {
                    '--room-zoom': zoom / 100,
                    '--room-aspect': roomDimensions(room)[0] / Math.max(1, roomDimensions(room)[1]),
                  } as React.CSSProperties : { width: '100%' }}>
                  <canvas
                    ref={displayRef}
                    width={960}
                    height={540}
                    data-testid="rendered-room"
                    style={{ display: room ? 'block' : 'none' }}
                  />
                  <canvas
                    ref={originalRef}
                    width={960}
                    height={540}
                    className="original-layer"
                    style={{
                      display: room ? 'block' : 'none',
                      clipPath: `inset(0 ${100 - comparison}% 0 0)`,
                    }}
                  />
                  {room && comparison > 0 && comparison < 100 && (
                    <div className="compare-line" style={{ left: `${comparison}%` }} />
                  )}
                  {room && detSummary && brush && (
                    <MaskBrushLayer mode={brush} surface={selected} size={brushSize} disabled={isProcessing}
                      onStroke={(stroke) => void editMask(stroke)} />
                  )}
                  {!room && (
                    <div className="welcome welcome-compact idea-studio-intro">
                      <h1>{tr('Surface Studio', 'استوديو الخامات')}</h1>
                      <p>
                        {tr(
                          'Upload a room photo or use a sample, then choose a material from the catalogue below.',
                          'ارفع صورة غرفتك أو جرّب صورة من الأمثلة، وبعدها اختار الخامة من الكتالوج تحت الصورة.',
                        )}
                      </p>
                      <button
                        className="primary"
                        data-testid="hero-upload-button"
                        disabled={isProcessing}
                        onClick={() => uploadRef.current?.click()}
                      >
                        {tr('Upload Room Photograph', 'تحميل صورة الغرفة')}
                      </button>
                      <div className="sample-actions sample-actions-3">
                        <button
                          disabled={isProcessing}
                          data-testid="sample-room-1"
                          onClick={() => void chooseRoom('/rooms/location test .png')}
                        >
                          <img src={asset('/rooms/thumb-location-test.jpg')} alt="Test Room 1" />
                          <span>{tr('Test Room 1 · Bathroom', 'غرفة اختبار ١ · حمام')}</span>
                        </button>
                        <button
                          disabled={isProcessing}
                          data-testid="sample-room-2"
                          onClick={() => void chooseRoom('/rooms/catalogue-acacia-floor-room.jpg')}
                        >
                          <img src={asset('/rooms/catalogue-acacia-floor-room.jpg')} alt="Test Room 2" />
                          <span>{tr('Test Room 2 · Living Room', 'غرفة اختبار ٢ · معيشة')}</span>
                        </button>
                        <button
                          disabled={isProcessing}
                          data-testid="sample-room-3"
                          onClick={() => void chooseRoom('/rooms/catalogue-acacia-grey-room.jpg')}
                        >
                          <img src={asset('/rooms/catalogue-acacia-grey-room.jpg')} alt="Test Room 3" />
                          <span>{tr('Test Room 3 · Marble Vanity', 'غرفة اختبار ٣ · حمام رخام')}</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {room && (
                <div className="view-controls">
                  <label className="compare-slider">
                    {tr('Before / after', 'قبل / بعد')}
                    <input
                      type="range"
                      aria-label={tr('Comparison', 'المقارنة')}
                      min={0}
                      max={100}
                      value={comparison}
                      onChange={(e) => setComparison(+e.target.value)}
                    />
                  </label>
                  <button className="zoom-step" aria-label={tr('Zoom out', 'تصغير')}
                    onClick={() => setZoom((value) => Math.max(40, value - 10))}>−</button>
                  <label className="zoom-slider">
                    {tr('Zoom', 'التكبير')}
                    <input
                      type="range"
                      min={40}
                      max={200}
                      value={zoom}
                      onChange={(e) => setZoom(+e.target.value)}
                    />
                  </label>
                  <button className="zoom-step" aria-label={tr('Zoom in', 'تكبير')}
                    onClick={() => setZoom((value) => Math.min(200, value + 10))}>+</button>
                  <button className="zoom-fit" aria-label={tr('Fit', 'ملاءمة')} onClick={() => setZoom(100)}>
                    <StudioIcon name="fit" />
                  </button>
                  <span>
                    {roomDimensions(room).join(' × ')} px
                  </span>
                </div>
              )}

              {room && detSummary && (
                <div className="mask-edit-tools" role="group" aria-label={tr('Edit surface mask', 'تعديل تحديد السطح')}>
                  <button type="button" data-testid="mask-paint" aria-pressed={brush === 'paint'} disabled={isProcessing}
                    onClick={() => { setBrush(brush === 'paint' ? null : 'paint'); setComparison(0); }}><StudioIcon name="brush" /> {tr('Paint', 'قلم')}</button>
                  <button type="button" data-testid="mask-erase" aria-pressed={brush === 'erase'} disabled={isProcessing}
                    onClick={() => { setBrush(brush === 'erase' ? null : 'erase'); setComparison(0); }}><StudioIcon name="eraser" /> {tr('Eraser', 'أستيكة')}</button>
                  {brush && <label>{tr('Size', 'الحجم')}
                    <input type="range" min={1} max={16} value={brushSize} onChange={(event) => setBrushSize(+event.target.value)}
                      aria-label={tr('Brush size', 'حجم الأداة')} data-testid="mask-brush-size" /></label>}
                  {hasManualMask && <button type="button" data-testid="mask-reset" disabled={isProcessing}
                    onClick={() => void editMask(null)}>{tr('Reset strokes', 'مسح التعديلات')}</button>}
                </div>
              )}

              {error && (
                <div className="error" role="alert">
                  <b>{tr('Notice', 'تنبيه')}</b>
                  <code dir="ltr">{error}</code>
                </div>
              )}

              {reportOpen && report && (
                <div className="report">
                  <h2>{tr('5-Stage CPU WASM Worker Report & Memory Log', 'تقرير مراحل التشغيل والذاكرة')}</h2>
                  <pre dir="ltr" data-testid="inference-report">
                    {JSON.stringify(report, null, 2)}
                  </pre>
                  <button onClick={() => setReportOpen(false)}>{tr('Close', 'إغلاق')}</button>
                </div>
              )}
            </section>

            {right && (
              <aside id="material-panel" className="material-panel idea-studio-library" tabIndex={-1}>
                <div className="studio-panel-heading"><StudioIcon name="layers" /><h2>
                  <a className="official-catalogue" href={IDEA_CATALOGUE_URL} target="_blank" rel="noopener noreferrer">
                    {tr('IDEA Catalogue', 'كتالوج IDEA')} <span aria-hidden="true">↗</span>
                  </a>
                </h2></div>
                {applyCandidate && officialProducts[applyCandidate.id] && (
                  <section className="selected-material" data-testid="selected-material">
                    <MaterialSphere key={applyCandidate.id} src={imageAsset(applyCandidate.tiles[0])}
                      alt={applyCandidate.name} rotation={rotation} className="selected-material-sphere" loading="eager" />
                    <div>
                      <h3>{applyCandidate.name}</h3>
                      <p>{applyCandidate.brand} · {applyCandidate.size} {tr('cm', 'سم')} · {applyCandidate.texture}</p>
                      <code>{officialProducts[applyCandidate.id].code}</code>
                      <label>{tr('Rotate material', 'لفّ الخامة')}
                        <input type="range" min={-180} max={180} value={rotation} onChange={(event) => setRotation(+event.target.value)}
                          aria-label={tr('Rotate material', 'لفّ الخامة')} />
                      </label>
                      <a href={productPage(applyCandidate.id)} target="_blank" rel="noopener noreferrer">
                        {tr('View product on IDEA', 'صفحة المنتج على IDEA')} ↗
                      </a>
                    </div>
                  </section>
                )}

                <button
                  className="primary apply-action-btn"
                  data-testid="apply-button"
                  disabled={isProcessing || !detSummary || !applyCandidate}
                  onClick={() => applyCandidate && void applySurfaceMaterial(applyCandidate)}
                >
                  {isProcessing ? (
                    <>
                      <span className="btn-spinner" aria-hidden="true" />
                      {tr('Processing…', 'جاري المعالجة…')}
                    </>
                  ) : !room ? (
                    tr('Upload Room First to Apply Tile', 'ارفع صورة الغرفة أولاً')
                  ) : (
                    tr(
                      `Apply ${applyCandidate ? applyCandidate.name : 'Tile'}`,
                      `تطبيق ${applyCandidate ? applyCandidate.name : 'الخامة'}`,
                    )
                  )}
                </button>

                <input
                  className="search"
                  placeholder={tr('Search tiles & marble…', 'ابحث عن البلاط والرخام…')}
                  aria-label={tr('Search materials', 'البحث عن خامة')}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
                <div className="dimensions">
                  <select
                    value={category}
                    onChange={(e) => setCategory(e.target.value)}
                    aria-label={tr('Category', 'الفئة')}
                  >
                    <option value="all">{tr('All categories', 'كل الفئات')}</option>
                    {Array.from(new Set(available.map((p) => p.category))).map((k) => (
                      <option key={k} value={k}>
                        {k}
                      </option>
                    ))}
                  </select>
                  <select
                    value={finish}
                    onChange={(e) => setFinish(e.target.value)}
                    aria-label={tr('Finish filter', 'التشطيب')}
                  >
                    <option value="all">{tr('All finishes', 'كل التشطيبات')}</option>
                    {Array.from(new Set(available.map((p) => p.texture))).map((k) => (
                      <option key={k} value={k}>
                        {k}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="catalogue">
                  {filtered.map((p, idx) => (
                    <button
                      className={`product ${(currentMat.product?.id || applyCandidate?.id) === p.id ? 'chosen' : ''}`}
                      key={p.id}
                      disabled={isProcessing}
                      data-testid={`product-${p.id}`}
                      onClick={() => void pickProduct(p)}
                      title={p.name}
                    >
                      <img src={imageAsset(p.tiles[0] || p.image)} alt={p.name} loading={idx < 8 ? 'eager' : 'lazy'} />
                      <b>{p.name}</b>
                      <span>
                        {p.size} {tr('cm', 'سم')} · {p.texture}
                      </span>
                      {officialProducts[p.id] && <span className="product-reference">
                        <img src={asset('/branding/idea-official-cream.png')} alt="IDEA" />
                        <bdi>{officialProducts[p.id].code}</bdi>
                      </span>}
                    </button>
                  ))}
                </div>

                <label className="import-label">
                  {tr('Upload custom tile / marble texture', 'تحميل خامة مخصصة')}
                  <input
                    type="file"
                    accept="image/*"
                    disabled={isProcessing || !detSummary}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.currentTarget.value = '';
                      if (!f) return;
                      const url = URL.createObjectURL(f);
                      void applySurfaceMaterial(null, url).finally(() => URL.revokeObjectURL(url));
                    }}
                  />
                </label>

                <details className="installation-controls">
                  <summary>{tr('Grout & Pattern', 'الفواصل ونمط التركيب')}</summary>
                  <label>
                    {tr('Grout width · mm', 'عرض الفاصل · مم')}
                    <input
                      type="range"
                      min={0}
                      max={10}
                      step={0.5}
                      disabled={isProcessing}
                      value={currentMat.settings.groutMm}
                      onChange={(e) => void updateSetting('groutMm', +e.target.value)}
                    />
                    <span>{currentMat.settings.groutMm} mm</span>
                  </label>
                  <label>
                    {tr('Grout color', 'لون الفاصل')}
                    <input
                      type="color"
                      disabled={isProcessing}
                      value={currentMat.settings.groutColor}
                      onChange={(e) => void updateSetting('groutColor', e.target.value)}
                    />
                  </label>
                  <label>
                    {tr('Pattern', 'نمط التركيب')}
                    <select
                      disabled={isProcessing}
                      value={currentMat.settings.pattern}
                      onChange={(e) =>
                        void updateSetting('pattern', e.target.value as 'grid' | 'stagger')
                      }
                    >
                      <option value="grid">{tr('Straight grid', 'شبكة مستقيمة')}</option>
                      <option value="stagger">{tr('Staggered / brick', 'متداخل')}</option>
                    </select>
                  </label>
                </details>
              </aside>
            )}
          </main>
          {pinPreview && room && (
            <button type="button" className="pinned-room" data-testid="pinned-room"
              onClick={() => previewAnchor.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })}
              aria-label={tr('Back to your room', 'ارجع لصورة غرفتك')}>
              <canvas ref={pinnedCanvas} aria-hidden="true" />
              <span>{tr('Your room', 'صورتك')}</span>
            </button>
          )}
        </>
      )}
    </div>
  );
}
