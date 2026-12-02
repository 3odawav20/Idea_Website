IDEA Room Visualizer - independent export
Source: adaptive preprocess build from 2026-12-01.
Source: src/; static assets and models: public/; ready-to-serve static site: dist/.
Install: npm ci
Tests: npm test
Build: npm run build
Preview: npx vite preview --host 127.0.0.1 --port 4298 --base=/ai-room-visualizer/
Deploy the CONTENTS of dist to /ai-room-visualizer/ (not the containing dist folder).
Figma: this is source code, not an editable .fig file. Use a compatible HTML-to-Figma importer or capture the running page.
This export excludes node_modules, benchmark images, backup source files and temporary caches.
2026-12-02: model cache v3 validates model bytes, rejects HTML fallback and refreshes invalid entries.
