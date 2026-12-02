import { useEffect, useRef, useState } from 'react';

const cataloguePath = '/products?idea-visualizer=1&layout=below';

export function OfficialCatalogueFrame({ label, onSelect }: {
  label: string;
  onSelect: (id: string) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const cleanup = useRef<(() => void) | undefined>(undefined);
  const [height, setHeight] = useState(820);
  const select = useRef(onSelect);
  select.current = onSelect;

  useEffect(() => () => cleanup.current?.(), []);

  function connect() {
    cleanup.current?.();
    const document = frame.current?.contentDocument;
    if (!document?.body || !document.defaultView) return;

    // Keep the real catalogue and its backgrounds, cards, search and pagination.
    // Only hide repeated site chrome in this embedded copy.
    const style = document.createElement('style');
    style.textContent = [
      '.idea-reference-header, .idea-navigation-drawer, .idea-ask-root, footer { display:none!important }',
      '.idea-shader-layout { min-height:0!important;display:block!important }',
    ].join('');
    document.head.append(style);

    const resize = () => {
      const main = document.querySelector('main');
      if (main?.scrollHeight) setHeight(Math.max(460, main.scrollHeight + 24));
    };
    const observer = new ResizeObserver(resize);
    observer.observe(document.body);

    const view = document.defaultView;
    function handleClick(event: MouseEvent) {
      const target = event.target as Element | null;
      const anchor = target?.closest?.('a[href]');
      if (!(anchor instanceof view.HTMLAnchorElement)) return;
      const url = new URL(anchor.href);
      if (url.origin !== window.location.origin) return;

      const id = url.searchParams.get('product');
      if (id && ['/ai-room-visualizer', '/ai-room-visualizer/'].includes(url.pathname)) {
        event.preventDefault();
        event.stopPropagation();
        select.current(id);
      } else if (!['/products', '/products/'].includes(url.pathname)) {
        anchor.target = '_blank';
        anchor.rel = 'noopener';
        event.stopPropagation();
      }
    }
    view.addEventListener('click', handleClick, true);
    resize();
    cleanup.current = () => {
      observer.disconnect();
      view.removeEventListener('click', handleClick, true);
    };
  }

  return <iframe
    className="official-catalogue-frame"
    title={label}
    ref={frame}
    src={cataloguePath}
    loading="lazy"
    height={height}
    onLoad={connect}
  />;
}
