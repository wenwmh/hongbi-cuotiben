/* 上传文件：图片 / PDF / Word / HEIC 解析 */
"use strict";
/* ---------------- files ---------------- */
function loadScript(src){return new Promise((res,rej)=>{
  const s=document.createElement("script"),label=src.includes('/pdfjs/')?'PDF 读取':src.includes('/mammoth/')?'Word 读取':src.includes('/heic2any/')?'HEIC 图片读取':src.includes('/pdf-lib/')?'PDF 导出':'文件处理';
  const fail=timeout=>{clearTimeout(timer);s.onload=s.onerror=null;s.remove?.();rej(Object.assign(new Error(label+(timeout?'组件加载超时，请稍后重新选择文件或重试操作。':'组件未加载成功，请检查网络后重新选择文件或重试操作。')),{code:'component_load'}))};
  const timer=setTimeout(()=>fail(true),30000);
  s.src=src;s.onload=()=>{clearTimeout(timer);s.onload=s.onerror=null;res()};s.onerror=()=>fail(false);document.head.appendChild(s);
})}
let pdfReady=null,mammothReady=null;
function ensurePdf(){if(!pdfReady)pdfReady=(async()=>{
  await loadScript("/vendor/pdfjs/build/pdf.min.js");
  window.pdfjsLib.GlobalWorkerOptions.workerSrc="/vendor/pdfjs/build/pdf.worker.min.js";
})().catch(e=>{pdfReady=null;throw e});return pdfReady}
let heicReady=null;
function ensureHeic(){if(!heicReady)heicReady=loadScript("/vendor/heic2any/dist/heic2any.min.js").catch(e=>{heicReady=null;throw e});return heicReady}
const isHeic=f=>/^image\/hei[cf]/i.test(f.type||"")||/\.(heic|heif)$/i.test(f.name||"");
async function heicToJpeg(f){
  try{const bmp=await decodeImage(f);return await toBlob(drawScaled(bmp,2600),"image/jpeg",.9)}catch(e){}
  await ensureHeic();
  let out=await window.heic2any({blob:f,toType:"image/jpeg",quality:.9});
  if(Array.isArray(out))out=out[0];
  if(!out)throw new Error("decode");
  return out;
}
function ensureMammoth(){if(!mammothReady)mammothReady=loadScript("/vendor/mammoth/mammoth.browser.min.js").catch(e=>{mammothReady=null;throw e});return mammothReady}

async function decodeImage(file){
  if(window.createImageBitmap){try{return await createImageBitmap(file,{imageOrientation:"from-image"})}catch(e){}}
  return await new Promise((res,rej)=>{const u=URL.createObjectURL(file);const im=new Image();im.onload=()=>{res(im)};im.onerror=()=>{URL.revokeObjectURL(u);rej(new Error("decode"))};im.src=u});
}
function drawScaled(src,maxDim){
  const w=src.width||src.naturalWidth,h=src.height||src.naturalHeight;const s=Math.min(1,maxDim/Math.max(w,h));
  const c=document.createElement("canvas");c.width=Math.max(1,Math.round(w*s));c.height=Math.max(1,Math.round(h*s));
  const x=c.getContext("2d");x.fillStyle="#fff";x.fillRect(0,0,c.width,c.height);x.drawImage(src,0,0,c.width,c.height);return c;
}
function compressToDataUrl(src,limit=230000){
  let dim=1500,q=.78,url="";
  for(let i=0;i<10;i++){url=drawScaled(src,dim).toDataURL("image/jpeg",q);if(url.length<=limit)return url;if(q>.5)q-=.1;else dim=Math.round(dim*.8)}
  return url.length<=limit?url:null;
}
const toBlob=(c,t="image/jpeg",q=.86)=>new Promise(r=>c.toBlob(r,t,q));

const ACCEPT="image/*,.heic,.heif,image/heic,image/heif,.pdf,application/pdf,.docx,.txt,.md,text/plain";
function fileErr(e,f){return e&&e.message&&!/^load|^decode/.test(e.message)?e.message:"有文件读不出来："+(f.name||"")+"。图片请用 JPG/PNG。"}
async function addFiles(list){
  const files=[...list];if(!files.length)return;
  for(const f of files){
    const entry={id:newId("f"),name:f.name||"粘贴的图片",kind:"",pages:[],text:"",busy:true};
    state.files.push(entry);renderThumbs();
    try{await readInto(f,entry,renderThumbs);entry.busy=false}
    catch(e){state.files=state.files.filter(x=>x!==entry);setStatus(fileErr(e,f),true)}
    renderThumbs();
  }
}
async function readInto(f,entry,onPage){
      const name=(f.name||"").toLowerCase();
      if(isHeic(f)){
        entry.kind="image";
        let jpg;try{jpg=await heicToJpeg(f)}catch(e){throw new Error((f.name||"HEIF 图片")+" 转换失败，请在手机相册里导出为 JPG 再上传")}
        const bmp=await decodeImage(jpg);
        entry.pages.push({blob:jpg,preview:compressToDataUrl(bmp)});
      }else if(f.type.startsWith("image/")){
        entry.kind="image";
        const bmp=await decodeImage(f);
        const okTypes=["image/jpeg","image/png","image/webp","image/gif"];
        const maxB=20e6;
        const blob=(okTypes.includes(f.type)&&f.size<=maxB)?f:await toBlob(drawScaled(bmp,2200));
        entry.pages.push({blob,preview:compressToDataUrl(bmp)});
      }else if(name.endsWith(".pdf")||f.type==="application/pdf"){
        entry.kind="pdf";
        await ensurePdf();
        const pdf=await window.pdfjsLib.getDocument({data:await f.arrayBuffer(),cMapUrl:"/vendor/pdfjs/cmaps/",cMapPacked:true,standardFontDataUrl:"/vendor/pdfjs/standard_fonts/"}).promise;
        const n=Math.min(pdf.numPages,12);if(pdf.numPages>12)toast("PDF 超过 12 页，只批改前 12 页");
        for(let i=1;i<=n;i++){
          const page=await pdf.getPage(i);const v1=page.getViewport({scale:1});
          const vp=page.getViewport({scale:Math.min(3,2200/v1.width)});
          const c=document.createElement("canvas");c.width=Math.round(vp.width);c.height=Math.round(vp.height);
          const x=c.getContext("2d");x.fillStyle="#fff";x.fillRect(0,0,c.width,c.height);
          await page.render({canvasContext:x,viewport:vp}).promise;
          entry.pages.push({blob:await toBlob(c),preview:compressToDataUrl(c)});
          onPage&&onPage();
        }
      }else if(name.endsWith(".docx")){
        entry.kind="text";await ensureMammoth();
        const r=await window.mammoth.extractRawText({arrayBuffer:await f.arrayBuffer()});entry.text=(r.value||"").trim();
      }else if(name.endsWith(".txt")||name.endsWith(".md")||f.type.startsWith("text/")){
        entry.kind="text";entry.text=(await f.text()).trim();
      }else if(name.endsWith(".doc")){
        throw new Error("旧版 .doc 格式无法读取，请另存为 .docx 或 PDF");
      }else throw new Error("不支持这种文件："+(f.name||""));
      if(entry.kind==="text"&&!entry.text)throw new Error((f.name||"文件")+" 里没有读到文字");
}
function thumbsHtml(files,attr){
  return files.map(f=>{
    if(f.kind==="text")return `<div class="thumb"><div class="doc"><b>文字</b>${esc(f.name)}<br>${f.text.length} 字</div><button class="x" data-${attr}="${f.id}" aria-label="移除 ${esc(f.name)}">×</button></div>`;
    if(!f.pages.length)return `<div class="thumb busy"><div class="doc">${esc(f.name)}</div></div>`;
    return f.pages.map((p,i)=>`<div class="thumb${f.busy?" busy":""}">${p.preview?`<img src="${p.preview}" alt="">`:`<div class="doc">${esc(f.name)}</div>`}${f.pages.length>1?`<span class="pg">P${i+1}</span>`:""}${i===0?`<button class="x" data-${attr}="${f.id}" aria-label="移除 ${esc(f.name)}">×</button>`:""}</div>`).join("");
  }).join("");
}
function renderThumbs(){
  const box=$("#thumbs");box.hidden=!state.files.length;
  box.innerHTML=thumbsHtml(state.files,"rm");
  /* 多页默认连读，避免整卷里跨页的题被当成未作答；仍尊重用户手动取消的选择。 */
  const n=state.files.reduce((a,f)=>a+(f.kind==="text"?0:f.pages.length),0);
  if(!n)state.mergeTouched=false;
  $("#mergeRow").hidden=n<2;
  if(!state.mergeTouched)$("#mergePages").checked=n>=2;
}
document.addEventListener("change",ev=>{if(ev.target.id==="mergePages")state.mergeTouched=true});
function setStatus(t,err){const s=$("#gradeStatus");s.textContent=t||"";s.classList.toggle("err",!!err)}
