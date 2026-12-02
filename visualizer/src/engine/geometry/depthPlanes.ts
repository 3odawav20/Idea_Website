/* Independent implementation of standard projective geometry and RANSAC.
 * No source from the unlicensed reference repository is included.
 */
export type Vec3=[number,number,number];
export type Intrinsics={fx:number;fy:number;cx:number;cy:number;source:'orthogonal-vanishing-points'|'user-calibrated'|'canonical-projective-frame';metric:boolean;warning:string};
export type Plane={normal:Vec3;offset:number;inliers:number;supportRatio:number;meanResidual:number};
export type FloorEdgeEvidence={rgb:Uint8ClampedArray;hardProtection:Uint8Array;floorCandidates:Uint8Array};
export type DepthGeometry={camera:Intrinsics;grid:[number,number];depthKind:'relative-inverse';planes:Plane[];planeMasks:Uint8Array[];normalImage:Uint8ClampedArray;normalSize:[number,number];wallCoverage:number;milliseconds:number};
const dot=(a:Vec3,b:Vec3)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const sub=(a:Vec3,b:Vec3):Vec3=>[a[0]-b[0],a[1]-b[1],a[2]-b[2]];
const cross=(a:Vec3,b:Vec3):Vec3=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const unit=(a:Vec3):Vec3=>{const n=Math.hypot(...a);return n>1e-9?[a[0]/n,a[1]/n,a[2]/n]:[0,0,0]};
export function cameraFromVanishingPoints(a:{x:number;y:number},b:{x:number;y:number},w:number,h:number):Intrinsics|null{const cx=w/2,cy=h/2,f2=-((a.x-cx)*(b.x-cx)+(a.y-cy)*(b.y-cy));if(!Number.isFinite(f2)||f2<=0)return null;const f=Math.sqrt(f2);return{fx:f,fy:f,cx,cy,source:'orthogonal-vanishing-points',metric:false,warning:'Assumes orthogonal directions, square pixels and centered principal point. Depth still has no metric scale.'}}
export function canonicalCamera(w:number,h:number):Intrinsics{return{fx:w,fy:w,cx:w/2,cy:h/2,source:'canonical-projective-frame',metric:false,warning:'Not a measured or estimated real camera. Normalized projective coordinates are used only for relative plane grouping. Enter a measured plane reference for material scale.'}}
export function unproject(x:number,y:number,z:number,k:Intrinsics):Vec3{return[(x-k.cx)*z/k.fx,(y-k.cy)*z/k.fy,z]}
export function fitPlaneRansac(points:Vec3[],normals:Vec3[]|null=null,iterations=220,threshold=.025,seed=41271):{plane:Plane;indices:number[]}|null{if(points.length<12)return null;let state=seed>>>0;const random=()=>{state=(1664525*state+1013904223)>>>0;return state/4294967296};let best:number[]=[],bestN:Vec3=[0,0,0],bestD=0;
 for(let it=0;it<iterations;it++){const a=points[Math.floor(random()*points.length)],b=points[Math.floor(random()*points.length)],c=points[Math.floor(random()*points.length)];let n=unit(cross(sub(b,a),sub(c,a)));if(Math.hypot(...n)<.5)continue;let d=-dot(n,a);if(d<0){n=n.map(v=>-v) as Vec3;d=-d}const ids:number[]=[];for(let i=0;i<points.length;i++){if(Math.abs(dot(n,points[i])+d)>threshold)continue;if(normals&&Math.abs(dot(n,normals[i]))<.86)continue;ids.push(i)}if(ids.length>best.length){best=ids;bestN=n;bestD=d}}
 if(best.length<12)return null;const meanResidual=best.reduce((s,i)=>s+Math.abs(dot(bestN,points[i])+bestD),0)/best.length;return{plane:{normal:bestN,offset:bestD,inliers:best.length,supportRatio:best.length/points.length,meanResidual},indices:best}}
function bilinear(data:Float32Array,w:number,h:number,x:number,y:number){x=Math.max(0,Math.min(w-1,x));y=Math.max(0,Math.min(h-1,y));const a=Math.floor(x),b=Math.floor(y),u=Math.min(a+1,w-1),v=Math.min(b+1,h-1),fx=x-a,fy=y-b;return(data[b*w+a]*(1-fx)+data[b*w+u]*fx)*(1-fy)+(data[v*w+a]*(1-fx)+data[v*w+u]*fx)*fy}
function medianDepth(depth: Float32Array) {
 const relative = Array.from(depth).filter(value => Number.isFinite(value) && value > 0).sort((a, b) => a - b);
 if (!relative.length) throw Error('DEPTH_HAS_NO_FINITE_VALUES');
 return relative[Math.floor(relative.length / 2)];
}

// When the two independent fits strongly disagree with the semantic class
// near their junction, keep the original pixel. Never transfer it to a
// different surface on depth evidence alone.
export function protectSurfaceJunction(depth: Float32Array, dw: number, dh: number, floor: Uint8Array,
 wall: Uint8Array, w: number, h: number, geometry: DepthGeometry, floorPlane?: Plane) {
 if (!floorPlane || floorPlane.supportRatio < .28) return 0;
 const candidateWalls = geometry.planes.filter(plane =>
  plane.supportRatio >= .27 && Math.abs(dot(plane.normal, floorPlane.normal)) < .86);
 if (!candidateWalls.length) return 0;
 const median = medianDepth(depth), offsets = [-5, -3, 0, 3, 5];
 const floorChanges: number[] = [], wallChanges: number[] = [];
 for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
  const index = y * w + x, isFloor = Boolean(floor[index]);
  if (!isFloor && !wall[index]) continue;
  const opposite = isFloor ? wall : floor;
  if (!offsets.some(dy => offsets.some(dx => x + dx >= 0 && x + dx < w &&
    y + dy >= 0 && y + dy < h && opposite[(y + dy) * w + x + dx]))) continue;
  const px = (x + .5) * dw / w - .5, py = (y + .5) * dh / h - .5;
  const z = median / Math.max(median * .02, bilinear(depth, dw, dh, px, py));
  const point = unproject(x + .5, y + .5, z, geometry.camera);
  const floorError = Math.abs(dot(floorPlane.normal, point) + floorPlane.offset);
  const wallError = Math.min(...candidateWalls.map(plane => Math.abs(dot(plane.normal, point) + plane.offset)));
  if (isFloor && floorError > .075 && wallError < .024) floorChanges.push(index);
  if (!isFloor && wallError > .075 && floorError < .024) wallChanges.push(index);
 }
 for (const index of floorChanges) floor[index] = 0;
 for (const index of wallChanges) {
  wall[index] = 0;
  for (const mask of geometry.planeMasks) mask[index] = 0;
 }
 return floorChanges.length + wallChanges.length;
}

export function recoverFloorEdges(depth: Float32Array, dw: number, dh: number, w: number, h: number,
 floor: Uint8Array, wall: Uint8Array, plane: Plane | undefined, camera: Intrinsics,
 evidence: FloorEdgeEvidence) {
 if (!plane || plane.supportRatio < .65) return 0;
 const median = medianDepth(depth), maxDepthDeviation = Math.min(.022, Math.max(.007, plane.meanResidual * 4));
 const queue = new Int32Array(w * h), steps = new Uint8Array(w * h);
 const maxSteps = Math.max(4, Math.min(17, Math.round(Math.min(w, h) * .02)));
 const eligible = (pixel: number) => evidence.floorCandidates[pixel] && !evidence.hardProtection[pixel] &&
  !wall[pixel] && !floor[pixel];
 let tail = 0;
 for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
  const position = y * w + x;
  if (!floor[position]) continue;
  if ((x && eligible(position - 1)) || (x + 1 < w && eligible(position + 1)) ||
      (y && eligible(position - w)) || (y + 1 < h && eligible(position + w))) queue[tail++] = position;
 }
 let recovered = 0;
 for (let head = 0; head < tail; head++) {
  const source = queue[head], x = source % w;
  if (steps[source] >= maxSteps) continue;
  for (const next of [x ? source - 1 : -1, x + 1 < w ? source + 1 : -1, source - w, source + w]) {
   if (!eligible(next)) continue;
   const p = source * 4, q = next * 4;
   const delta = (Math.abs(evidence.rgb[p]-evidence.rgb[q]) + Math.abs(evidence.rgb[p+1]-evidence.rgb[q+1]) +
    Math.abs(evidence.rgb[p+2]-evidence.rgb[q+2])) / 3;
   if (delta > 19) continue;
   const nx = next % w + .5, ny = Math.floor(next / w) + .5;
   const invDepth = bilinear(depth, dw, dh, nx * dw / w - .5, ny * dh / h - .5);
   const point = unproject(nx, ny, median / Math.max(median * .02, invDepth), camera);
   const residual = dot(plane.normal, point) + plane.offset;
   if (residual < -maxDepthDeviation || residual > maxDepthDeviation * .4) continue;
   floor[next] = 255; steps[next] = steps[source] + 1; queue[tail++] = next; recovered++;
  }
 }
 return recovered;
}
export function analyzeDepthPlanes(depth:Float32Array,dw:number,dh:number,wallMask:Uint8Array,mw:number,mh:number,camera?:Intrinsics):DepthGeometry{const start=performance.now(),w=Math.min(320,mw),h=Math.max(2,Math.round(mh*w/mw));const fullCamera=camera||canonicalCamera(mw,mh),k={...fullCamera,fx:fullCamera.fx*w/mw,fy:fullCamera.fy*h/mh,cx:fullCamera.cx*w/mw,cy:fullCamera.cy*h/mh};const median=medianDepth(depth);const positions:Vec3[]=new Array(w*h),normals:Vec3[]=new Array(w*h),eligible=new Uint8Array(w*h),normalImage=new Uint8ClampedArray(w*h*4);
 for(let y=0;y<h;y++)for(let x=0;x<w;x++){const z=median/Math.max(median*.02,bilinear(depth,dw,dh,(x+.5)*dw/w-.5,(y+.5)*dh/h-.5));positions[y*w+x]=unproject(x,y,z,k);eligible[y*w+x]=wallMask[Math.min(mh-1,Math.floor((y+.5)*mh/h))*mw+Math.min(mw-1,Math.floor((x+.5)*mw/w))]>128?1:0}
 const rawPositions=positions.slice();for(let y=1;y<h-1;y++)for(let x=1;x<w-1;x++){const i=y*w+x;if(!eligible[i])continue;const center=rawPositions[i][2],sigma=Math.max(.005,center*.04);let sum=0,weight=0;for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++){const j=(y+dy)*w+x+dx;if(!eligible[j])continue;const z=rawPositions[j][2],v=Math.exp(-((z-center)*(z-center))/(2*sigma*sigma))/(1+dx*dx+dy*dy);sum+=z*v;weight+=v}positions[i]=unproject(x,y,sum/weight,k)}
 const maskEligibility=eligible.slice();
 for(let y=1;y<h-1;y++)for(let x=1;x<w-1;x++){const i=y*w+x;let n=unit(cross(sub(positions[i+1],positions[i-1]),sub(positions[i+w],positions[i-w])));if(dot(n,positions[i])>0)n=n.map(v=>-v) as Vec3;normals[i]=n;normalImage.set([...n.map(v=>Math.round((v*.5+.5)*255)),255],i*4);if(!maskEligibility[i-1]||!maskEligibility[i+1]||!maskEligibility[i-w]||!maskEligibility[i+w])eligible[i]=0}
 const candidates:number[]=[];for(let i=0;i<eligible.length;i++)if(eligible[i]&&normals[i])candidates.push(i);let remaining=candidates.slice();const assignments=new Int16Array(w*h);assignments.fill(-1);const planes:Plane[]=[];
 for(let n=0;n<6&&remaining.length>=Math.max(80,candidates.length*.04);n++){const result=fitPlaneRansac(remaining.map(i=>positions[i]),remaining.map(i=>normals[i]),220,.025,41271+n);if(!result||result.indices.length<Math.max(80,candidates.length*.06))break;const chosen=new Set(result.indices);result.indices.forEach(i=>assignments[remaining[i]]=planes.length);planes.push(result.plane);remaining=remaining.filter((_,i)=>!chosen.has(i))}
 // Fill only points consistent with an observed plane; never fabricate unsupported planes.
 for(let i=0;i<assignments.length;i++){if(assignments[i]>=0||!eligible[i]||!normals[i])continue;let best=-1,cost=Infinity;planes.forEach((p,j)=>{const d=Math.abs(dot(p.normal,positions[i])+p.offset),score=d+.035*(1-Math.abs(dot(p.normal,normals[i])));if(d<.12&&score<cost){cost=score;best=j}});assignments[i]=best}
 // Normal-coherent spatial voting removes isolated estimator speckles without crossing semantic foreground.
 const rawAssignments=assignments.slice();for(let y=1;y<h-1;y++)for(let x=1;x<w-1;x++){const i=y*w+x;if(!eligible[i]||!normals[i])continue;const votes=new Float32Array(planes.length);for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++){const j=(y+dy)*w+x+dx,label=rawAssignments[j];if(label<0||!normals[j])continue;const coherence=Math.abs(dot(normals[i],normals[j]));if(coherence>.9)votes[label]+=coherence/(1+dx*dx+dy*dy)}let best=rawAssignments[i],score=0;votes.forEach((v,j)=>{if(v>score){score=v;best=j}});if(score>=1.5)assignments[i]=best}
 // At the full segmentation resolution, masks remain strictly inside the SAM wall mask.
 const masks=planes.map(()=>new Uint8Array(mw*mh));let assigned=0,total=0;for(let y=0;y<mh;y++)for(let x=0;x<mw;x++){const i=y*mw+x;if(!wallMask[i])continue;total++;const gi=Math.min(h-1,Math.floor((y+.5)*h/mh))*w+Math.min(w-1,Math.floor((x+.5)*w/mw)),label=assignments[gi];if(label>=0){masks[label][i]=255;assigned++}}
 return{camera:fullCamera,grid:[w,h],depthKind:'relative-inverse',planes,planeMasks:masks,normalImage,normalSize:[w,h],wallCoverage:total?assigned/total:0,milliseconds:performance.now()-start}}
