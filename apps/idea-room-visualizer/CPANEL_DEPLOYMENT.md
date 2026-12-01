# Static cPanel Deployment (InMotion Shared Hosting)

This application is 100% static (HTML, CSS, JS, `.onnx`, `.wasm`, images, JSON). No Node.js, Python, PHP, or server-side execution is required.

## Build & Package

1. `npm ci`. This source tree pairs with the release fixtures, branding, models, and runtime files in cPanel private staging. The model hashes are recorded in `public/models/manifest.json`.
2. `npm test`
3. `npm run build`
4. `python scripts/package_cpanel.py idea-visualizer-cpanel.zip`

The packaged `ai-room-visualizer/` directory (`< 60 MB` total ZIP) contains:
- `index.html` and compiled `assets/` (including `ort-wasm-simd-threaded.asyncify.wasm` and `.mjs`)
- `.htaccess` with static MIME types (`.wasm`, `.mjs`, `.onnx`) and COOP/COEP headers for multi-threaded CPU WASM (`ort.env.wasm.numThreads`)
- `models/segformer_b0_uint8.onnx` (`4,159,098` B — Stage 1a floor, wall, ceiling & rug segmentation)
- `models/yolo11n_seg_uint8.onnx` (`3,274,416` B — Stage 1b COCO furniture instance protection)
- `models/mobilesam_encoder_uint8.onnx` (`11,098,270` B — Stage 2a MobileSAM TinyViT encoder)
- `models/mobilesam_decoder_uint8.onnx` (`4,648,761` B — Stage 2b MobileSAM prompt + mask decoder)
- `models/manifest.json`
- `runtime/opencv.js`
- `local-catalogue.json`, `rooms/`, `branding/`, and `licenses/`

## Upload to cPanel

1. Extract the release ZIP and deploy `ai-room-visualizer/` under the IDEA domain document root. Keep ZIP and rollback files outside the document root.
2. Confirm HTTPS serves `.wasm`, `.mjs`, `.onnx`, and `.js` with HTTP 200 and `Cross-Origin-Opener-Policy: same-origin` / `Cross-Origin-Embedder-Policy: require-corp` headers.
3. Open `/ai-room-visualizer/`, upload a room photo, apply a product, and verify both themes. Open a Visualizer link from `/products` and confirm it carries the selected product.

The storefront root HTML loads the entry script from the visualizer mount so existing storefront links load the standalone document. The public product faces are served from the storefront's existing `/images/material-faces/` directory. Regenerate the catalogue with `scripts/build_idea_catalogue.py` using the public storefront bundle, its product-to-face mapping, and the deployed face filenames.
