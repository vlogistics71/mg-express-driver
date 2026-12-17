/* Driver route preview — free Google Maps Embed API only. No job writes or routing API calls. */
(function(root,factory){
 const api=factory();
 if(typeof module==="object"&&module.exports)module.exports=api;
 else root.MGDriverRoutePreview=api;
})(typeof globalThis!=="undefined"?globalThis:this,function(){
 "use strict";
 const clean=v=>String(v??"").trim();
 const join=(...v)=>v.map(clean).filter(Boolean).join(", ");
 function address(row,prefix=""){
   const p=prefix?prefix+"_":"";
   const street=clean(row?.[p+"address"]);
   if(!street)return "";
   return join(street,row?.[p+"city"],row?.[p+"state"],row?.[p+"zip"]);
 }
 function stops(job){
   if(!job||job._stopsError||!Array.isArray(job._stops))return [];
   const rows=job._stops.filter(s=>s.stop_type==="drop").slice().sort((a,b)=>Number(a.sequence)-Number(b.sequence));
   const pickup=job._stops.find(s=>s.stop_type==="pickup");
   const points=[pickup?address(pickup):address(job,"pickup"),...(rows.length?rows.map(s=>address(s)):[address(job,"delivery")])];
   return points.every(Boolean)?points:[];
 }
 // Maps URLs can support as few as three waypoints on mobile browsers.
 // Use at most four delivery stops per segment, retaining all stops in order.
 function segments(points){
   const list=[];
   for(let start=0;start<points.length-1;start+=4)list.push({start,end:Math.min(start+4,points.length-1),points:points.slice(start,start+5)});
   return list;
 }
 // Conservative mileage-based framing: leave room around the route on narrow phones.
 // No extra geocoding or routing requests. Missing distances keep Google auto-fit.
 function routeZoom(distance){
   const n=Number(distance);
   return Number.isFinite(n)&&n>0?Math.max(1,Math.min(15,Math.floor(Math.log2(14000/n)))):null;
 }
 function segmentMiles(job,part,total,count){
   if(count===1)return total;
   const rows=(job._stops||[]).filter(s=>s.stop_type==="drop").slice().sort((a,b)=>Number(a.sequence)-Number(b.sequence)).slice(part.start,part.end);
   if(rows.length===part.end-part.start&&rows.every(s=>clean(s.leg_miles)&&Number.isFinite(Number(s.leg_miles))&&Number(s.leg_miles)>=0))return rows.reduce((a,s)=>a+Number(s.leg_miles),0);
   return null;
 }
 function url(part,key,zoom=null){
   if(!part||part.points.length<2)return "";
   const path=key?"https://www.google.com/maps/embed/v1/directions":"https://www.google.com/maps/dir/";
   const u=new URL(path),p=part.points;
   if(key){u.searchParams.set("key",key);u.searchParams.set("mode","driving");if(Number.isInteger(zoom)&&zoom>=0&&zoom<=21)u.searchParams.set("zoom",String(zoom));}
   else {u.searchParams.set("api","1");u.searchParams.set("travelmode","driving");}
   u.searchParams.set("origin",p[0]);u.searchParams.set("destination",p[p.length-1]);
   if(p.length>2)u.searchParams.set("waypoints",p.slice(1,-1).join("|"));
   return u.toString();
 }
 function miles(job){
   for(const v of [job.quoted_route_miles,job.estimated_miles]){
     if(clean(v)&&Number.isFinite(Number(v))&&Number(v)>0)return Number(v);
   }
   const rows=(job._stops||[]).filter(s=>s.stop_type==="drop");
   if(rows.length&&rows.every(s=>clean(s.leg_miles)&&Number.isFinite(Number(s.leg_miles))&&Number(s.leg_miles)>=0)){
     const total=rows.reduce((a,s)=>a+Number(s.leg_miles),0);if(total>0)return total;
   }
   const match=String(job.special_instructions||"").match(/^\s*(?:Calculated route miles|Estimated miles)\s*:\s*(\d+(?:\.\d+)?)/im);
   return match&&Number(match[1])>0?Number(match[1]):null;
 }
 let configPromise=null;
 let viewPreference=null;
 function defaultView(){return {visible:true,expanded:true,current:0};}
 function reset(){viewPreference=null;}
 function config(){
   if(!configPromise)configPromise=fetch("/.netlify/functions/driver-map-embed-config",{credentials:"same-origin",cache:"no-store"}).then(r=>r.ok?r.json():{}).then(x=>clean(x.apiKey)).catch(()=> "").then(key=>{if(!key)configPromise=null;return key;});
   return configPromise;
 }
 function node(tag,cls,text){
   const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n;
 }
 function attach(host,job){
   if(!host||!job)return;
   const points=stops(job);if(points.length<2){host.hidden=true;return;}
   const parts=segments(points);
   const signature=JSON.stringify([job.id,points]);
   if(viewPreference?.signature!==signature)viewPreference={signature,...defaultView()};
   const preference=viewPreference;
   let current=preference.current,loaded=false,busy=false,expanded=preference.expanded,iframe=null;
   const header=node("div","mg-driver-map-head"),title=node("strong","","Route Preview");
   const toggle=node("button","mg-driver-map-button","Show map");toggle.type="button";toggle.setAttribute("aria-expanded","false");
   header.append(title,toggle);
   const total=miles(job);
   const embedUrl=(part,key)=>url(part,key,routeZoom(segmentMiles(job,part,total,parts.length)));
   const summary=node("div","mg-driver-map-summary",[(total?total.toFixed(1)+" mi · saved route":""),(points.length-1)+" drop"+(points.length===2?"":"s")].filter(Boolean).join(" · "));
   const map=node("div","mg-driver-map-frame");map.classList.toggle("mg-driver-map-expanded",expanded);map.hidden=true;
   const status=node("p","mg-driver-map-note","");status.hidden=true;status.setAttribute("role","status");
   const actions=node("div","mg-driver-map-actions");
   const open=node("a","mg-driver-map-button","Open in Google Maps");open.target="_blank";open.rel="noopener noreferrer";
   const expand=node("button","mg-driver-map-button",expanded?"Collapse":"Expand");expand.type="button";expand.hidden=true;
   const pager=node("div","mg-driver-map-pager");pager.hidden=parts.length===1;
   const prev=node("button","mg-driver-map-button","Previous");prev.type="button";
   const next=node("button","mg-driver-map-button","Next");next.type="button";
   const label=node("span","","");pager.append(prev,label,next);
   actions.append(open,expand);host.append(header,summary,pager,map,status,actions);
   function updatePart(){
     const part=parts[current];preference.current=current;open.href=url(part,"");
     label.textContent="Route "+(current+1)+" / "+parts.length+" · drops "+(part.start+1)+"–"+part.end;
     prev.disabled=current===0;next.disabled=current===parts.length-1;
     if(iframe&&loaded)iframe.src=embedUrl(part,iframe.dataset.key);
   }
   async function show(){
     if(busy)return;
     if(loaded){map.hidden=!map.hidden;preference.visible=!map.hidden;toggle.textContent=map.hidden?"Show map":"Hide map";toggle.setAttribute("aria-expanded",String(!map.hidden));expand.hidden=map.hidden;return;}
     busy=true;preference.visible=true;toggle.disabled=true;toggle.textContent="Loading…";
     try{
       const key=await config();if(!host.isConnected)return;
       if(!key){status.textContent="In-page map setup is pending. Open in Google Maps for the full route and drive time.";status.hidden=false;return;}
       iframe=node("iframe","mg-driver-map-iframe");iframe.title="Driving route preview";iframe.referrerPolicy="strict-origin-when-cross-origin";iframe.allowFullscreen=true;iframe.loading="lazy";iframe.dataset.key=key;
       iframe.src=embedUrl(parts[current],key);map.replaceChildren(iframe);map.hidden=false;loaded=true;
       toggle.setAttribute("aria-expanded","true");expand.hidden=false;status.hidden=false;status.textContent="Preview follows dispatch stop order. Drive time and route may differ from the saved job mileage.";
     }finally{busy=false;toggle.disabled=false;toggle.textContent=loaded&&!map.hidden?"Hide map":"Show map";}
   }
   toggle.addEventListener("click",show);
   expand.addEventListener("click",()=>{expanded=!expanded;preference.expanded=expanded;map.classList.toggle("mg-driver-map-expanded",expanded);expand.textContent=expanded?"Collapse":"Expand";});
   prev.addEventListener("click",()=>{if(current>0){current--;updatePart();}});
   next.addEventListener("click",()=>{if(current<parts.length-1){current++;updatePart();}});
   updatePart();
   if(preference.visible)void show();
 }
 return {stops,segments,url,miles,attach,reset,defaultView,routeZoom,segmentMiles};
});
