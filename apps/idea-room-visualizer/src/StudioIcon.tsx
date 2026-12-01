import type { ReactNode } from 'react';

const paths: Record<string, ReactNode> = {
  upload: <><path d="M7 18a4 4 0 1 1 .7-7.94 5.5 5.5 0 0 1 10.72 1.44A3.25 3.25 0 0 1 18 18h-1"/><path d="M12 21v-8m-3 3 3-3 3 3"/></>,
  export: <><path d="M12 3v12m-4-4 4 4 4-4"/><path d="M5 16v4h14v-4"/></>,
  layers: <><path d="m12 3 9 5-9 5-9-5 9-5Z"/><path d="m3 12 9 5 9-5M3 16l9 5 9-5"/></>,
  floor: <><path d="M7 4h10l4 16H3L7 4Zm-2 8h14M12 4v16"/></>,
  sparkle: <><path d="M12 3c1.1 5.6 2.4 6.9 8 8-5.6 1.1-6.9 2.4-8 8-1.1-5.6-2.4-6.9-8-8 5.6-1.1 6.9-2.4 8-8Z"/><path d="M20 16v5m-2.5-2.5h5"/></>,
  sun: <><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/></>,
  moon: <path d="M20 15a8 8 0 0 1-11-11 8.5 8.5 0 1 0 11 11Z"/>,
  menu: <path d="M4 6h16M4 12h16M4 18h16"/>,
  check: <path d="m5 12 4 4L19 6"/>,
  fit: <path d="M9 4H4v5m11-5h5v5m-5 11h5v-5m-11 5H4v-5"/>,
  brush: <><path d="m13 13 6-6-2-2-6 6m8-4 2-2a1.4 1.4 0 0 0-2-2l-2 2"/><path d="M13 13c1.5 1.5.5 4.8-2.5 5H5l1.5-1.5v-1.3c0-2.7 4.5-4.2 6.5-2.2Z"/></>,
  eraser: <><path d="m3 14 9-9a2 2 0 0 1 3 0l6 6a2 2 0 0 1 0 3l-5 5H8l-5-4a1 1 0 0 1 0-1Z"/><path d="m9 8 9 9M16 19h5"/></>,
};

export function StudioIcon({ name }: { name: keyof typeof paths }) {
  return <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24"
    fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
    {paths[name]}
  </svg>;
}
