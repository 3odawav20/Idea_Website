import type {Intrinsics,Plane,Vec3} from './depthPlanes';
export type Point={x:number;y:number};
export type AutoFrame={quad:Point[];widthCm:number;heightCm:number;source:'depth-estimate'|'image-bounds-estimate';anchor:Point};
const dot=(a:Vec3,b:Vec3)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const unit=(v:Vec3):Vec3=>{const l=Math.hypot(...v);return l>1e-8?[v[0]/l,v[1]/l,v[2]/l]:[0,0,0]};
const cross=(a:Vec3,b:Vec3):Vec3=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const clamp=(v:number,min:number,max:number)=>Math.max(min,Math.min(max,v));
export function estimateSurfaceFrame(mask:Uint8Array,w:number,h:number,floor:boolean,plane?:Plane|null,k?:Intrinsics|null):AutoFrame|null{
 let x0=w,y0=h,x1=0,y1=0,sx=0,sy=0,n=0;
 for(let y=0;y<h;y++)for(let x=0;x<w;x++)if(mask[y*w+x]){x0=Math.min(x0,x);x1=Math.max(x1,x+1);y0=Math.min(y0,y);y1=Math.max(y1,y+1);sx+=x+.5;sy+=y+.5;n++}
 if(n<12||x1-x0<2||y1-y0<2)return null;
 let anchor={x:sx/n,y:sy/n},best=Infinity;
 for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++)if(mask[y*w+x]){const d=(x+.5-sx/n)**2+(y+.5-sy/n)**2;if(d<best){best=d;anchor={x:x+.5,y:y+.5}}}
 const size=(ratio:number)=>({widthCm:Math.round(clamp((floor?320:260)*ratio,60,1200)),heightCm:floor?320:260});
 const fallback:AutoFrame={quad:[{x:x0,y:y0},{x:x1,y:y0},{x:x1,y:y1},{x:x0,y:y1}],...size((x1-x0)/(y1-y0)),source:'image-bounds-estimate',anchor};
 if(!plane||!k||!Number.isFinite(plane.offset)||Math.abs(plane.offset)<1e-7)return fallback;
 const normal=unit(plane.normal);let u=unit([1-normal[0]*normal[0],-normal[0]*normal[1],-normal[0]*normal[2]]);
 if(!floor){const horizontal=unit(cross([0,1,0],normal));if(Math.hypot(...horizontal)>.5)u=horizontal;}
 if(Math.hypot(...u)<.5)return fallback;if(u[0]<0)u=u.map(v=>-v) as Vec3;
 let v=unit(cross(normal,u));if(floor?v[2]>0:v[1]<0)v=v.map(a=>-a) as Vec3;
 const origin=normal.map(a=>-plane.offset*a) as Vec3;
 const project=(a:number,b:number):Point|null=>{const q=origin.map((o,i)=>o+a*u[i]+b*v[i]) as Vec3;if(q[2]<=1e-6)return null;return{x:q[0]/q[2]*k.fx+k.cx,y:q[1]/q[2]*k.fy+k.cy}};
 const coords=(x:number,y:number):[number,number]|null=>{const ray:Vec3=[(x-k.cx)/k.fx,(y-k.cy)/k.fy,1];const den=dot(normal,ray);if(Math.abs(den)<1e-6)return null;const z=-plane.offset/den;if(z<=0||!Number.isFinite(z))return null;const q=ray.map(a=>a*z) as Vec3;return[dot(q,u),dot(q,v)]};
 let a0=Infinity,b0=Infinity,a1=-Infinity,b1=-Infinity;
 for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++)if(mask[y*w+x]){
  for(const [xx,yy] of [[x,y],[x+1,y],[x+1,y+1],[x,y+1]]){const ab=coords(xx,yy);if(!ab)return fallback;a0=Math.min(a0,ab[0]);a1=Math.max(a1,ab[0]);b0=Math.min(b0,ab[1]);b1=Math.max(b1,ab[1])}
 }
 if(a1-a0<1e-6||b1-b0<1e-6)return fallback;
 const quad=[project(a0,b0),project(a1,b0),project(a1,b1),project(a0,b1)];
 if(quad.some(q=>!q||!Number.isFinite(q.x)||!Number.isFinite(q.y)||q.x< -2*w||q.x>3*w||q.y< -2*h||q.y>3*h))return fallback;
 return{quad:quad as Point[],...size((a1-a0)/(b1-b0)),source:'depth-estimate',anchor};
}
// Only recover pixels supported by the semantic class and its immediate interior.
// Pixels classified as furniture, ceiling, glass etc. are never added.
export function recoverSemanticInterior(mask:Uint8Array,labels:Uint8Array,w:number,h:number,cls:number):Uint8Array{
 const out=mask.slice();
 if(!mask.some(Boolean))return out;
 for(let y=0;y<h;y++)for(let x=0;x<w;x++){const i=y*w+x;if(labels[i]!==cls){out[i]=0;continue}if(out[i])continue;let interior=true;
  for(let dy=-1;dy<=1&&interior;dy++)for(let dx=-1;dx<=1;dx++){const xx=x+dx,yy=y+dy;if(xx>=0&&xx<w&&yy>=0&&yy<h&&labels[yy*w+xx]!==cls){interior=false;break}}
  if(interior)out[i]=255;
 }
 return out;
}
