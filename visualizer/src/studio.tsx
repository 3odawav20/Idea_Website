import type { BrushPoint, MaskBrush } from './engine/pipeline/manualMaskBrush';
import React, { useEffect, useRef, useState } from 'react';
import { LicensesView } from './LicensesView';
import type { PipelineReport, SurfaceKind, TileInstallationSettings } from './engine/pipeline/types';
import { DEFAULT_EDGE_TUNING, EDGE_LIMITS, SURFACE_TINT, type EdgeTuning } from './engine/pipeline/edgeTuning';
import type { TransferableRaster } from './engine/pipeline/rgbaUtil';
import { productColours } from './catalogueFacets';
import { visualizerWordmark } from './brandingWordmark';
import './studio.css';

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
const MAX_MOBILE_PHOTO_DIM = 1280;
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
    context.imageSmoothingEnabled = true; context.imageSmoothingQuality = "high"; context.drawImage(photo, 0, 0, width, height);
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
    localStorage.getItem('idea.lang') === 'ar' ? 'ar' : 'en',
  );
  const [dark, setDark] = useState(() => localStorage.getItem('idea.theme') !== 'light');
  const tr = (en: string, ar: string) => (lang === 'ar' ? ar : en);

  const [room, setRoom] = useState<RoomPhoto | null>(null);
  const requestedProduct = useRef(new URLSearchParams(window.location.search).get('product'));
  const [selected, setSelected] = useState<SurfaceKind>('floor');
  const [showMask, setShowMask] = useState(true);
  const [edgeTuning, setEdgeTuning] = useState<EdgeTuning>(DEFAULT_EDGE_TUNING);
  const [isProcessing, setIsProcessing] = useState(false);
  const [stage, setStage] = useState('idle');
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const [catalogue, setCatalogue] = useState<Product[]>([]);
  const [catalogueQuery, setCatalogueQuery] = useState('');
  const [catalogueCategory, setCatalogueCategory] = useState('all');
  const [catalogueUsage, setCatalogueUsage] = useState('all');
  const [catalogueFinish, setCatalogueFinish] = useState('all');
  const [catalogueSize, setCatalogueSize] = useState('all');
  const [catalogueColour, setCatalogueColour] = useState('all');
  const [catalogueLook, setCatalogueLook] = useState('all');
  const [pendingProduct, setPendingProduct] = useState<Product | null>(null);
  const [comparison, setComparison] = useState(0);
  const [zoom, setZoom] = useState(100);
  const [report, setReport] = useState<PipelineReport | null>(null);
  const [detSummary, setDetSummary] = useState<DetectionSummary | null>(null);
  const [reportOpen, setReportOpen] = useState(false);
  const [brushMode, setBrushMode] = useState<'hand' | MaskBrush['mode']>('hand');
  const [brushSize, setBrushSize] = useState(7);
  const [brushFeather, setBrushFeather] = useState(55);
  const strokeRef = useRef<{ id: number; surface: SurfaceKind; brush: MaskBrush } | null>(null);
  const brushCursorRef = useRef<HTMLSpanElement>(null);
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

      if (msg.type === 'highlight-updated') {
        if (msg.buffer instanceof ArrayBuffer) {
          paintTransferredFrame(msg.width, msg.height, msg.buffer);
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
      strokeRef.current = null;
      setBrushMode('hand');
      setDetSummary(null);
      setReport(null);
      setSelected(pendingProduct && !allowsSurface(pendingProduct, 'floor') &&
        allowsSurface(pendingProduct, 'wall') ? 'wall' : 'floor');
      setShowMask(true);
      edgeRequestRef.current = { id: 0, settings: DEFAULT_EDGE_TUNING };
      appliedEdgesRef.current = DEFAULT_EDGE_TUNING;
      setEdgeTuning(DEFAULT_EDGE_TUNING);
      setComparison(0);
      setStage('stage1');
      setProgress(0.05);
      setRoom(photo);

      await runLockedWorkerJob(async (jobId) => {
        const handheld = window.matchMedia('(max-width: 768px), (pointer: coarse)').matches;
        const inference = await snapshotForWorker(photo, handheld ? 512 : MAX_INFERENCE_DIM);
        const full = await snapshotForWorker(photo);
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

  async function applySurfaceMaterial(
    product: Product | null,
    customTileUrl?: string,
    targetSurface: SurfaceKind = selected,
  ) {
    if (isProcessingRef.current || !room || !detSummary) return;

    const accepted = targetSurface === 'floor' ? detSummary.floorAccepted : detSummary.wallAccepted;
    if (!accepted) {
      const reason =
        targetSurface === 'floor' ? detSummary.floorRejectionReason : detSummary.wallRejectionReason;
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
      const target = surfaceMaterials.current[targetSurface];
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
          surface: targetSurface,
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
    if (isProcessingRef.current || !product.tiles?.length) return;
    const targetSurface = allowsSurface(product, selected)
      ? selected
      : allowsSurface(product, 'floor')
        ? 'floor'
        : allowsSurface(product, 'wall')
          ? 'wall'
          : null;
    if (!targetSurface) return;
    if (targetSurface !== selected) setSelected(targetSurface);
    setPendingProduct(product);
    surfaceMaterials.current[targetSurface].product = product;
    bump((v) => v + 1);
    if (room && detSummary) {
      await applySurfaceMaterial(product, undefined, targetSurface);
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
  const catalogueCategories = [{key:'tiles',label:tr('Tiles','بلاط')},{key:'ceramics',label:tr('Ceramics','سيراميك')},{key:'porcelain',label:tr('Porcelain','بورسلين')},{key:'marble',label:tr('Natural marble','رخام طبيعي')}];
  const catalogueUsages = Array.from(new Set(catalogue.flatMap(p=>p.types || []))).sort();
  const catalogueSizes = Array.from(new Set(catalogue.map(p=>p.size.toLowerCase()))).sort((a,b)=>a.localeCompare(b,undefined,{numeric:true}));
  const catalogueFinishes = Array.from(new Set(catalogue.flatMap(p=>(p.texture || '').split('/').map(v=>v.trim()).filter(Boolean)))).sort();
  const looks = [
    {key:'marble',label:tr('Marble look','شكل الرخام'),pattern:/\b(marble|calacatta|carrara|statuario|onyx|travertin\w*|marfil|crema|emperador|venato|marmo|arabescato|alpino)\b/i},
    {key:'wood',label:tr('Wood / Parquet look','شكل الخشب والباركيه'),pattern:/\b(wood|oak|walnut|cedar|timber|plank|parquet|teak|pine|bamboo|acacia|forest|chestnut|mahogany)\b/i},
    {key:'stone',label:tr('Stone / Cement look','شكل الحجر والأسمنت'),pattern:/\b(stone|sandstone|slate|granite|basalt|quartz|concrete|cement|cemento|rock|canyon|lava|cliff|terrazzo|pebble|terra|soil|mineral)\b/i},
    {key:'decor',label:tr('Mosaic / Decor','موزاييك وزخارف'),pattern:/\b(mosaic|decor|geometric|hex|chevron|floral|vintage|moroccan|patchwork|wave|fluted|trapeze)\b/i},
  ];
  const colours = [
    {key:'grey',label:tr('Grey','رمادي'),pattern:/\b(grey|gray|greyish)\b/i},
    {key:'beige',label:tr('Beige','بيج'),pattern:/\b(beige|cream|crema|sand)\b/i},
    {key:'white',label:tr('White / Ivory','أبيض وعاجي'),pattern:/\b(white|offwhite|off\s+white|ivory)\b/i},
    {key:'brown',label:tr('Brown / Cafe','بني وكافيه'),pattern:/\b(brown|cafe|walnut|havan)\b/i},
    {key:'black',label:tr('Black','أسود'),pattern:/\bblack\b/i},
    {key:'blue',label:tr('Blue / Teal','أزرق وبترولي'),pattern:/\b(blue|celeste|teal|aquamarine)\b/i},
    {key:'green',label:tr('Green','أخضر'),pattern:/\b(green|olive)\b/i},
    {key:'red',label:tr('Red / Terracotta','أحمر وتيراكوتا'),pattern:/\b(red|cotto|copper|mauve)\b/i},
    {key:'gold',label:tr('Gold / Yellow','ذهبي وأصفر'),pattern:/\b(gold|yellow)\b/i},
  ];
  const normalizedQuery = catalogueQuery.trim().toLocaleLowerCase(lang === 'ar' ? 'ar' : 'en');
  const visibleProducts = catalogue.filter(product => {
    if (!product.tiles?.length) return false;
    if (catalogueCategory !== 'all' && (catalogueCategory === 'tiles' ? !['ceramics','porcelain','tiles'].includes(product.category) : product.category !== catalogueCategory)) return false;
    if (catalogueUsage !== 'all' && !product.types.includes(catalogueUsage)) return false;
    if (catalogueFinish !== 'all' && !(product.texture || '').split('/').some(v=>v.trim()===catalogueFinish)) return false;
    if (catalogueSize !== 'all' && product.size.toLowerCase()!==catalogueSize) return false;
    const colour=(productColours[product.id] || []).join(' ');
    if (catalogueColour !== 'all' && (catalogueColour==='other' ? colours.some(v=>v.pattern.test(colour)) : !colours.find(v=>v.key===catalogueColour)?.pattern.test(colour))) return false;
    if (catalogueLook !== 'all' && !looks.find(v=>v.key===catalogueLook)?.pattern.test(product.name+' '+product.texture)) return false;
    return !normalizedQuery || [product.name,product.brand,product.category,product.size,product.texture,colour,...(product.types||[])].join(' ').toLocaleLowerCase(lang==='ar'?'ar':'en').includes(normalizedQuery);
  });
  const usageLabel=(v:string)=>({'Floor':tr('Floor','أرضيات'),'Wall':tr('Wall','حوائط'),'Bathroom':tr('Bathroom','حمام'),'Kitchen':tr('Kitchen','مطبخ'),'Outdoor - Floor':tr('Outdoor floor','أرضيات خارجية'),'Outdoor - Wall':tr('Outdoor wall','حوائط خارجية')}[v]||v);
  const finishLabel=(v:string)=>({'Matt':tr('Matte','مط'),'Glossy':tr('Glossy','لامع'),'Nature':tr('Natural','طبيعي'),'High Resistance':tr('High resistance','مقاومة عالية'),'Anti Slip':tr('Anti-slip','مانع انزلاق')}[v]||v);
  const resetFilters=()=>{setCatalogueQuery('');setCatalogueCategory('all');setCatalogueUsage('all');setCatalogueFinish('all');setCatalogueSize('all');setCatalogueColour('all');setCatalogueLook('all');};
  const activeFacetCount=[catalogueCategory,catalogueUsage,catalogueFinish,catalogueSize,catalogueColour,catalogueLook].filter(v=>v!=='all').length;
  const applyCandidate =
    pendingProduct && allowsSurface(pendingProduct, selected)
      ? pendingProduct
      : currentMat.product || available[0] || null;

  const stageLabel: Record<string, string> = {
    idle: tr('Ready for your room', 'جاهز لصورتك'),
    'loading-models': tr('Preparing the room analysis…', 'بنجهّز تحليل الغرفة…'),
    stage1: tr('Detecting surfaces…', 'بنحدد الأرضية والحوائط…'),
    'stage2-wall': tr('Identifying walls…', 'بنحدد الحوائط…'),
    'stage2-floor': tr('Identifying the floor…', 'بنحدد الأرضية…'),
    'stage2-furniture': tr('Protecting furniture and rugs…', 'جاري المعالجة… حماية الأثاث والسجاد'),
    applying: tr('Applying the material…', 'جاري المعالجة… تطبيق الخامة'),
    complete: tr('Automatic detection complete · select or apply a tile', 'اكتمل التحليل · اختر خامة'),
    error: tr('Analysis stopped · see the message below', 'توقفت المعالجة'),
  };

  const editingMask = !!room && !!detSummary && left && brushMode !== 'hand' && comparison === 0;
  function brushPoint(e: React.PointerEvent): BrushPoint | null {
    const rect = displayRef.current?.getBoundingClientRect();
    if (!rect?.width || !rect.height) return null;
    return { x: (e.clientX - rect.left) / rect.width, y: (e.clientY - rect.top) / rect.height };
  }
  function moveMaskBrush(e: React.PointerEvent<HTMLDivElement>) {
    const point = brushPoint(e);
    if (!point) return;
    const cursor = brushCursorRef.current;
    if (cursor) {
      cursor.style.left = `${point.x * 100}%`;
      cursor.style.top = `${point.y * 100}%`;
      cursor.style.visibility = 'visible';
      const rect = displayRef.current!.getBoundingClientRect();
      cursor.style.width = `${Math.min(rect.width, rect.height) * brushSize / 100}px`;
    }
    const stroke = strokeRef.current;
    if (stroke?.id === e.pointerId && stroke.brush.points.length < 1023) {
      const last = stroke.brush.points.at(-1)!;
      if (Math.hypot(last.x-point.x,last.y-point.y) > .002) stroke.brush.points.push(point);
    }
  }
  function beginMaskStroke(e: React.PointerEvent<HTMLDivElement>) {
    if (brushMode === 'hand' || isProcessingRef.current || !e.isPrimary || e.button !== 0) return;
    const point = brushPoint(e);
    if (!point) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    strokeRef.current = {id:e.pointerId, surface:selected, brush:{
      points:[point], mode:brushMode, radius:brushSize/200, feather:brushFeather/100,
    }};
    moveMaskBrush(e);
  }
  function finishMaskStroke(e: React.PointerEvent<HTMLDivElement>) {
    const stroke = strokeRef.current;
    if (!stroke || stroke.id !== e.pointerId) return;
    const point = brushPoint(e);
    if (point) stroke.brush.points.push(point);
    strokeRef.current = null;
    void sendMaskBrush(stroke.surface, stroke.brush);
  }
  async function sendMaskBrush(surface: SurfaceKind, brush?: MaskBrush) {
    await runLockedWorkerJob(async jobId => ({
      message:{ type:'brush-mask', jobId, surface, brush }, transfer:[],
    }));
  }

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

  return (
    <div className={`studio ${dark ? 'night' : 'day'}`} dir={lang === 'ar' ? 'rtl' : 'ltr'}>
      <header className="topbar idea-studio-commandbar">
        <div className="identity">
          <a href="/" aria-label="IDEA Home" style={{display:"inline-flex",alignItems:"center",flexShrink:0}}><img className="brand" src={asset('/branding/idea-official-cream.png')} alt="IDEA" /></a>
          <img
            className="wordmark"
            src={visualizerWordmark}
            alt={tr('AI Visualizer', 'عارض الخامات بالذكاء الاصطناعي')}
          />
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
          <button
            className="quick-room"
            disabled={isProcessing}
            data-testid="quick-room-1"
            onClick={() => void chooseRoom('/rooms/location test .png')}
          >
            {tr('Room 1', 'غرفة ١')}
          </button>
          <button
            className="quick-room"
            disabled={isProcessing}
            data-testid="quick-room-2"
            onClick={() => void chooseRoom('/rooms/catalogue-acacia-floor-room.jpg')}
          >
            {tr('Room 2', 'غرفة ٢')}
          </button>
          <button
            className="quick-room"
            disabled={isProcessing}
            data-testid="quick-room-3"
            onClick={() => void chooseRoom('/rooms/catalogue-acacia-grey-room.jpg')}
          >
            {tr('Room 3', 'غرفة ٣')}
          </button>
          <button
            disabled={!room || view !== 'studio' || isProcessing}
            onClick={() => setComparison((v) => (v === 100 ? 0 : 100))}
          >
            {tr('Original', 'الأصل')}
          </button>
          <button className="toolbar-export" disabled={!room || view !== 'studio' || isProcessing} onClick={exportPng}>
            {tr('Export PNG', 'تصدير PNG')}
          </button>
          <button
            className={view === 'licenses' ? 'selected' : ''}
            onClick={() => {
              const next = view === 'licenses' ? 'studio' : 'licenses';
              setView(next);
              window.location.hash = next === 'licenses' ? 'licenses' : '';
            }}
          >
            {tr('Licenses', 'التراخيص')}
          </button>
          <button className="language-button" onClick={() => setLang(lang === 'en' ? 'ar' : 'en')}>
            {lang === 'en' ? 'العربية' : 'English'}
          </button>
          <button className="theme-button" onClick={() => setDark(!dark)} aria-pressed={dark} aria-label={tr('Toggle theme', 'تبديل المظهر')}>
            {dark ? tr('Light', 'فاتح') : tr('Dark', 'داكن')}
          </button>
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
              <button onClick={() => setLeft(!left)}>{tr('Surfaces', 'الأسطح')}</button>
              <button onClick={() => setRight(!right)}>{tr('Materials', 'الخامات')}</button>
              <button className="report-toggle" onClick={() => setReportOpen(!reportOpen)}>
                {tr('Pipeline report', 'تقرير التحليل')}
              </button>
            </div>
          </div>

          <main
            className={`workspace ${left ? '' : 'no-left'} ${right ? '' : 'no-right'}`}
            dir="ltr"
          >
            {left && (
              <aside className="surface-panel" dir={lang === 'ar' ? 'rtl' : 'ltr'}>
                <h2>{tr('Automatic Surfaces', 'الأسطح التلقائية')}</h2>
                <button
                  className="primary apply-action-btn"
                  disabled={isProcessing}
                  onClick={() => uploadRef.current?.click()}
                >
                  {isProcessing ? tr('Processing…', 'جاري المعالجة…') : tr('Upload Room Photo', 'تحميل صورة الغرفة')}
                </button>
                <div className="surface-tabs">
                  {(['floor', 'wall'] as SurfaceKind[]).map((key) => (
                    <button
                      key={key}
                      disabled={isProcessing}
                      className={selected === key ? 'selected' : ''}
                      aria-pressed={selected === key}
                      onClick={() => {
                        setSelected(key);
                        const nextDefault = catalogue.find((p) => allowsSurface(p, key) && p.tiles?.length) || null;
                        setPendingProduct(surfaceMaterials.current[key].product || nextDefault);
                      }}
                    >
                      {key === 'floor' ? tr('Floor', 'الأرضية') : tr('Walls', 'الحوائط')}
                    </button>
                  ))}
                </div>

                <p className="surface-hint">
                  {tr(
                    'Floor and wall detection runs in the background and protects furniture.',
                    'تتم المعالجة تدريجيًا في الخلفية: الحوائط أولاً ثم الأرضية ثم حماية الأثاث.',
                  )}
                </p>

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
                    <b>{tr('Surface could not be confirmed', 'لم نتأكد من تحديد السطح')}</b>
                    <span>{tr('Try a clearer photo of this surface.', 'جرّب صورة أوضح للسطح.')}</span>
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
                {room && detSummary && (
                  <section className="mask-brush-controls" aria-labelledby="mask-brush-heading">
                    <h3 id="mask-brush-heading">{tr('Edit selected area', 'تعديل تحديد السطح')}</h3>
                    <div className="mask-brush-tools">
                      <button type="button" data-testid="mask-hand" disabled={isProcessing}
                        aria-pressed={brushMode === 'hand'} onClick={() => setBrushMode('hand')}>{tr('Move / scroll', 'تحريك وتمرير')}</button>
                      <button type="button" data-testid="mask-reset" disabled={isProcessing}
                        onClick={() => void sendMaskBrush(selected)}>{tr('Reset edits', 'إلغاء الرسم اليدوي')}</button>
                      <button type="button" data-testid="mask-erase" disabled={isProcessing}
                        aria-pressed={brushMode === 'erase'} onClick={() => { setComparison(0); setBrushMode('erase'); }}>{tr('Eraser', 'ممحاة')}</button>
                      <button type="button" data-testid="mask-add" disabled={isProcessing}
                        aria-pressed={brushMode === 'add'} onClick={() => { setComparison(0); setBrushMode('add'); }}>{tr('Add brush', 'قلم إضافة')}</button>
                    </div>
                    <p className="helper">{tr('Edits affect the selected surface. Use Move / scroll to navigate the preview.', 'الرسم على السطح المحدد فقط. اختار تحريك وتمرير عشان تحرّك المعاينة.')}</p>
                    <label>{tr('Brush size', 'حجم الفرشة')} <bdi>{brushSize}%</bdi>
                      <input type="range" min={2} max={30} value={brushSize}
                        onChange={e => setBrushSize(+e.currentTarget.value)} />
                    </label>
                    <label>{tr('Edge fade', 'تدرّج الحافة')} <bdi>{brushFeather}%</bdi>
                      <input type="range" min={0} max={100} value={brushFeather}
                        onChange={e => setBrushFeather(+e.currentTarget.value)} />
                    </label>
                  </section>
                )}
              </aside>
            )}

            <section
              className="viewport"
              dir={lang === 'ar' ? 'rtl' : 'ltr'}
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
              <div className={`room-area${room ? ' has-room' : ''}`}>
                <div className="image-wrap" dir={lang === 'ar' ? 'rtl' : 'ltr'} style={{ width: `${zoom}%` }}>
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
                  {editingMask && (
                    <div data-testid="mask-input" className="mask-brush-input"
                      onPointerDown={beginMaskStroke} onPointerMove={moveMaskBrush}
                      onPointerUp={finishMaskStroke}
                      onPointerCancel={() => { strokeRef.current = null; }}
                      onPointerLeave={() => { if (brushCursorRef.current) brushCursorRef.current.style.visibility = 'hidden'; }}>
                      <span ref={brushCursorRef} className="mask-brush-cursor" aria-hidden="true"
                        />
                    </div>
                  )}
                  {room && comparison > 0 && comparison < 100 && (
                    <div className="compare-line" style={{ left: `${comparison}%` }} />
                  )}
                  {!room && (
                    <div className="welcome welcome-compact">
                      <h1>{tr('Automatic Room Tile & Marble Visualizer', 'عارض البلاط والرخام التلقائي للغرف')}</h1>
                      <p>
                        {tr(
                          'Upload a room photo (or choose a test room below), then choose a tile or marble product from the materials library.',
                          'ارفع صورة غرفتك أو اختر غرفة اختبار بالأسفل، ثم اختر البلاط أو الرخام من مكتبة الخامات.',
                        )}
                      </p>
                      <button
            className="primary toolbar-upload"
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
                  <label>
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
                  <label>
                    {tr('Zoom', 'التكبير')}
                    <input
                      type="range"
                      min={40}
                      max={200}
                      value={zoom}
                      onChange={(e) => setZoom(+e.target.value)}
                    />
                  </label>
                  <button onClick={() => setZoom(100)}>{tr('Fit', 'ملاءمة')}</button>
                  <span>
                    {roomDimensions(room).join(' × ')} px
                  </span>
                </div>
              )}

              {error && (
                <div className="error" role="alert">
                  <b>{tr('Notice', 'تنبيه')}</b>
                  <span>{tr('We could not complete this step. Try again or use a clearer room photo.', 'ما قدرناش نكمّل الخطوة. جرّب تاني أو استخدم صورة أوضح للغرفة.')}</span>
                </div>
              )}

              {reportOpen && report && (
                <div className="report">
                  <div className="report-header">
                    <h2>{tr('Room analysis', 'تقرير مراحل التشغيل والذاكرة')}</h2>
                    <button type="button" onClick={() => setReportOpen(false)}>{tr('Close', 'إغلاق')}</button>
                  </div>
                  <pre dir="ltr" data-testid="inference-report">
                    {JSON.stringify({
                      [tr('Duration (seconds)', 'المدة (ثواني)')]: Math.round(report.total_detection_ms / 100) / 10,
                      [tr('Floor recognized', 'تم تحديد الأرضية')]: report.floorAccepted ? tr('Yes','نعم') : tr('No','لا'),
                      [tr('Walls recognized', 'تم تحديد الحوائط')]: report.wallAccepted ? tr('Yes','نعم') : tr('No','لا'),
                    }, null, 2)}
                  </pre>
                </div>
              )}
            </section>

            {right && (
              <aside className="material-panel idea-studio-library" id="material-panel" dir={lang === 'ar' ? 'rtl' : 'ltr'}>
                <div className="material-panel-header">
                  <div>
                    <span className="panel-kicker">{tr('IDEA collection', 'مجموعة IDEA')}</span>
                    <h2>{tr('Materials & products', 'الخامات والمنتجات')}</h2>
                  </div>
                  <span className="catalogue-count" aria-label={tr(`${visibleProducts.length} products`, `${visibleProducts.length} منتج`)}>
                    {visibleProducts.length}
                  </span>
                </div>

                <div className="catalogue-filters">
                  <label className="catalogue-search">
                    <span>{tr('Search products', 'البحث في المنتجات')}</span>
                    <input
                      className="search"
                      type="search"
                      value={catalogueQuery}
                      placeholder={tr('Name, brand, size…', 'الاسم، العلامة، المقاس…')}
                      autoComplete="off"
                      onChange={(event) => setCatalogueQuery(event.currentTarget.value)}
                    />
                  </label>
                  <details className="facet-controls">
                    <summary data-testid="material-filters">{tr('Filters','الفلاتر')} {activeFacetCount ? '('+activeFacetCount+')' : ''}</summary>
                    <div className="facet-grid">
                      <label><span>{tr('Material','الخامة')}</span><select data-testid="facet-category" value={catalogueCategory} onChange={e=>setCatalogueCategory(e.currentTarget.value)}><option value="all">{tr('All materials','كل الخامات')}</option>{catalogueCategories.map(v=><option key={v.key} value={v.key}>{v.label}</option>)}</select></label>
                      <label><span>{tr('Surface / Use','الاستخدام')}</span><select data-testid="facet-usage" value={catalogueUsage} onChange={e=>setCatalogueUsage(e.currentTarget.value)}><option value="all">{tr('All uses','كل الاستخدامات')}</option>{catalogueUsages.map(v=><option key={v} value={v}>{usageLabel(v)}</option>)}</select></label>
                      <label><span>{tr('Finish','التشطيب')}</span><select data-testid="facet-finish" value={catalogueFinish} onChange={e=>setCatalogueFinish(e.currentTarget.value)}><option value="all">{tr('All finishes','كل التشطيبات')}</option>{catalogueFinishes.map(v=><option key={v} value={v}>{finishLabel(v)}</option>)}</select></label>
                      <label><span>{tr('Size (cm)','المقاس (سم)')}</span><select data-testid="facet-size" value={catalogueSize} onChange={e=>setCatalogueSize(e.currentTarget.value)}><option value="all">{tr('All sizes','كل المقاسات')}</option>{catalogueSizes.map(v=><option key={v} value={v}>{v}</option>)}</select></label>
                      <label><span>{tr('Colour','اللون')}</span><select data-testid="facet-colour" value={catalogueColour} onChange={e=>setCatalogueColour(e.currentTarget.value)}><option value="all">{tr('All colours','كل الألوان')}</option>{colours.map(v=><option key={v.key} value={v.key}>{v.label}</option>)}<option value="other">{tr('Other / unspecified','أخرى / غير محدد')}</option></select></label>
                      <label><span>{tr('Look','الشكل')}</span><select data-testid="facet-look" value={catalogueLook} onChange={e=>setCatalogueLook(e.currentTarget.value)}><option value="all">{tr('All looks','كل الأشكال')}</option>{looks.map(v=><option key={v.key} value={v.key}>{v.label}</option>)}</select></label>
                    </div>
                    <button type="button" className="clear-filters" data-testid="clear-filters" onClick={resetFilters}>{tr('Clear filters','مسح الفلاتر')}</button>
                  </details>
                </div>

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
                    <span className="measurement"><bdi>{currentMat.settings.groutMm}</bdi> {tr('mm', 'مم')}</span>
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
                <div className="catalogue" role="list" aria-label={tr('IDEA materials', 'خامات IDEA')}>
                  {visibleProducts.map((product) => {
                    const chosen = pendingProduct?.id === product.id ||
                      surfaceMaterials.current.floor.product?.id === product.id ||
                      surfaceMaterials.current.wall.product?.id === product.id;
                    return (
                      <button
                        key={product.id}
                        type="button"
                        role="listitem"
                        className={`product ${chosen ? 'chosen' : ''}`}
                        aria-pressed={chosen}
                        disabled={isProcessing}
                        data-product-id={product.id}
                        onClick={() => void pickProduct(product)}
                      >
                        <span className="product-image">
                          <img src={imageAsset(product.image || product.tiles[0])} alt="" loading="lazy" decoding="async" />
                          {chosen && <span className="product-check" aria-hidden="true" />}
                        </span>
                        <span className="product-copy">
                          <b>{product.name}</b>
                          <span>{[product.brand, product.size].filter(Boolean).join(' · ')}</span>
                          <span className="product-surfaces">
                            {(product.types || []).slice(0, 2).join(' / ')}
                          </span>
                        </span>
                      </button>
                    );
                  })}
                  {!visibleProducts.length && (
                    <p className="empty-catalogue" role="status">
                      {tr('No products match your search.', 'لا توجد منتجات مطابقة للبحث.')}
                    </p>
                  )}
                </div>
              </aside>
            )}
          </main>
        </>
      )}
    </div>
  );
}
