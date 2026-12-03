import type { BrushPoint, MaskBrush } from './engine/pipeline/manualMaskBrush';
import { sampleRoomIdFromAssetPath } from './engine/pipeline/sampleRoomMasks';
import React, { useEffect, useRef, useState } from 'react';
import { LicensesView } from './LicensesView';
import type { PipelineReport, SurfaceKind, TileInstallationSettings } from './engine/pipeline/types';
import { DEFAULT_EDGE_TUNING, EDGE_LIMITS, SURFACE_TINT, type EdgeTuning } from './engine/pipeline/edgeTuning';
import type { TransferableRaster } from './engine/pipeline/rgbaUtil';
import { productColours } from './catalogueFacets';
import { visualizerWordmark } from './brandingWordmark';
import { MobileRoomLoader, isAppleMobile } from './MobileRoomLoader';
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
const MOBILE_PHASE_TIMEOUT_MS = 240_000;
const MOBILE_JOB_MAX_MS = 600_000;
const messageIsRoomFailure = (text: string) => /Web Worker crashed|out.of.memory|\bOOM\b|allocation failed|failed to allocate|cannot enlarge memory|wasm memory/i.test(text);
const MAX_INFERENCE_DIM = 1024;
const MAX_MOBILE_PHOTO_DIM = 1280;
const RECOVERY_PHOTO_DIM = 960;
const MOBILE_TEXTURE_DIM = 1024;
const isHandheldPreview = () => isAppleMobile() ||
  window.matchMedia('(max-width: 768px), (pointer: coarse)').matches;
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

function normalizeRoomSize(image: RoomPhoto, lowMemory = false): RoomPhoto {
  const [width, height] = roomDimensions(image);
  const maxSide = lowMemory ? RECOVERY_PHOTO_DIM : isHandheldPreview() ? MAX_MOBILE_PHOTO_DIM : Infinity;
  const scale = Math.min(1, maxSide / Math.max(width, height));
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
    localStorage.getItem('idea-language') === 'ar' ? 'ar' : 'en',
  );
  const [dark, setDark] = useState(() => localStorage.getItem('idea.theme') === 'dark');
  const tr = (en: string, ar: string) => (lang === 'ar' ? ar : en);

  const [room, setRoom] = useState<RoomPhoto | null>(null);
  const requestedProduct = useRef(new URLSearchParams(window.location.search).get('product'));
  const [selected, setSelected] = useState<SurfaceKind>('floor');
  const [showMask, setShowMask] = useState(true);
  const [edgeTuning, setEdgeTuning] = useState<EdgeTuning>(DEFAULT_EDGE_TUNING);
  const [isProcessing, setIsProcessing] = useState(false);
  const [roomLoading,setRoomLoading] = useState(false);
  const roomLoadingRef = useRef(false);
  const mobileRoomLoader = isAppleMobile() && roomLoading;
  const [stage, setStage] = useState('idle');
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState('');
  const [roomRecovery, setRoomRecovery] = useState<'download' | 'memory' | null>(null);
  const roomSourceRef = useRef('');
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
  const [brushMode, setBrushMode] = useState<'hand' | MaskBrush['mode']>('hand');
  const [brushSize, setBrushSize] = useState(7);
  const [brushFeather, setBrushFeather] = useState(55);
  const strokeRef = useRef<{ id: number; surface: SurfaceKind; brush: MaskBrush } | null>(null);
  const brushCursorRef = useRef<HTMLSpanElement>(null);
  const [left, setLeft] = useState(true);
  const [right, setRight] = useState(true);
  const [materialsExpanded, setMaterialsExpanded] = useState(false);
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
    Map<number, { resolve: () => void; reject: (err: Error) => void; armInferenceTimeout: (fromProgress?: boolean) => void }>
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
        setProgress(p => Math.max(p,0.04));
        return;
      }

      if (msg.type === 'inference-started') {
        runtimeReadyRef.current = true;
        const pending = pendingJobResolveRef.current.get(msg.jobId);
        pending?.armInferenceTimeout(false);
        return;
      }

      if (msg.type === 'progress') {
        setStage(msg.stage);
        setProgress(p => Math.max(p,msg.value));
        pendingJobResolveRef.current.get(msg.jobId)?.armInferenceTimeout(true);
        return;
      }

      if (msg.type === 'progressive-frame') {
        if (msg.buffer instanceof ArrayBuffer) {
          paintTransferredFrame(msg.width, msg.height, msg.buffer);
        }
        if (msg.phase === 'wall' && typeof msg.wallAccepted === 'boolean') {
          setStage('stage2-wall');
          setProgress(p => Math.max(p,0.58));
          setDetSummary((prev) => ({
            floorAccepted: prev?.floorAccepted ?? false,
            floorIoU: prev?.floorIoU ?? 0,
            floorRejectionReason: prev?.floorRejectionReason,
            wallAccepted: msg.wallAccepted,
            wallIoU: msg.wallIoU,
          }));
        } else if (msg.phase === 'floor' && typeof msg.floorAccepted === 'boolean') {
          setStage('stage2-floor');
          setProgress(p => Math.max(p,0.84));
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

    const rejectWorker = (detail?: string) => {
      const err = new Error(detail ? `Web Worker crashed: ${detail}` : 'Web Worker crashed');
      for (const [, p] of pendingJobResolveRef.current) {
        p.reject(err);
      }
      pendingJobResolveRef.current.clear();
      for (const finish of pendingMaskExportRef.current.values()) finish(null);
      pendingMaskExportRef.current.clear();
    };
    w.onerror = (ev) => rejectWorker(ev.message);
    w.onmessageerror = () => rejectWorker('invalid worker response');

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
    let hardTimeout: ReturnType<typeof setTimeout> | null = null;
    let processingRoom = false;

    try {
      const worker = ensureWorker();
      const { message, transfer } = await payloadBuilder(jobId);
      const perfMem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
      message.mainJsHeapBytes = perfMem?.usedJSHeapSize ?? 0;

      processingRoom = message.type === 'process-room';
      const mobileRoomJob = processingRoom && (isAppleMobile() || /Android|Mobile/i.test(navigator.userAgent));
      const timeoutPromise = new Promise<never>((_, reject) => {
        if (mobileRoomJob) hardTimeout=setTimeout(()=>reject(new Error('PROCESSING_TIMEOUT_15S')), MOBILE_JOB_MAX_MS);
        const initialWaitMs = mobileRoomJob ? MOBILE_PHASE_TIMEOUT_MS : runtimeReadyRef.current ? JOB_TIMEOUT_MS : MODEL_DOWNLOAD_TIMEOUT_MS;
        timeoutHandle = setTimeout(() => {
          reject(new Error('PROCESSING_TIMEOUT_15S'));
        }, initialWaitMs);
      });

      const jobPromise = new Promise<void>((resolve, reject) => {
        const armInferenceTimeout = (fromProgress = false) => {
          if (fromProgress && !mobileRoomJob) return;
          if (timeoutHandle) clearTimeout(timeoutHandle);
          timeoutHandle = setTimeout(() => {
            reject(new Error('PROCESSING_TIMEOUT_15S'));
          }, mobileRoomJob ? MOBILE_PHASE_TIMEOUT_MS : JOB_TIMEOUT_MS);
        };
        pendingJobResolveRef.current.set(jobId, { resolve, reject, armInferenceTimeout });
        worker.postMessage(message, transfer);
      });

      await Promise.race([jobPromise, timeoutPromise]);
      return true;
    } catch (err) {
      pendingJobResolveRef.current.delete(jobId);
      const text = String(err);
      if (processingRoom && text.includes("MODEL_ASSET_LOAD_FAILED:")) {
        setError(text);
        setRoomRecovery('download');
        setStage('error');
      } else if (messageIsRoomFailure(text) || text.includes('TIMEOUT_15S')) {
        // Invalidate worker-owned masks when the worker runs out of memory
        // or stalls. Keep the photo so the user can restart in a smaller mode.
        workerRef.current?.terminate();
        workerRef.current = null;
        runtimeReadyRef.current = false;
        pendingFrameRef.current = null;
        for (const finish of pendingMaskExportRef.current.values()) finish(null);
        pendingMaskExportRef.current.clear();
        setDetSummary(null);
        setReport(null);
        setRoomRecovery('memory');
        setError(text);
        setStage('error');
      } else {
        setError(text);
        setStage('error');
      }
      return false;
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (hardTimeout) clearTimeout(hardTimeout);
      isProcessingRef.current = false;
      setIsProcessing(false);
    }
  }

  useEffect(() => {
    const syncHash = () => setView(window.location.hash === '#licenses' ? 'licenses' : 'studio');
    window.addEventListener('hashchange', syncHash);
    return () => window.removeEventListener('hashchange', syncHash);
  }, []);

  // The storefront providers own language and theme; observe their real DOM preferences.
  useEffect(() => {
    const sync = () => {
      setLang(document.documentElement.dataset.locale === 'ar' ? 'ar' : 'en');
      if (window.scrollX !== 0) window.scrollTo(0, window.scrollY);
      setDark(document.documentElement.dataset.theme === 'dark');
    };
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-locale','data-theme'] });
    sync();
    return () => observer.disconnect();
  }, []);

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

  async function chooseRoom(src: string, retryPhoto?: RoomPhoto, lowMemory = false) {
    if (isProcessingRef.current || roomLoadingRef.current) return;
    roomLoadingRef.current=true;
    setRoomLoading(true);
    setError('');setToast('');setRoomRecovery(null);setStage('reading-photo');setProgress(0);
    try {
      const photo = normalizeRoomSize(retryPhoto ?? await loadImage(src), lowMemory);
      roomSourceRef.current = src;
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
        const handheld = isHandheldPreview();
        const inference = await snapshotForWorker(photo, handheld ? 512 : MAX_INFERENCE_DIM);
        const full = await snapshotForWorker(photo);
        return {
          message: {
            type: 'process-room',
            sampleRoom: sampleRoomIdFromAssetPath(src),
            lowMemory,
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
      setError(String(e));setStage('error');
    } finally {
      roomLoadingRef.current=false;setRoomLoading(false);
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
      if (report?.surfaceSource === 'annotated-sample') return;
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

    setStage('applying');setProgress(0);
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

      const tile = await snapshotForWorker(texImg, isHandheldPreview() ? MOBILE_TEXTURE_DIM : undefined);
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

  const readyLabel = tr('Ready for your room', 'جاهز لاستقبال صورتك');
  const preparingLabel = tr('Preparing your room…', 'جاري تجهيز الغرفة…');
  const stageLabel: Record<string, string> = {
    idle: readyLabel,
    applying: tr('Applying material…', 'جاري تطبيق الخامة…'),
    complete: tr('Ready — choose a material', 'جاهز — اختر الخامة'),
    error: tr('Please try again', 'يرجى المحاولة مرة أخرى'),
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
  const unavailableSampleWall = report?.surfaceSource === 'annotated-sample' &&
    selected === 'wall' && detSummary?.wallAccepted === false;
  const activeRejectionMsg =
    detSummary && selected === 'floor'
      ? detSummary.floorRejectionReason
      : detSummary?.wallRejectionReason;

  return (
    <div className={`studio ${dark ? 'night' : 'day'}`} dir={lang === 'ar' ? 'rtl' : 'ltr'}>
      {mobileRoomLoader && <MobileRoomLoader progress={progress} stage={stage} lang={lang} dark={dark}/>}
      <header className="topbar idea-studio-commandbar">
        <div className="identity">
          <img
            className="wordmark"
            src={visualizerWordmark}
            alt={tr('AI Visualizer', 'عارض الخامات بالذكاء الاصطناعي')}
          />
        </div>
        <nav aria-label={tr('Workspace toolbar', 'شريط الأدوات')}>
          <button
            className="primary toolbar-upload"
            disabled={isProcessing || roomLoading}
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
            disabled={isProcessing || roomLoading}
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
            disabled={isProcessing || roomLoading}
            data-testid="quick-room-1"
            onClick={() => void chooseRoom('/rooms/location test .png')}
          >
            {tr('Room 1', 'غرفة ١')}
          </button>
          <button
            className="quick-room"
            disabled={isProcessing || roomLoading}
            data-testid="quick-room-2"
            onClick={() => void chooseRoom('/rooms/catalogue-acacia-floor-room.jpg')}
          >
            {tr('Room 2', 'غرفة ٢')}
          </button>
          <button
            className="quick-room"
            disabled={isProcessing || roomLoading}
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
              {stageLabel[stage] || preparingLabel}
            </div>
            <div>
              <button aria-pressed={left} onClick={() => setLeft(!left)}>{tr('Surfaces', 'الأسطح')}</button>
              <button aria-expanded={right} aria-controls={right ? 'material-panel' : undefined} onClick={() => setRight(!right)}>{tr('Materials', 'الخامات')}</button>
            </div>
          </div>

          <main
            className={`workspace ${left ? '' : 'no-left'} ${right ? '' : 'no-right'}`}
            dir="ltr"
          >
            {left && (
              <aside className="surface-panel" dir={lang === 'ar' ? 'rtl' : 'ltr'}>
                <div className="studio-panel-heading">
                  <span className="panel-kicker">{tr('01 / Room tools', '٠١ / أدوات الغرفة')}</span>
                  <h2>{tr('Surfaces', 'الأسطح')}</h2>
                  <p>{tr('Choose an area to customize.', 'اختر السطح الذي تريد تجديده.')}</p>
                </div>
                <button
                  className="primary apply-action-btn"
                  disabled={isProcessing || roomLoading}
                  onClick={() => uploadRef.current?.click()}
                >
                  {isProcessing ? tr('Processing…', 'جاري المعالجة…') : tr('Upload Room Photo', 'تحميل صورة الغرفة')}
                </button>
                <div className="surface-tabs">
                  {(['floor', 'wall'] as SurfaceKind[]).map((key) => (
                    <button
                      key={key}
                      disabled={isProcessing || roomLoading}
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


                {isProcessing && !mobileRoomLoader && (
                  <div className="analysis-state" role="status" data-testid="processing-indicator">
                    <span className="analysis-spinner" />
                    <b>{tr('Processing…', 'جاري المعالجة…')}</b>
                    <progress max={1} value={progress} />
                  </div>
                )}

                {activeSurfaceRejected && activeRejectionMsg && (
                  <div className="error" role={unavailableSampleWall ? 'status' : 'alert'}>
                    <b>{unavailableSampleWall
                      ? tr('No exposed wall in this room', 'مفيش حائط مكشوف في الغرفة دي')
                      : tr('Surface could not be confirmed', 'لم نتأكد من تحديد السطح')}</b>
                    <span>{unavailableSampleWall
                      ? tr('Try this material on the floor, or choose a different room.', 'جرّب الخامة على الأرضية أو اختار غرفة تانية.')
                      : tr('Try a clearer photo of this surface.', 'جرّب صورة أوضح للسطح.')}</span>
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
                    disabled={isProcessing || roomLoading}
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
                          <input type="range" min={min} max={max} step={1} value={value} disabled={isProcessing || roomLoading}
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
                      <button type="button" data-testid="mask-hand" disabled={isProcessing || roomLoading}
                        aria-pressed={brushMode === 'hand'} onClick={() => setBrushMode('hand')}>{tr('Move / scroll', 'تحريك وتمرير')}</button>
                      <button type="button" data-testid="mask-reset" disabled={isProcessing || roomLoading}
                        onClick={() => void sendMaskBrush(selected)}>{tr('Reset edits', 'إلغاء الرسم اليدوي')}</button>
                      <button type="button" data-testid="mask-erase" disabled={isProcessing || roomLoading}
                        aria-pressed={brushMode === 'erase'} onClick={() => { setComparison(0); setBrushMode('erase'); }}>{tr('Eraser', 'ممحاة')}</button>
                      <button type="button" data-testid="mask-add" disabled={isProcessing || roomLoading}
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
              <div className="studio-preview-heading">
                <div><span className="panel-kicker">{tr('02 / Your space', '٠٢ / مساحتك')}</span><h2>{tr('Room preview', 'معاينة الغرفة')}</h2></div>
                <span className="studio-preview-state">{room ? tr('Preview', 'معاينة') : tr('Add a photo', 'أضف صورة')}</span>
              </div>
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
                      <div className="studio-upload-symbol" aria-hidden="true"><svg viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="6" y="8" width="36" height="32" rx="5"/><path d="M6 32l10-10 8 8 8-12 10 14"/><circle cx="16" cy="16" r="2.5"/><path d="M34 4v10m-5-5h10"/></svg></div>
                      <span className="studio-hero-kicker">{tr('IDEA / Design your space', 'IDEA / صمّم مساحتك')}</span>
                      <h1>{tr('See your space', 'شاهد مساحتك')}<br/><em>{tr('in a new light.', 'بشكل جديد.')}</em></h1>
                      <p>
                        {tr(
                          'Upload a room photo, choose a surface, and explore real materials from the IDEA collection.',
                          'ارفع صورة غرفتك أو اختر غرفة اختبار بالأسفل، ثم اختر البلاط أو الرخام من مكتبة الخامات.',
                        )}
                      </p>
                      <button
            className="primary toolbar-upload"
                        data-testid="hero-upload-button"
                        disabled={isProcessing || roomLoading}
                        onClick={() => uploadRef.current?.click()}
                      >
                        {tr('Upload your room', 'تحميل صورة الغرفة')}
                      </button>
                      <div className="studio-sample-caption">{tr('Or explore a sample room', 'أو جرّب إحدى الغرف')}</div>
                      <div className="sample-actions sample-actions-3">
                        <button
                          disabled={isProcessing || roomLoading}
                          data-testid="sample-room-1"
                          onClick={() => void chooseRoom('/rooms/location test .png')}
                        >
                          <img src={asset('/rooms/thumb-location-test.jpg')} alt="Test Room 1" />
                          <span>{tr('Test Room 1 · Bathroom', 'غرفة اختبار ١ · حمام')}</span>
                        </button>
                        <button
                          disabled={isProcessing || roomLoading}
                          data-testid="sample-room-2"
                          onClick={() => void chooseRoom('/rooms/catalogue-acacia-floor-room.jpg')}
                        >
                          <img src={asset('/rooms/catalogue-acacia-floor-room.jpg')} alt="Test Room 2" />
                          <span>{tr('Test Room 2 · Living Room', 'غرفة اختبار ٢ · معيشة')}</span>
                        </button>
                        <button
                          disabled={isProcessing || roomLoading}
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
                  <span>{roomRecovery === 'download'
                    ? tr('Could not download the files needed to analyze this photo. Check your connection and try again.', 'تعذّر تنزيل الملفات اللازمة لتحليل الصورة. اتأكد من اتصالك وحاول تاني.')
                    : roomRecovery === 'memory'
                    ? tr('Processing stopped. Retry in lighter mode, then choose your materials again.', 'المعالجة وقفت. جرّب الوضع الأخف، وبعدها اختار الخامات تاني.')
                    : tr('Could not complete the operation. Please try again.', 'تعذر إكمال العملية. يرجى المحاولة مرة أخرى.')}</span>
                  {roomRecovery && room && (
                    <button
                      type="button"
                      className="primary retry-room-analysis"
                      data-testid="retry-room-analysis"
                      disabled={roomLoading || isProcessing}
                      onClick={() => void chooseRoom(roomSourceRef.current, room, roomRecovery === 'memory')}
                    >
                      {roomRecovery === 'memory' ? tr('Retry in lighter mode', 'إعادة المحاولة بوضع أخف') : tr('Retry this photo', 'إعادة محاولة تحليل الصورة')}
                    </button>
                  )}
                </div>
              )}

            </section>

            {right && (
              <aside className={`material-panel idea-studio-library${materialsExpanded ? ' materials-expanded' : ''}`} id="material-panel" dir={lang === 'ar' ? 'rtl' : 'ltr'}>
                <div className="material-panel-header">
                  <div>
                    <span className="panel-kicker">{tr('03 / IDEA collection', '٠٣ / مجموعة IDEA')}</span>
                    <h2>{tr('Materials', 'الخامات والمنتجات')}</h2>
                  </div>
                  <span className="studio-featured-swatch" aria-hidden="true"><img src="/images/material-faces/6b9c36991d09931c913e6c53.jpg" alt="" /></span>
                  <span className="catalogue-count" aria-label={tr(`${visibleProducts.length} products`, `${visibleProducts.length} منتج`)}>
                    {visibleProducts.length}
                  </span>
                </div>

                <button
                  type="button"
                  className="materials-expand-toggle"
                  aria-expanded={materialsExpanded}
                  aria-controls="material-catalogue"
                  onClick={() => setMaterialsExpanded(v => !v)}
                >
                  {materialsExpanded ? tr('Compact view', 'عرض مختصر') : tr('Larger materials view', 'عرض الخامات بحجم أكبر')}
                </button>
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
                  disabled={isProcessing || !detSummary || !applyCandidate || unavailableSampleWall}
                  onClick={() => applyCandidate && void applySurfaceMaterial(applyCandidate)}
                >
                  {isProcessing ? (
                    <>
                      <span className="btn-spinner" aria-hidden="true" />
                      {tr('Processing…', 'جاري المعالجة…')}
                    </>
                  ) : !room ? (
                    tr('Choose a room to get started', 'ارفع صورة الغرفة أولاً')
                  ) : unavailableSampleWall ? (
                    tr('No exposed wall', 'مفيش حائط مكشوف')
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
                      disabled={isProcessing || roomLoading}
                      value={currentMat.settings.groutMm}
                      onChange={(e) => void updateSetting('groutMm', +e.target.value)}
                    />
                    <span className="measurement"><bdi>{currentMat.settings.groutMm}</bdi> {tr('mm', 'مم')}</span>
                  </label>
                  <label>
                    {tr('Grout color', 'لون الفاصل')}
                    <input
                      type="color"
                      disabled={isProcessing || roomLoading}
                      value={currentMat.settings.groutColor}
                      onChange={(e) => void updateSetting('groutColor', e.target.value)}
                    />
                  </label>
                  <label>
                    {tr('Pattern', 'نمط التركيب')}
                    <select
                      disabled={isProcessing || roomLoading}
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
                <div className="catalogue" id="material-catalogue" role="list" aria-label={tr('IDEA materials', 'خامات IDEA')}>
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
                        disabled={isProcessing || roomLoading}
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
