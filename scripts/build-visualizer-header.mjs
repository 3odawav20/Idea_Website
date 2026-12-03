// Build the shared storefront header with its own React 18 dependency graph.
// The visualizer retains its independently locked React 19 and AI runtime.
import { build } from 'vite';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const out = path.resolve(root, 'visualizer', process.argv[2] || 'dist');
const result = await build({
  root, configFile: path.join(root,'vite.config.ts'),
  base: '/ai-room-visualizer/', publicDir: false,
  build: { outDir:out, emptyOutDir:false, cssCodeSplit:false,
    rollupOptions:{input:path.join(root,'src/visualizerHeader.tsx'),output:{
      inlineDynamicImports:true,entryFileNames:'assets/shared-header-[hash].js',
      assetFileNames:'assets/shared-header-[hash][extname]'
    }}
  }
});
const outputs = (Array.isArray(result) ? result : [result]).flatMap(r=>r.output);
const js=outputs.find(x=>x.type==='chunk'&&x.isEntry)?.fileName;
const css=outputs.find(x=>x.type==='asset'&&x.fileName.endsWith('.css'))?.fileName;
if(!js||!css) throw Error('Shared header build incomplete');
const file=path.join(out,'index.html');
let html=await readFile(file,'utf8');
html=html.replace(/<script[^>]*src="[^"]*shared-header-[^"]+"[^>]*><\/script>\s*/g,'').replace(/<link[^>]*href="[^"]*shared-header-[^"]+"[^>]*>\s*/g,'');
if(!html.includes('id="idea-shared-header"')) throw Error('Header mount missing from visualizer HTML');
// Put site styles before studio styles, so the standalone studio keeps its own controls.
html=html.replace('</title>', '</title>\n<link rel="stylesheet" crossorigin href="/ai-room-visualizer/'+css+'">\n<script type="module" crossorigin src="/ai-room-visualizer/'+js+'"></script>');
await writeFile(file,html);
console.log('SHARED_HEADER_BUILD',js,css);
