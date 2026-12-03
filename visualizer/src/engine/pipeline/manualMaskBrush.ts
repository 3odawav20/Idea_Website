export type BrushPoint = { x: number; y: number };
export type MaskBrush = { points: BrushPoint[]; radius: number; feather: number; mode: 'add' | 'erase' };

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

// Points and radius are normalized to the image; softness changes opacity, not geometry.
export function paintMaskStroke(edits: Int16Array, w: number, h: number, brush: MaskBrush) {
  const points = brush.points.filter(({x,y}) => Number.isFinite(x) && Number.isFinite(y)).slice(0, 1024);
  if (!points.length) return;
  const radius = Math.max(1, clamp(brush.radius, .001, .2) * Math.min(w, h));
  const inner = radius * (1 - clamp(brush.feather, 0, 1));
  const radius2 = radius * radius, inner2 = inner * inner;
  const bounds = points.map(({x,y}) => ({x: clamp(x,0,1) * (w-1), y: clamp(y,0,1) * (h-1)}));
  const x0 = Math.max(0, Math.floor(Math.min(...bounds.map(p => p.x)) - radius));
  const y0 = Math.max(0, Math.floor(Math.min(...bounds.map(p => p.y)) - radius));
  const x1 = Math.min(w-1, Math.ceil(Math.max(...bounds.map(p => p.x)) + radius));
  const y1 = Math.min(h-1, Math.ceil(Math.max(...bounds.map(p => p.y)) + radius));
  const sw = x1-x0+1, sh = y1-y0+1;
  const coverage = new Uint8Array(sw * sh);
  const stamp = (cx: number, cy: number) => {
    for (let y = Math.max(y0, Math.floor(cy-radius)); y <= Math.min(y1, Math.ceil(cy+radius)); y++) {
      for (let x = Math.max(x0, Math.floor(cx-radius)); x <= Math.min(x1, Math.ceil(cx+radius)); x++) {
        const dx=x-cx, dy=y-cy, distance2=dx*dx+dy*dy;
        if (distance2 >= radius2) continue;
        const t = distance2 <= inner2 ? 1 : (radius-Math.sqrt(distance2))/(radius-inner);
        const i = (y-y0)*sw+x-x0;
        coverage[i] = Math.max(coverage[i], Math.round(255*t*t*(3-2*t)));
      }
    }
  };
  stamp(bounds[0].x, bounds[0].y);
  for (let i=1; i<bounds.length; i++) {
    const a=bounds[i-1], b=bounds[i], steps=Math.max(1,Math.ceil(Math.hypot(b.x-a.x,b.y-a.y)/Math.max(1,radius*.5)));
    for (let j=1;j<=steps;j++) stamp(a.x+(b.x-a.x)*j/steps,a.y+(b.y-a.y)*j/steps);
  }
  const sign=brush.mode==='add'?1:-1;
  for (let y=0;y<sh;y++) for (let x=0;x<sw;x++) {
    const amount=coverage[y*sw+x];
    if (!amount) continue;
    const i=(y0+y)*w+x0+x;
    const previous=edits[i];
    edits[i]=sign===Math.sign(previous) ? sign*Math.max(Math.abs(previous),amount)
      : Math.round(previous*(1-amount/255)+sign*amount);
  }
}

export function composeEditedMask(base: Uint8Array, edits: Int16Array, protectedMask: Uint8Array) {
  const alpha = new Uint8Array(base.length), binary = new Uint8Array(base.length);
  for (let i=0; i<base.length; i++) {
    const edit=edits[i], original=base[i];
    const value=protectedMask[i] ? 0 : edit>0
      ? Math.round(original+(255-original)*edit/255)
      : Math.round(original*(1+edit/255));
    alpha[i]=value;
    if(value) binary[i]=255;
  }
  return {alpha,binary};
}
