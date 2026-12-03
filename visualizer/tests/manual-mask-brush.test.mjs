import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
const src = readFileSync(new URL('../src/engine/pipeline/manualMaskBrush.ts',import.meta.url),'utf8');
const {outputText} = ts.transpileModule(src,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}});
const {paintMaskStroke,composeEditedMask} = await import('data:text/javascript;base64,'+Buffer.from(outputText).toString('base64'));
const w=101,h=101,i=(x,y)=>y*w+x;
const stroke=(mode,points=[{x:.5,y:.5}])=>({mode,points,radius:.1,feather:.6});
test('eraser restores the image at the center and softly fades the edge',()=>{
 const original=new Uint8Array(w*h).fill(255), edits=new Int16Array(w*h);
 paintMaskStroke(edits,w,h,stroke('erase'));
 const mask=composeEditedMask(original,edits,new Uint8Array(w*h));
 assert.equal(mask.alpha[i(50,50)],0);
 assert(mask.alpha[i(57,50)]>0 && mask.alpha[i(57,50)]<255);
 assert.equal(mask.alpha[i(63,50)],255);
 assert.equal(original[i(50,50)],255);
});
test('pencil bridges strokes continuously but cannot paint protected furniture',()=>{
 const original=new Uint8Array(w*h), edits=new Int16Array(w*h), protect=new Uint8Array(w*h);
 protect[i(50,50)]=255;
 paintMaskStroke(edits,w,h,stroke('add',[{x:.2,y:.5},{x:.8,y:.5}]));
 const mask=composeEditedMask(original,edits,protect);
 assert.equal(mask.alpha[i(49,50)],255);
 assert.equal(mask.alpha[i(50,50)],0);
 assert.equal(mask.alpha[i(61,50)],255);
 assert.equal(mask.alpha[i(20,80)],0);
});
test('a second stroke can reverse the first without altering the base layer',()=>{
 const original=new Uint8Array(w*h), edits=new Int16Array(w*h);
 paintMaskStroke(edits,w,h,stroke('add'));
 paintMaskStroke(edits,w,h,stroke('erase'));
 const mask=composeEditedMask(original,edits,new Uint8Array(w*h));
 assert.equal(mask.alpha[i(50,50)],0);
 assert.equal(original.reduce((a,b)=>a+b,0),0);
});
