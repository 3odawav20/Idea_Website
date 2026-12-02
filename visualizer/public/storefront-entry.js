// Marketplace links must load the static visualizer as a new document.
(() => {
  const mount = '/ai-room-visualizer/';
  const legacyPaths = new Set(['/ai-room-visualizer', mount, '/room-designer/photo-guide']);
  document.addEventListener('click', (event) => {
    if (event.button !== 0 || event.defaultPrevented || event.metaKey || event.ctrlKey ||
        event.altKey || event.shiftKey || !(event.target instanceof Element)) return;
    const link = event.target.closest('a[href]');
    if (!link || link.hasAttribute('download') || (link.target && link.target !== '_self')) return;
    const url = new URL(link.href);
    if (url.origin !== location.origin || !legacyPaths.has(url.pathname)) return;
    event.preventDefault();
    location.assign(mount + url.search + url.hash);
  }, true);
})();
