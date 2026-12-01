import React from 'react';

interface LicensesViewProps {
  lang: 'en' | 'ar';
  onBack: () => void;
}

const LIBRARIES = [
  {
    name: 'ONNX Runtime Web (WASM CPU Backend)',
    version: '1.21.0',
    license: 'MIT License',
    commercialUse: 'Permitted (Commercial-safe)',
    purpose: 'Client-side WebAssembly SIMD multi-threaded inference for SegFormer-B0, YOLO11n-seg, and MobileSAM inside a Web Worker.',
    source: 'https://github.com/microsoft/onnxruntime',
  },
  {
    name: 'OpenCV.js (@techstark/opencv-js)',
    version: '4.10.0',
    license: 'Apache License 2.0',
    commercialUse: 'Permitted (Commercial-safe)',
    purpose: 'Stage 4 contour extraction (cv.findContours), homography estimation (cv.getPerspectiveTransform), perspective warping (cv.warpPerspective), and Stage 5 grayscale lighting map filtering.',
    source: 'https://github.com/opencv/opencv',
  },
  {
    name: 'React & React DOM',
    version: '19.0.0',
    license: 'MIT License',
    commercialUse: 'Permitted (Commercial-safe)',
    purpose: 'Static client-side UI rendering.',
    source: 'https://github.com/facebook/react',
  },
  {
    name: 'Vite & TypeScript (Build Tooling)',
    version: '6.1.0 / 5.7.3',
    license: 'MIT License / Apache License 2.0',
    commercialUse: 'Permitted (Build-time only)',
    purpose: 'Static bundle compilation for shared cPanel hosting.',
    source: 'https://vitejs.dev',
  },
];

const MODELS = [
  {
    name: 'Stage 1a: SegFormer-B0 ADE20K (uint8 ONNX)',
    file: 'models/segformer_b0_uint8.onnx (~3.97 MiB)',
    license: 'Apache License 2.0 / NVIDIA SegFormer License',
    commercialUse: 'Permitted (ADE20K non-commercial research weight terms apply if unmodified)',
    notes: 'Lightweight 3.75M-parameter semantic segmentation for floor (3), wall (0), ceiling (5), and rug/carpet (28 — absent from COCO-80).',
    source: 'https://huggingface.co/nvidia/segformer-b0-finetuned-ade-512-512',
  },
  {
    name: 'Stage 1b: Ultralytics YOLO11n-seg COCO-80 (uint8 ONNX)',
    file: 'models/yolo11n_seg_uint8.onnx (~3.12 MiB)',
    license: 'AGPL-3.0 / Ultralytics Enterprise License',
    commercialUse: 'AGPL-3.0 for open-source demo; Ultralytics Enterprise License required for closed-source commercial deployment',
    notes: '2.88M-parameter instance segmentation providing crisp furniture protection masks (chair, couch, table, bed, sink, toilet, vase, plant).',
    source: 'https://www.ultralytics.com/license',
  },
  {
    name: 'Stage 2: MobileSAM TinyViT Encoder & Decoder (uint8 ONNX)',
    file: 'models/mobilesam_encoder_uint8.onnx (~10.58 MiB) + models/mobilesam_decoder_uint8.onnx (~4.43 MiB)',
    license: 'Apache License 2.0',
    commercialUse: 'Permitted (Commercial-safe)',
    notes: '10.1M-parameter TinyViT-5M image encoder and multi-prompt SAM mask decoder enforcing the mandatory IoU >= 0.70 quality gate.',
    source: 'https://github.com/ChaoningZhang/MobileSAM',
  },
];

export function LicensesView({ lang, onBack }: LicensesViewProps) {
  const tr = (en: string, ar: string) => (lang === 'ar' ? ar : en);

  return (
    <section className="licenses-page" aria-label={tr('Open Source & Model Licenses', 'التراخيص والملكية الفكرية')}>
      <div className="licenses-header">
        <div>
          <h1>{tr('Open Source & Model Licenses', 'التراخيص والنماذج المستخدمة')}</h1>
          <p>
            {tr(
              'All runtime libraries and active neural models (~22.1 MiB total uint8 ONNX) execute 100% locally in the browser on CPU WASM.',
              'تعمل جميع المكتبات والنماذج النشطة محليًا بالكامل في المتصفح عبر WASM CPU.',
            )}
          </p>
        </div>
        <button className="primary" onClick={onBack}>
          {tr('Back to Visualizer', 'العودة إلى العارض')}
        </button>
      </div>

      <div className="license-alert" role="note">
        <strong>{tr('Legal Compliance Notice (Ultralytics YOLO11n-seg & Unified Protection Mask):', 'تنبيه الامتثال القانوني:')}</strong>
        <p>
          {tr(
            'Stage 1 combines SegFormer-B0 (floor, wall, ceiling, and rug/carpet protection — since COCO-80 has no rug class) with YOLO11n-seg (COCO furniture instance protection), refined by Apache-2.0 MobileSAM. Note that Ultralytics YOLO11n-seg is licensed under AGPL-3.0 for open-source/demo use and requires an Ultralytics Enterprise License for closed-source commercial deployment.',
            'يدمج النظام بين SegFormer-B0 وYOLO11n-seg مع MobileSAM بترخيص Apache-2.0. يتطلب نشر YOLO11n-seg في منتج تجاري مغلق المصدر الحصول على ترخيص Ultralytics Enterprise License.',
          )}
        </p>
      </div>

      <h2>{tr('Active Neural Models (uint8 ONNX)', 'النماذج الذكية النشطة (uint8 ONNX)')}</h2>
      <div className="license-grid">
        {MODELS.map((m) => (
          <article className="license-card" key={m.name}>
            <h3>{m.name}</h3>
            <p className="license-meta">
              <span>{m.license}</span> · <strong>{m.commercialUse}</strong>
            </p>
            <p className="license-file"><code>{m.file}</code></p>
            <p>{m.notes}</p>
            <a href={m.source} target="_blank" rel="noreferrer">{m.source}</a>
          </article>
        ))}
      </div>

      <h2>{tr('Client-Side Libraries & Static Runtime', 'المكتبات البرمجية')}</h2>
      <div className="license-grid">
        {LIBRARIES.map((lib) => (
          <article className="license-card" key={lib.name}>
            <h3>{lib.name} <small>v{lib.version}</small></h3>
            <p className="license-meta">
              <span>{lib.license}</span> · <strong>{lib.commercialUse}</strong>
            </p>
            <p>{lib.purpose}</p>
            <a href={lib.source} target="_blank" rel="noreferrer">{lib.source}</a>
          </article>
        ))}
      </div>
    </section>
  );
}
