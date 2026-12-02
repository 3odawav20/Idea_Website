export interface RawRgbaImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export type RasterSource = ImageBitmap | OffscreenCanvas | RawRgbaImage;
export type TransferableRaster = ImageBitmap | RawRgbaImage;

export function readRaster(
  source: RasterSource, width = source.width, height = source.height, flip = false,
): Uint8ClampedArray {
  if ('data' in source) {
    return width === source.width && height === source.height && !flip
      ? source.data : resizeRgbaBilinear(source, width, height, flip);
  }
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d', { willReadFrequently: true })!;
  if (flip) context.setTransform(-1, 0, 0, 1, width, 0);
  context.imageSmoothingEnabled = true; context.imageSmoothingQuality = "high"; context.drawImage(source, 0, 0, width, height);
  const result = context.getImageData(0, 0, width, height).data;
  canvas.width = 1;
  canvas.height = 1;
  return result;
}

export function closeRaster(source?: TransferableRaster | null): void {
  if (source && 'close' in source) source.close();
}

/**
 * Pure typed-array bilinear RGBA resizer (zero OffscreenCanvas / zero DOM / zero iOS WebKit IOSurface allocation).
 * Supports optional horizontal flip and optional letterbox destination offset.
 */
export function resizeRgbaBilinear(
  src: RawRgbaImage,
  dstW: number,
  dstH: number,
  flipHorizontal = false,
): Uint8ClampedArray {
  const sw = src.width;
  const sh = src.height;
  const sData = src.data;
  if (sw === dstW && sh === dstH && !flipHorizontal) {
    const copy = new Uint8ClampedArray(sData.length);
    copy.set(sData);
    return copy;
  }

  const out = new Uint8ClampedArray(dstW * dstH * 4);
  const x0Arr = new Int32Array(dstW);
  const x1Arr = new Int32Array(dstW);
  const wxArr = new Float32Array(dstW);

  for (let dx = 0; dx < dstW; dx++) {
    const tx = flipHorizontal ? dstW - 1 - dx : dx;
    const gx = Math.max(0, Math.min(sw - 1, ((tx + 0.5) * sw) / dstW - 0.5));
    const x0 = Math.floor(gx);
    x0Arr[dx] = x0 * 4;
    x1Arr[dx] = Math.min(sw - 1, x0 + 1) * 4;
    wxArr[dx] = gx - x0;
  }

  const rowStride = sw * 4;
  for (let dy = 0; dy < dstH; dy++) {
    const gy = Math.max(0, Math.min(sh - 1, ((dy + 0.5) * sh) / dstH - 0.5));
    const y0 = Math.floor(gy);
    const y1 = Math.min(sh - 1, y0 + 1);
    const wy = gy - y0;
    const wy0 = 1 - wy;
    const r0 = y0 * rowStride;
    const r1 = y1 * rowStride;
    const outRow = dy * dstW * 4;

    for (let dx = 0; dx < dstW; dx++) {
      const i0 = x0Arr[dx];
      const i1 = x1Arr[dx];
      const wx = wxArr[dx];
      const wx0 = 1 - wx;
      const p00 = r0 + i0;
      const p01 = r0 + i1;
      const p10 = r1 + i0;
      const p11 = r1 + i1;
      const dst = outRow + dx * 4;

      out[dst] = Math.round(
        (sData[p00] * wx0 + sData[p01] * wx) * wy0 + (sData[p10] * wx0 + sData[p11] * wx) * wy,
      );
      out[dst + 1] = Math.round(
        (sData[p00 + 1] * wx0 + sData[p01 + 1] * wx) * wy0 +
          (sData[p10 + 1] * wx0 + sData[p11 + 1] * wx) * wy,
      );
      out[dst + 2] = Math.round(
        (sData[p00 + 2] * wx0 + sData[p01 + 2] * wx) * wy0 +
          (sData[p10 + 2] * wx0 + sData[p11 + 2] * wx) * wy,
      );
      out[dst + 3] = Math.round(
        (sData[p00 + 3] * wx0 + sData[p01 + 3] * wx) * wy0 +
          (sData[p10 + 3] * wx0 + sData[p11 + 3] * wx) * wy,
      );
    }
  }
  return out;
}

export function parseHexColorRgb(hex: string): [number, number, number] {
  const clean = (hex || '#b8b4ac').replace('#', '').trim();
  if (clean.length === 3) {
    return [
      parseInt(clean[0] + clean[0], 16),
      parseInt(clean[1] + clean[1], 16),
      parseInt(clean[2] + clean[2], 16),
    ];
  }
  if (clean.length >= 6) {
    return [
      parseInt(clean.slice(0, 2), 16),
      parseInt(clean.slice(2, 4), 16),
      parseInt(clean.slice(4, 6), 16),
    ];
  }
  return [184, 180, 172];
}

/** Area-weighted downsampling: preserve contributions from all source pixels. */
export function resizeRgbaArea(src: RawRgbaImage, w: number, h: number): Uint8ClampedArray {
  if (w >= src.width || h >= src.height) return resizeRgbaBilinear(src,w,h);
  const out=new Uint8ClampedArray(w*h*4);
  const sx=src.width/w, sy=src.height/h;
  for(let y=0;y<h;y++) for(let x=0;x<w;x++){
    const l=x*sx,r=(x+1)*sx,t=y*sy,b=(y+1)*sy;
    const sum=[0,0,0,0]; let total=0;
    for(let yy=Math.floor(t);yy<Math.min(src.height,Math.ceil(b));yy++)
      for(let xx=Math.floor(l);xx<Math.min(src.width,Math.ceil(r));xx++){
        const a=(Math.min(r,xx+1)-Math.max(l,xx))*(Math.min(b,yy+1)-Math.max(t,yy));
        const k=(yy*src.width+xx)*4;
        for(let j=0;j<4;j++)sum[j]+=src.data[k+j]*a;
        total+=a;
      }
    for(let j=0;j<4;j++)out[(y*w+x)*4+j]=sum[j]/total;
  }
  return out;
}
const lum=(r:number,g:number,b:number)=>Math.round(.2126*r+.7152*g+.0722*b);
const clamp=(v:number,lo:number,hi:number)=>Math.max(lo,Math.min(hi,v));

/** Correct only the inference copy. No clipping recovery claims or independent RGB auto-levels. */
export function adaptiveInferenceLighting(src: Uint8ClampedArray,w:number,h:number) {
  if(src.length!==w*h*4||w<1||h<1)throw new Error('Invalid RGBA dimensions');
  const n=w*h, hist=new Uint32Array(256), gray=new Uint8Array(n);
  for(let i=0;i<n;i++){let j=i*4;gray[i]=lum(src[j],src[j+1],src[j+2]);hist[gray[i]]++;}
  const quant=(q:number)=>{let s=0;for(let i=0;i<256;i++){s+=hist[i];if(s>=q*n)return i;}return 255;};
  const p05=quant(.05),p50=quant(.5),p95=quant(.95),range=p95-p05;
  const bright=p50>175 && (p05>60||range<95),dark=p50<65 && (p95<190||range<95);
  const flat=range<75 && range>=12;
  const report={p05,p50,p95,bright,dark,flat,corrected:false};
  if(range<12||(!bright&&!dark&&!flat))return {data:src,report};
  // Bounded global levels, with a conservative gamma adjustment.
  const black=clamp(p05-12,0,65), white=clamp(p95+12,190,255);
  const gamma=bright?1.25:dark?.78:1;
  const strength=bright||dark?.55:.30;
  // Contrast-limited local histogram LUTs, blended only for low dynamic range.
  const nx=Math.min(8,w),ny=Math.min(8,h),maps:Uint8Array[]=[];
  if(flat)for(let ty=0;ty<ny;ty++)for(let tx=0;tx<nx;tx++){
    const x0=Math.floor(tx*w/nx),x1=Math.floor((tx+1)*w/nx),y0=Math.floor(ty*h/ny),y1=Math.floor((ty+1)*h/ny);
    const bins=new Uint32Array(256),count=(x1-x0)*(y1-y0),limit=Math.max(1,Math.ceil(2*count/256));let excess=0;
    for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++)bins[gray[y*w+x]]++;
    for(let k=0;k<256;k++)if(bins[k]>limit){excess+=bins[k]-limit;bins[k]=limit;}
    const each=Math.floor(excess/256),rem=excess%256;
    let cumulative=0;const lut=new Uint8Array(256);
    for(let k=0;k<256;k++){cumulative+=bins[k]+each+(k<rem?1:0);lut[k]=Math.round(255*cumulative/count);}
    maps.push(lut);
  }
  const out=new Uint8ClampedArray(src);
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){
    const i=y*w+x,j=i*4,v=gray[i];
    const mapped=255*Math.pow(clamp((v-black)/(white-black),0,1),gamma);
    let target=v+strength*(mapped-v);
    if(flat){
      const gx=clamp((x+.5)*nx/w-.5,0,nx-1),gy=clamp((y+.5)*ny/h-.5,0,ny-1);
      const ix=Math.floor(gx),iy=Math.floor(gy),ix1=Math.min(nx-1,ix+1),iy1=Math.min(ny-1,iy+1),fx=gx-ix,fy=gy-iy;
      const local=(maps[iy*nx+ix][v]*(1-fx)+maps[iy*nx+ix1][v]*fx)*(1-fy)+(maps[iy1*nx+ix][v]*(1-fx)+maps[iy1*nx+ix1][v]*fx)*fy;
      target+=.16*(local-v);
    }
    // Shared channel offset preserves channel differences, bounded to avoid new clipping.
    const low=Math.min(src[j],src[j+1],src[j+2]),high=Math.max(src[j],src[j+1],src[j+2]);
    const delta=clamp(target-v,Math.max(-32,-low),Math.min(32,255-high));
    for(let k=0;k<3;k++)out[j+k]=src[j+k]+delta;
  }
  return {data:out,report:{...report,corrected:true}};
}

export function prepareSemanticRaster(source:RasterSource, size:number, flip=false):Uint8ClampedArray {
  const resized='data' in source && source.width>size && source.height>size
    ? resizeRgbaArea(source,size,size) : readRaster(source,size,size);
  const result=adaptiveInferenceLighting(resized,size,size).data;
  if(!flip)return result;
  return resizeRgbaBilinear({data:result,width:size,height:size},size,size,true);
}