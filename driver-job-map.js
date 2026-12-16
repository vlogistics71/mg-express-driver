"use strict";
const mgJobMapCore=(function routeCore(){
 const clean=v=>String(v??"").trim(),join=(...p)=>p.map(clean).filter(Boolean).join(", ");
 function address(row,prefix=""){const k=prefix?prefix+"_":"";return clean(row[k+"address"])?join(row[k+"address"],row[k+"city"]||row[prefix+"City"],row[k+"state"]||row[prefix+"State"],row[k+"zip"]||row[k+"postal_code"]||row[k+"postcode"]):"";}
 function model(job,status){
  const rows=Array.isArray(job._stops)?job._stops:[],pickup=rows.find(s=>s.stop_type==="pickup"),drops=rows.filter(s=>s.stop_type==="drop").sort((a,b)=>Number(a.sequence)-Number(b.sequence));
  const picked=["picked_up","en_route_to_delivery","arrived_at_delivery","delivered"].includes(status);
  const stops=[{label:"A",type:"Pickup",address:address(pickup||{})||address(job,"pickup"),status:picked||pickup?.status==="completed"?"Completed":"Pending"}];
  function add(type,addr,status){const i=stops.length;stops.push({label:i<26?String.fromCharCode(65+i):String(i+1),type,address:addr,status});}
  if(!job._stopsError){
   if(drops.length)drops.forEach((s,i)=>add("Delivery "+(i+1),address(s),s.status==="completed"?"Completed":s.dispatch_resolved_at?"Resolved by dispatch":s.status==="failed"?"Problem · dispatch review":s.status==="skipped"?"Skipped · dispatch review":"Pending"));
   else add("Delivery",address(job,"delivery"),status==="delivered"?"Completed":"Pending");
   if(["true","1","yes"].includes(clean(job.return_required).toLowerCase()))add("Return",clean(job.return_location_type).toLowerCase()==="same_as_pickup"?stops[0].address:address(job,"return"),"Required");
  }
  return {stops,partial:Boolean(job._stopsError),flexible:!!drops.length&&pickup?.route_mode!=="fixed"};
 }
 function query(base,params){return base+"?"+Object.entries(params).map(([k,v])=>encodeURIComponent(k)+"="+encodeURIComponent(v)).join("&");}
 function directions(stops,key=""){
  if(stops.length<2||stops.some(s=>!s.address)||stops.length>(key?22:5))return "";
  const params={...(key?{key,mode:"driving"}:{api:"1",travelmode:"driving"}),origin:stops[0].address,destination:stops.at(-1).address};
  if(stops.length>2)params.waypoints=stops.slice(1,-1).map(s=>s.address).join("|");
  const url=query(key?"https://www.google.com/maps/embed/v1/directions":"https://www.google.com/maps/dir/",params);return url.length<=2048?url:"";
 }
 function destination(stop){return stop.address?query("https://www.google.com/maps/dir/",{api:"1",destination:stop.address,travelmode:"driving",dir_action:"navigate"}):"";}
 function mileage(job){for(const key of ["route_miles","distance_miles","estimated_miles","mileage","miles"]){const v=job[key];if(clean(v)&&Number.isFinite(Number(v))&&Number(v)>0)return Number(v).toFixed(1)+" mi";}return "";}
 return {model,directions,destination,mileage};
})();
(function routeUI(core){
 const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text)n.textContent=text;return n;};
 const link=(href,label,cls)=>{const a=el("a",cls,label);a.href=href;a.target="_blank";a.rel="noopener noreferrer";return a;};
 let dialog,content,trigger;
 function ensureDialog(){
  if(dialog)return;
  dialog=el("dialog","mg-job-map-dialog");dialog.setAttribute("aria-labelledby","mg-map-title");
  const header=el("header","mg-job-map-header"),title=el("h2","","Route Preview"),close=el("button","mg-job-map-close","Close");
  title.id="mg-map-title";close.type="button";close.addEventListener("click",()=>dialog.close());header.append(title,close);content=el("div","mg-job-map-content");dialog.append(header,content);document.body.append(dialog);
  dialog.addEventListener("close",()=>{content.replaceChildren();document.body.classList.remove("mg-map-open");if(trigger?.isConnected)trigger.focus();trigger=null;});
  dialog.addEventListener("click",e=>{if(e.target===dialog){const r=dialog.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)dialog.close();}});
 }
 window.mgOpenJobMap=function(id,button){
  const job=activeJobsSorted().find(j=>String(j.id)===String(id));if(!job||isProcessServeJob(job))return;
  ensureDialog();trigger=button;const data=core.model(job,normalizeJobStatus(job)),stops=data.stops;content.replaceChildren();
  content.append(el("p","mg-job-map-sub",String(job.job_number||"Assigned job")+(core.mileage(job)?" · "+core.mileage(job)+" recorded route distance":"")));
  const key=document.querySelector('meta[name="mg-driver-maps-embed-key"]')?.content.trim()||"",fullUrl=!data.partial?core.directions(stops):"",embed=!data.partial&&key?core.directions(stops,key):"";
  if(embed){const frame=el("iframe","mg-job-map-frame");frame.title="Google Maps planned driving route";frame.referrerPolicy="strict-origin-when-cross-origin";frame.allowFullscreen=true;frame.src=embed;content.append(frame);}
  else content.append(el("p","mg-job-map-note",data.partial?"The full stop list is unavailable. Refresh the job before viewing the full route.":key?"A full map is unavailable for this route. Open individual stops below.":"Open Google Maps for the actual driving route. In-app street map not configured."));
  if(data.flexible)content.append(el("p","mg-job-map-note","Dispatch stop order shown for reference. You can still complete stops in your chosen order."));
  const list=el("ol","mg-job-map-stops");
  stops.forEach((stop,i)=>{const item=el("li","mg-job-map-stop"),marker=el("span","mg-map-marker "+(stop.status==="Completed"?"is-done":i===0?"is-pickup":i===stops.length-1?"is-last":""),stop.label),details=el("div","mg-map-stop-details");details.append(el("strong","",stop.type),el("span","mg-map-address",stop.address||"Address not available"),el("small","mg-map-stop-status",stop.status));item.append(marker,details);if(stop.address)item.append(link(core.destination(stop),"Navigate","mg-map-nav"));list.append(item);});
  content.append(list);
  if(fullUrl)content.append(link(fullUrl,"Open route in Google Maps","mg-map-full-link"));else if(!data.partial)content.append(el("p","mg-job-map-note","Full route link unavailable for this stop count or address data. Use Navigate on each stop; no stops are silently omitted."));
  dialog.showModal();document.body.classList.add("mg-map-open");
 };
})(mgJobMapCore);
