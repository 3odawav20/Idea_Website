import test from 'node:test';
import assert from 'node:assert/strict';
import {adaptiveInferenceLighting,resizeRgbaArea} from '../src/engine/pipeline/rgbaUtil.ts';
const make=(lo,hi,w=64,h=64)=>{let data=new Uint8ClampedArray(w*h*4);for(let i=0;i<w*h;i++){let v=lo+(hi-lo)*(i%w)/(w-1);data.set([v,v,v,255],i*4)}return data};
test('well-exposed gradient bypasses correction',()=>{let a=make(10,245);let r=adaptiveInferenceLighting(a,64,64);assert.equal(r.report.corrected,false);assert.deepEqual(r.data,a)});
test('bright flat input is corrected without mutating source',()=>{let a=make(190,235),b=a.slice(),r=adaptiveInferenceLighting(a,64,64);assert.equal(r.report.corrected,true);assert.deepEqual(a,b);assert.ok(r.data.some((v,i)=>v!==a[i]));assert.equal(r.data.length,a.length)});
test('dark flat input is corrected and fully clipped input is not fabricated',()=>{let a=make(8,50);assert.equal(adaptiveInferenceLighting(a,64,64).report.corrected,true);let b=make(255,255);assert.equal(adaptiveInferenceLighting(b,64,64).report.corrected,false)});
test('area resize keeps all four pixels in average',()=>{let data=new Uint8ClampedArray([0,0,0,255,100,100,100,255,200,200,200,255,100,100,100,255]);assert.deepEqual([...resizeRgbaArea({data,width:2,height:2},1,1)],[100,100,100,255])});
