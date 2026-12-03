import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ProgressiveFluxLoader } from './components/ui/progressive-flux-loader';
import { visualizerWordmark } from './brandingWordmark';
const names=['black','red','green','gold'];
const photos=names.map(name=>import.meta.env.BASE_URL+'rooms/processing-v1/'+name+'.webp');
const appleTouch=()=>/iPhone|iPad|iPod/i.test(navigator.userAgent)||(/Macintosh/i.test(navigator.userAgent)&&navigator.maxTouchPoints>1);
export const isAppleMobile=appleTouch;
export function MobileRoomLoader({progress,stage,lang,dark}:{progress:number;stage:string;lang:'en'|'ar';dark:boolean}){
 const [pair,setPair]=useState(0);
 const [ready,setReady]=useState(false);
 const tr=(en:string,ar:string)=>lang==='ar'?ar:en;
 const phases:Record<string,string>={
 'reading-photo':tr('Preparing your photo','جاري تجهيز الصورة'),
 'loading-models':tr('Loading AI models','جاري تحميل نماذج الذكاء الاصطناعي'),
 'stage1-loading':tr('Preparing surface detection','جاري تجهيز تحليل الأسطح'),
 'stage1':tr('Analyzing your room','جاري تحليل الغرفة'),
 'stage2-encoder-load':tr('Preparing fine details','جاري تجهيز التفاصيل'),
 'stage2-encoder':tr('Analyzing fine details','جاري تحليل التفاصيل'),
 'stage2-decoder-load':tr('Preparing surface masks','جاري تجهيز الأسطح'),
 'stage2-furniture':tr('Protecting your furniture','جاري حماية الأثاث'),
 'stage2-floor':tr('Refining the floor','جاري تحديد الأرضية'),
 'stage2-wall':tr('Refining the walls','جاري تحديد الحوائط'),
 'finalizing':tr('Finishing your room','جاري إنهاء المعاينة'),
 'complete':tr('Your room is ready','غرفتك جاهزة')
 };
 useEffect(()=>{
   let alive=true;
   const images=photos.map(url=>{const im=new Image();im.decoding='async';im.src=url;return im});
   Promise.all(images.map(im=>im.decode().catch(()=>undefined))).then(()=>{if(alive)setReady(true)});
   const before=document.body.style.overflow;
   document.body.style.overflow='hidden';
   return()=>{alive=false;document.body.style.overflow=before};
 },[]);
 useEffect(()=>{
   if(!ready||matchMedia('(prefers-reduced-motion: reduce)').matches)return;
   const timer=window.setInterval(()=>setPair(p=>(p+1)%photos.length),6000);
   return()=>clearInterval(timer);
 },[ready]);
 return createPortal(<div className={'idea-room-loading '+(dark?'is-dark':'is-light')} data-testid="mobile-room-loading" dir={lang==='ar'?'rtl':'ltr'} role="status" aria-live="polite">
   <div className="idea-loading-scene" aria-hidden="true" dir="ltr">
     <img className="idea-scene-base" src={photos[pair]} alt="" />
     {ready&&<div className="idea-scene-sweep" key={pair}>
       <img className="idea-scene-after" src={photos[(pair+1)%photos.length]} alt=""/>

     </div>}
     {ready&&<div className="idea-scene-divider" key={"divider-"+pair}><span aria-hidden="true">‹ ›</span></div>}
     <span className="idea-scene-before">{tr('BEFORE','قبل')}</span>
     <span className="idea-scene-label">{tr('AFTER','بعد')}</span>
   </div>
   <div className="idea-loading-shade" aria-hidden="true"/>
   <img className="idea-loading-wordmark" src={visualizerWordmark} alt="AI Visualizer"/>
   <div className="idea-loading-center">
      <span className="idea-loading-eyebrow">{tr('IDEA / DESIGN YOUR SPACE','IDEA / صمّم مساحتك')}</span>
      <ProgressiveFluxLoader value={progress*100} label={phases[stage]??tr('Preparing your room','جاري تجهيز الغرفة')}/>
      <p>{tr('Keep this page open while we prepare your room.','خليك في الصفحة أثناء تجهيز الغرفة.')}</p>
   </div>
   <span className="idea-loading-caption">{tr('Design inspiration • sample finishes','إلهام للتصميم • تشطيبات تجريبية')}</span>
 </div>,document.body);
}
