# IDEA Automatic Room Visualizer — Approved Lightweight Architecture

**Status:** Approved Production Architecture (Execution Gate Directive — `2026-11-29`)  
**Deployment Target:** Static Shared cPanel Hosting (InMotion) — 100% Client-Side Browser CPU WebAssembly (`onnxruntime-web` + `opencv.js`), Zero Manual Drawing, Zero External APIs, Zero GPU Dependency.

---

## 1. Approved Neural & Geometric Stack (`~23 MB` Total `uint8` ONNX)

All legacy `DINOv2 ViT-B/14` (`90.8 MB`) and `EfficientViT-SAM L1` (`93.2 MB`) models have been removed from the active runtime (`public/models/`) and replaced by the approved 3-model lightweight CPU WASM stack:

| Pipeline Stage | Active Model (`public/models/`) | Params | `uint8` Size | Role in Pipeline | License |
| :--- | :--- | ---: | ---: | :--- | :--- |
| **Stage 1a — Semantic Surfaces & Rugs** | `segformer_b0_uint8.onnx` (`SegFormer-B0`, ADE20K 150-class, `512×512` -> `128×128` logits + horizontal-flip TTA fallback) | `3.7M` | `4.16 MB` | Primary detection of `floor` (`3`), `wall` (`0`), `rug` (`28`), `ceiling` (`5`), mirrors (`27`), bathtubs/sinks/windows/cabinets | Apache-2.0 / MIT |
| **Stage 1b — Instance Furniture Guard** | `yolo11n_seg_uint8.onnx` (`YOLO11n-seg`, COCO 80-class, `640×640` -> `8400` anchors + `32×160×160` mask prototypes) | `2.88M` | `3.27 MB` | Instance-level furniture & object protection (`chair`, `couch`, `dining table`, `bed`, `toilet`, `sink`, `potted plant`, `vase`, `bottle`, `refrigerator`, `tv`, `book`) | AGPL-3.0 (Demo) / Ultralytics Enterprise (Commercial) |
| **Stage 2a — Edge Refinement Encoder** | `mobilesam_encoder_uint8.onnx` (`MobileSAM` TinyViT-5M, `1024×1024` -> `256×64×64` embeddings) | `6.07M` | `11.10 MB` | Pixel-accurate visual feature encoding in a dedicated Web Worker | Apache-2.0 |
| **Stage 2b — Multi-Prompt Mask Decoder** | `mobilesam_decoder_uint8.onnx` (`MobileSAM` Prompt Encoder + Mask Decoder + IoU Head) | `4.06M` | `4.65 MB` | Multi-prompt mask refinement (centroid + interior peaks + bounding-box corners) with mandatory `IoU >= 0.70` quality gate | Apache-2.0 |
| **Stage 3 — Morphological Cleanup** | Pure TypeScript (`stage3Morphology.ts`) | — | — | `3×3` / `5×5` Opening -> Reflection-Safe Hole Fill -> Island Removal -> Gaussian Alpha Feathering ($\sigma = 1.5$) | Proprietary / First-Party |
| **Stage 4 — Perspective Homography** | `OpenCV.js` (`public/runtime/opencv.js`) | — | `10.38 MB` | `cv.findContours` -> `cv.getPerspectiveTransform` -> `cv.warpPerspective` (plus Hough vertical-plane fallback for occluded walls) | Apache-2.0 |
| **Stage 5 — Lighting & Alpha Blending** | `OpenCV.js` + TypeScript (`stage5LightingBlend.ts`) | — | — | Median + bilateral luminance lighting map multiplied onto warped tile texture and alpha-composited via feathered mask (`alpha = 0` strictly preserved on Unified Protection Mask) | Apache-2.0 |

---

## 2. Unified Protection Mask & Mandatory COCO `rug` Taxonomy Rule

> [!IMPORTANT]
> **Explicit Taxonomy Boundary — Why `rug` / Carpet Protection Comes from SegFormer-B0, NOT YOLO11n-seg:**  
> Pre-trained COCO-80 (`yolo11n-seg.pt`) contains **no `rug`, `carpet`, or `mat` class** anywhere in its 80-class vocabulary (verified programmatically in `tests/yolo-mobilesam-export-report.json`: `num_classes = 80`, `has_floor_or_wall_class = false`). Relying on YOLO alone for foreground protection would cause floor tiles to overwrite rugs and carpets.  
> Therefore, **rug and carpet protection comes strictly from `SegFormer-B0` (ADE20K class ID `28 = rug`)**, refined through Stage 2 `MobileSAM`, and merged into the **Unified Protection Mask**.

The pipeline constructs the **Unified Protection Mask** prior to Stage 3–5 compositing as:

$$\text{UnifiedProtectionMask} = \text{SegFormer}_{\text{rug} \cup \text{ceiling} \cup \text{fixtures}} \;\cup\; \text{YOLO11n-seg}_{\text{COCO furniture instances}} \;\cup\; \text{MobileSAM}_{\text{refined foreground}} \;\cup\; \text{ThinRidges}$$

1. **`SegFormer-B0` Protection Channels (ADE20K):**
   - `rug` / carpet (`class 28`)
   - `ceiling` (`class 5`)
   - Architectural & bathroom fixtures not represented in COCO-80 (`mirror: 27`, `bathtub: 37`, `shower: 145`, `windowpane: 8`, `curtain: 18`, `door: 14`, `cabinet/vanity: 10`, `shelf: 24`, `counter/countertop: 45, 70`, `chandelier/sconce/light: 82, 85, 134`, `towel: 81`, `cushion/pillow: 39, 57`, `table base: 40`).
2. **`YOLO11n-seg` Protection Channels (COCO-80 Instance Masks):**
   - High-precision instance masks decoded from `output0` (`[1, 116, 8400]`) $\times$ `output1` (`[1, 32, 160, 160]`) for `chair (56)`, `couch (57)`, `potted plant (58)`, `bed (59)`, `dining table (60)`, `toilet (61)`, `tv (62)`, `sink (71)`, `refrigerator (72)`, `book (73)`, `vase (75)`, `bottle (39)`, `bowl (45)`, `bench (13)`.
3. **MobileSAM Multi-Prompt Refinement & Zero-Bleed Invariant:**
   - Every pixel inside `UnifiedProtectionMask` clamps `floorAlpha[i] = 0` and `wallAlpha[i] = 0`, guaranteeing zero texture bleeding onto furniture, rugs, mirrors, fixtures, or thin metal legs/faucets.

---

## 3. Web Worker & Shared cPanel Hosting Architecture

- **Non-Blocking UI:** `src/workers/vision.worker.ts` executes `SegFormer-B0`, `YOLO11n-seg`, `MobileSAM`, and Stage 3 morphology inside a dedicated Web Worker via `onnxruntime-web` (`executionProviders: ['wasm']`, `ort.env.wasm.proxy = true`, `ort.env.wasm.numThreads = min(8, navigator.hardwareConcurrency)` when `crossOriginIsolated`).
- **Static cPanel Headers:** `public/.htaccess` sets `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, `.wasm` (`application/wasm`), and `.onnx` (`application/octet-stream`) MIME types for zero-backend deployment on shared Apache/cPanel hosting.
