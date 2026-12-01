import { useRef, useState, type PointerEvent } from 'react';
import type { MaskStroke } from './engine/pipeline/manualMask';
import type { SurfaceKind } from './engine/pipeline/types';

type Point = [number, number];

export function MaskBrushLayer({ mode, surface, size, disabled, onStroke }: {
  mode: MaskStroke['mode'];
  surface: SurfaceKind;
  size: number;
  disabled: boolean;
  onStroke: (stroke: MaskStroke) => void;
}) {
  const active = useRef<{ id: number; points: Point[] } | null>(null);
  const [cursor, setCursor] = useState<{ left: number; top: number; radius: number } | null>(null);

  function readPoint(event: PointerEvent<HTMLDivElement>): Point {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = Math.max(0, Math.min(rect.width, event.clientX - rect.left));
    const y = Math.max(0, Math.min(rect.height, event.clientY - rect.top));
    setCursor({ left: x, top: y, radius: Math.min(rect.width, rect.height) * size / 100 });
    return [x / Math.max(1, rect.width), y / Math.max(1, rect.height)];
  }

  return <div className="mask-brush-layer" data-testid="mask-brush-layer" aria-hidden="true"
    onPointerDown={(event) => {
      if (disabled || !event.isPrimary || event.button !== 0) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      active.current = { id: event.pointerId, points: [readPoint(event)] };
    }}
    onPointerMove={(event) => {
      if (disabled) return;
      const point = readPoint(event);
      if (active.current?.id === event.pointerId) active.current.points.push(point);
    }}
    onPointerUp={(event) => {
      const current = active.current;
      if (!current || current.id !== event.pointerId) return;
      active.current = null;
      onStroke({ mode, surface, size, points: [...current.points, readPoint(event)] });
      setCursor(null);
    }}
    onPointerCancel={() => { active.current = null; setCursor(null); }}
    onLostPointerCapture={() => { active.current = null; }}
    onPointerLeave={() => { if (!active.current) setCursor(null); }}>
    {cursor && <i className={`mask-brush-pointer ${mode}`} style={{
      left: cursor.left, top: cursor.top, width: cursor.radius, height: cursor.radius,
    }} />}
  </div>;
}
