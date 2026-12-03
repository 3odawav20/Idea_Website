import React from 'react';
/** Controlled, dependency-free adaptation of the supplied ProgressiveFluxLoader.
 * Preserve real progress, phased label, orange flux gradient, glow and moving sheen.
 */
export interface ProgressiveFluxPhase { at:number; label:string }
export interface ProgressiveFluxLoaderProps {
 value:number; phases?:ProgressiveFluxPhase[]; label?:string; gradient?:string;
}
export function ProgressiveFluxLoader({value,phases=[],label,gradient}:ProgressiveFluxLoaderProps) {
 const current=Number.isFinite(value)?Math.max(0,Math.min(100,value)):0;
 const active=label??[...phases].sort((a,b)=>a.at-b.at).filter(p=>p.at<=current).at(-1)?.label??'';
 return <div className="idea-flux">
   <div className="idea-flux-label" key={active} aria-hidden="true">{active}</div>
   <div className="idea-flux-row">
     <div className="idea-flux-track" role="progressbar" aria-label="Room preparation" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(current)} aria-valuetext={String(Math.round(current))+'% - '+active}>
       <div className="idea-flux-fill" style={{width:current+'%',background:gradient}}><span className="idea-flux-sheen" aria-hidden="true"/></div>
     </div>
     <span className="idea-flux-percent" aria-hidden="true">{Math.round(current)}%</span>
   </div>
 </div>
}
