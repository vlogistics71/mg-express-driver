(() => {
"use strict";
const endpoint="https://portal.migenteexpress.com/.netlify/functions/airport-documents";
const labels={awb:"Air waybill / shipping document",release:"Cargo release / pickup authorization",customs:"Customs clearance confirmation",other:"Additional pickup document"};
const el=(tag,text)=>{const n=document.createElement(tag);if(text)n.textContent=text;return n;};
function attach(host,job,getToken){
 if(!host||!job?.id)return;
 const button=el("button","View approved airport documents");button.type="button";button.className="action directions";button.style.cssText="width:100%;margin-top:8px";
 const status=el("p");status.setAttribute("role","status");const list=el("div");
 host.append(button,status,list);
 async function request(action,extra={},download=false){
  const token=await getToken();if(!token)throw Error("Sign in again to view documents.");
  const r=await fetch(endpoint,{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},body:JSON.stringify({action,quote_id:job.id,...extra}),cache:"no-store",credentials:"omit"});
  if(download&&r.ok)return r.blob();
  const data=await r.json();if(!r.ok||!data.ok)throw Error(data.error||"Airport documents unavailable.");return data;
 }
 button.onclick=async()=>{
  button.disabled=true;list.replaceChildren();status.textContent="Checking shared documents…";
  try{
   const data=await request("driver_status");if(!host.isConnected)return;
   status.textContent=data.documents.length?"Only dispatch-approved pickup documents are shown.":"No pickup documents have been shared. Contact dispatch if paperwork is needed.";
   for(const doc of data.documents){
    if(!labels[doc.kind])continue;
    const file=el("button","Download "+labels[doc.kind]);file.type="button";file.className="action directions";file.style.cssText="width:100%;margin:5px 0";
    file.onclick=async()=>{file.disabled=true;try{
     const blob=await request("driver_download",{document_id:doc.id},true);
     if(!host.isConnected)return;const url=URL.createObjectURL(blob);const a=el("a");a.href=url;a.download="MG-Express-"+doc.kind+({"application/pdf":".pdf","image/jpeg":".jpg","image/png":".png"}[doc.mime]||"");a.click();setTimeout(()=>URL.revokeObjectURL(url),10000);
    }catch(e){status.textContent=e.message;}finally{file.disabled=false;}};
    list.append(file);
   }
  }catch(e){status.textContent=e.message;}finally{button.disabled=false;}
 };
}
window.MGAirportDriverDocuments={attach};
})();