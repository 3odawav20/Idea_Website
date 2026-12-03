export type SurfaceKind = 'floor' | 'wall';

export type DetectionGroup = 'floor' | 'wall' | 'furniture' | 'rug' | 'chair' | 'ceiling';

export type BoundingBox = [number, number, number, number]; // [x0, y0, x1, y1] inclusive-exclusive in working pixels

export interface DetectedRegion {
  id: number;
  source: 'segformer' | 'yolo';
  group: DetectionGroup;
  classId: number;
  className: string;
  confidence: number;
  bbox: BoundingBox;
  area: number;
  centroid: { x: number; y: number };
}

export interface YoloInstanceMask {
  cocoClassId: number;
  className: string;
  group: 'furniture' | 'chair';
  confidence: number;
  bbox: BoundingBox;
  mask: Uint8Array;
  area: number;
}

export interface Stage1Result {
  width: number;
  height: number;
  labels: Uint8Array;
  floorMask: Uint8Array;
  wallMask: Uint8Array;
  ceilingMask: Uint8Array;
  furnitureMask: Uint8Array;
  rugMask: Uint8Array;
  chairMask: Uint8Array;
  segformerProtectionMask: Uint8Array;
  yoloFurnitureMask: Uint8Array;
  unifiedProtectionMask: Uint8Array;
  objectCoreMask: Uint8Array;
  disputedMask: Uint8Array;
  yoloInstances: YoloInstanceMask[];
  regions: DetectedRegion[];
  classCounts: Record<number, number>;
  ttaApplied: boolean;
  segformerMs: number;
  yoloMs: number;
  inferenceMs: number;
}

export interface SurfaceRefinement {
  surface: SurfaceKind;
  mask: Uint8Array;
  iou: number;
  accepted: boolean;
  rejectionReason?: string;
  componentScores: number[];
}

export interface Stage2Result {
  width: number;
  height: number;
  floor: SurfaceRefinement;
  wall: SurfaceRefinement;
  protectedForeground: Uint8Array;
  wallComponents: { mask: Uint8Array; iou: number }[];
  encoderMs: number;
  decoderMs: number;
  proposalsAttempted: number;
  proposalsAccepted: number;
}

export interface Stage3Result {
  width: number;
  height: number;
  floorBinary: Uint8Array;
  wallBinary: Uint8Array;
  wallComponentsBinary: Uint8Array[];
  floorAlpha: Uint8Array;
  wallAlpha: Uint8Array;
  wallComponentsAlpha: Uint8Array[];
  protectedMask: Uint8Array;
  morphologyMs: number;
}

export interface Point2D {
  x: number;
  y: number;
}

export interface TileInstallationSettings {
  tileW: number;
  tileH: number;
  groutMm: number;
  groutColor: string;
  pattern: 'grid' | 'stagger';
  lightingStrength: number; // 0..100
}

export interface MemorySnapshot {
  run: number;
  usedJSHeapBytes: number;
  usedJSHeapMB: number;
  cvWasmHeapBytes: number;
  cvWasmHeapMB: number;
  ortNumThreads: number;
  timestampIso: string;
}

export interface PipelineReport {
  surfaceSource?: 'annotated-sample';
  provider: 'wasm';
  numThreads: number;
  proxy: boolean;
  models: {
    stage1Semantic: string;
    stage1Yolo: string;
    stage2Encoder: string;
    stage2Decoder: string;
    quantization: 'uint8';
  };
  originalSize: [number, number];
  inferenceInputSize: [number, number];
  workingSize: [number, number];
  decoderGridSize: [number, number];
  outputSize: [number, number];
  segformer_ms: number;
  yolo_ms: number;
  stage1_ms: number;
  mobilesam_encoder_ms: number;
  mobilesam_decoder_ms: number;
  stage2_ms: number;
  stage3_ms: number;
  stage4_ms: number;
  stage5_ms: number;
  total_detection_ms: number;
  total_pipeline_ms: number;
  ttaApplied: boolean;
  yoloInstancesDetected: number;
  floorIoU: number;
  floorAccepted: boolean;
  floorRejectionReason?: string;
  wallIoU: number;
  wallAccepted: boolean;
  wallRejectionReason?: string;
  detectedClasses: Record<string, number>;
  regionsDetected: number;
  memory: MemorySnapshot;
  memoryHistory: MemorySnapshot[];
}
