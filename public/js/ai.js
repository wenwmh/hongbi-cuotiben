/* AI 调用：流式请求、批改进度面板、图片预处理、思考强度 */
"use strict";
/* ---------------- 流式调用：边生成边看到结果 ---------------- */
function extractArrayObjects(text,key){
  const i=text.indexOf('"'+key+'"');if(i<0)return [];
  const j=text.indexOf("[",i);if(j<0)return [];
  const out=[];let depth=0,start=-1,inStr=false,escp=false;
  for(let k=j+1;k<text.length;k++){
    const c=text[k];
    if(inStr){if(escp)escp=false;else if(c==="\\")escp=true;else if(c==='"')inStr=false;continue}
    if(c==='"'){inStr=true;continue}
    if(c==="{"){if(depth===0)start=k;depth++}
    else if(c==="}"){depth--;if(depth===0&&start>=0){const o=tryJson(fixTexEscapes(text.slice(start,k+1)));if(o!==undefined)out.push(o);start=-1}}
    else if(c==="]"&&depth===0)break;
  }
  return out;
}
/* 所有 AI 调用都走流式：一些模型开着思考时不支持一次性返回 */
function aiJson(prompt,o){return aiStream(prompt,o)}
async function aiStream(prompt,o){
  o=o||{};
  const p=provById(o.provider);
  if(!p)throw {code:"no_provider",message:"还没有可用的 AI 接口。请先到「设置」里添加一个。"};
  const imgs=o.images?[].concat(o.images):[];
  if(imgs.length&&!p.vision)throw {code:"no_vision",message:`「${p.name}」不支持图片。请换一个识图模型，或在设置里勾选“支持图片”。`};
  const images=[];for(const b of imgs)images.push(await blobToDataUrl(b,o.image));
  if(o.signal&&o.signal.aborted)throw {code:"cancelled"};
  const full=prompt+"\n\n（重要：只输出 JSON 本身，不要任何解释，也不要用 Markdown 代码块包起来。）";
  const payload={provider_id:p.id,prompt:full,images,effort:Number.isInteger(o.effort)?o.effort:effortLevel(),max_tokens:o.maxTokens,deadline_ms:o.deadlineMs};
  if(o.transport){
    const text=await o.transport.request(payload,o);
    try{return parseJsonLoose(text)}catch(e){e.raw=text;throw e}
  }
  let r;
  try{
    r=await fetch("/api/ai/stream",{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},
      body:JSON.stringify(payload),signal:o.signal});
  }catch(e){
    if(o.signal&&o.signal.aborted)throw {code:"cancelled"};
    throw {code:"network",message:"连不上服务器，请检查网络。"};
  }
  if(r.status===404)return aiJsonPlain(prompt,o); // 服务器还是旧版本
  if(!r.ok){
    let j=null;try{j=await r.json()}catch(e){}
    if(r.status===401&&me){me=null;showAuth("登录已过期，请重新登录。")}
    throw {code:"http",status:r.status,message:(j&&j.error)||("服务器出错了（"+r.status+"）")};
  }
  const reader=r.body.getReader();const dec=new TextDecoder();
  let buf="",text="",think=0,err=null;
  try{
    for(;;){
      const {done,value}=await reader.read();if(done)break;
      buf+=dec.decode(value,{stream:true});
      let nl;
      while((nl=buf.indexOf("\n"))>=0){
        const line=buf.slice(0,nl).trim();buf=buf.slice(nl+1);if(!line)continue;
        let m;try{m=JSON.parse(line)}catch(e){continue}
        if(m.t==="text"){text+=m.d;o.onText&&o.onText({text,think})}
        else if(m.t==="think"){think=m.n;o.onText&&o.onText({text,think})}
        else if(m.t==="usage"){o.onUsage&&o.onUsage(m.usage)}
        else if(m.t==="error")err={code:"ai",message:m.message,status:m.status};
      }
    }
  }catch(e){
    if(o.signal&&o.signal.aborted)throw {code:"cancelled"};
    throw {code:"network",message:"和服务器的连接断了，请重试。"};
  }
  if(err)throw err;
  try{return parseJsonLoose(text)}catch(e){e.raw=text;throw e}
}

/* 高并发共用一个结果流，短 POST 仅提交任务；断线不重连、不自动重新付费。 */
async function aiOpenChannel({limit,signal,multiProvider=false}){
  const ctl=new AbortController(),pending=new Map();let id="",seq=0,closed=false,reader=null,closeError;
  let readyResolve,readyReject;
  const ready=new Promise((resolve,reject)=>{readyResolve=resolve;readyReject=reject});ready.catch(()=>{});
  const cancelled=()=>({code:"cancelled",message:"已停止。"});
  const network=()=>({code:"network",message:"批改连接已断开，已完成的结果保留，请手动继续未完成题。"});
  const close=(error=cancelled())=>{
    if(closed)return;closed=true;closeError=error;ctl.abort();clearTimeout(startTimer);signal?.removeEventListener("abort",onAbort);
    if(reader)reader.cancel().catch(()=>{});
    readyReject(error);
    for(const job of pending.values()){job.cleanup();job.reject(error)}pending.clear();
    if(id)fetch("/api/ai/channel/"+id,{method:"DELETE",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:"{}",keepalive:true}).catch(()=>{});
  };
  const onAbort=()=>close(cancelled());
  const startTimer=setTimeout(()=>close({code:"network",message:"建立批改连接超时，请检查本地服务后重试。"}),15000);
  async function checked(url,options){
    let r;
    try{r=await fetch(url,{credentials:"same-origin",...options,signal:ctl.signal})}catch(e){throw closed?closeError:network()}
    if(!r.ok){
      let j;try{j=await r.json()}catch(e){}
      if(r.status===401&&me){me=null;showAuth("登录已过期，请重新登录。")}
      throw {code:"http",status:r.status,message:r.status===404?"高并发批改需要新版本地服务，请结束当前批改后重启服务并刷新页面。":j?.error||("服务器出错了（"+r.status+"）")};
    }
    return r;
  }
  const dispatch=m=>{
    if(m.t==="ready"){readyResolve();return}
    if(m.t==="ping")return;
    if(!m.job){if(m.t==="error")close({code:"ai",message:m.message,status:m.status});return}
    const job=pending.get(m.job);if(!job)return;
    if(m.t==="text"){job.text+=m.d;job.options.onText?.({text:job.text,think:job.think})}
    else if(m.t==="think"){job.think=m.n;job.options.onText?.({text:job.text,think:job.think})}
    else if(m.t==="usage")job.options.onUsage?.(m.usage);
    else if(m.t==="error")job.error={code:"ai",message:m.message,status:m.status};
    else if(m.t==="job_end"){
      pending.delete(m.job);job.cleanup();if(job.error)job.reject(job.error);else job.resolve(job.text);
    }
  };
  signal?.addEventListener("abort",onAbort);
  try{
    if(signal?.aborted)throw cancelled();
    const created=await checked("/api/ai/channel",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({limit})});
    const info=await created.json();id=info.id;if(typeof id!=="string"||!/^[\w-]+$/.test(id))throw network();
    if(multiProvider&&info.provider_routing!==true)throw {code:"http",status:409,message:"多接口批改需要新版本地服务，请结束当前批改后重启服务并刷新页面。"};
    if(closed)throw closeError;
    const response=await checked("/api/ai/channel/"+id+"/stream",{});
    reader=response.body.getReader();
    void (async()=>{
      const dec=new TextDecoder();let buf="";
      try{
        while(!closed){
          const {done,value}=await reader.read();if(done)break;
          buf+=dec.decode(value,{stream:true});let nl;
          while((nl=buf.indexOf("\n"))>=0){
            const line=buf.slice(0,nl).trim();buf=buf.slice(nl+1);if(line)dispatch(JSON.parse(line));
          }
        }
        if(!closed)close(network());
      }catch(e){if(!closed)close(network())}
      finally{reader.releaseLock()}
    })();
    await ready;if(closed)throw closeError;clearTimeout(startTimer);
    return {close,get closed(){return closed},request(payload,options={}){
      if(closed||options.signal?.aborted)return Promise.reject(closed?closeError:cancelled());
      const jobId="j"+(++seq);
      return new Promise((resolve,reject)=>{
        const abort=()=>close(cancelled()),jobSignal=options.signal===signal?null:options.signal,cleanup=()=>jobSignal?.removeEventListener("abort",abort);
        pending.set(jobId,{resolve,reject,cleanup,options,text:"",think:0,error:null});
        jobSignal?.addEventListener("abort",abort);
        void checked("/api/ai/channel/"+id+"/jobs",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({...payload,id:jobId})}).then(async r=>{
          let ack;try{ack=await r.json()}catch(e){throw network()}if(ack?.ok!==true)throw network();
        }).catch(e=>{
          if(e.code==="network"){close(e);return}
          const job=pending.get(jobId);if(job){pending.delete(jobId);job.cleanup();job.reject(e)}
        });
      });
    }};
  }catch(e){close(e);throw e}
}

/* ---------------- 批改进度面板 ---------------- */
function liveHtml(L){
  const sec=Math.round((Date.now()-L.t0)/1000);
  const done=L.jobs.filter(j=>j.status==="done").length,failed=L.jobs.filter(j=>j.status==="error").length;
  const qn=L.jobs.reduce((a,j)=>a+j.items.length,0);
  const bad=L.jobs.reduce((a,j)=>a+j.items.filter(isGradedWrong).length,0);
  const pct=L.jobs.length?Math.round(L.jobs.reduce((a,j)=>a+(j.status==="done"||j.status==="error"?1:j.status==="writing"?0.5+Math.min(0.45,j.items.length*0.06):j.status==="thinking"||j.status==="sending"?0.15:0),0)/L.jobs.length*100):0;
  const stTxt=j=>({queued:"排队中",sending:"正在上传图片…",thinking:j.think?`AI 正在看题、思考…（${j.think>999?(j.think/1000).toFixed(1)+"k":j.think} 字）`:"AI 正在看题…",writing:`正在写批改结果 · 已批 ${j.items.length} 题`,done:`完成 · ${j.items.length} 题，错 ${j.items.filter(isGradedWrong).length} 题${j.items.some(needsGradingReview)?`，${j.items.filter(needsGradingReview).length} 待核对`:""}`,error:"没批成："+(j.err||"")})[j.status]||"";
  return `<div class="panel live">
    <div class="live-head"><div class="pen-anim" aria-hidden="true">红笔</div>
      <div style="min-width:0;flex:1"><h2>正在批改…</h2>
        <p class="hint">${L.jobs.length>1?`共 ${L.jobs.length} 页，同时批 ${L.conc} 页 · 已完成 ${done}${failed?`，失败 ${failed}`:""} 页 · `:""}已批 ${qn} 题${qn?`，错 ${bad} 题`:""} · 用时 ${sec} 秒</p></div></div>
    <div class="live-bar" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><i style="width:${pct}%"></i></div>
    <ul class="live-jobs">${L.jobs.map(j=>`<li class="lj ${j.status}">
      ${j.preview?`<img src="${j.preview}" alt="">`:`<span class="lj-doc">文字</span>`}
      <div style="min-width:0;flex:1"><div class="lj-t">${j.label}<span class="lj-s">${esc(stTxt(j))}</span></div>
        ${j.items.length?`<div class="lj-qs">${j.items.map(q=>{const v=vinfo(q.verdict);return `<span class="lq ${v.cls}" title="${esc(String(q.question||"").slice(0,60))}">${esc(q.no||"?")} ${v.mark}</span>`}).join("")}</div>`:""}
      </div></li>`).join("")}</ul>
  </div>`;
}
let liveTimer=null,liveDirty=false;
function paintLive(L,force){
  if(!force){liveDirty=true;return}
  const box=$("#results");if(!box||!state.grading)return;
  liveDirty=false;
  const tmp=document.createElement("div");tmp.innerHTML=liveHtml(L);
  const cur=box.querySelector(".live");
  const fresh=tmp.firstElementChild;
  if(!cur||cur.querySelectorAll(".lj").length!==fresh.querySelectorAll(".lj").length){box.replaceChildren(fresh);return}
  /* 只更新变化的部分，已出现的题目标签不重画，动画也不会重播 */
  cur.querySelector(".live-head .hint").textContent=fresh.querySelector(".live-head .hint").textContent;
  const bar=cur.querySelector(".live-bar"),nb=fresh.querySelector(".live-bar");
  bar.setAttribute("aria-valuenow",nb.getAttribute("aria-valuenow"));bar.firstElementChild.style.width=nb.firstElementChild.style.width;
  const olds=cur.querySelectorAll(".lj"),news=fresh.querySelectorAll(".lj");
  olds.forEach((li,i)=>{
    const n=news[i];
    if(li.className!==n.className)li.className=n.className;
    const ot=li.querySelector(".lj-t").firstChild,nt=n.querySelector(".lj-t").firstChild; // 页名会变（接着批时加上“接着批第 N 次”）
    if(ot&&nt&&ot.nodeType===3&&nt.nodeType===3&&ot.textContent!==nt.textContent)ot.textContent=nt.textContent;
    const os=li.querySelector(".lj-s"),ns=n.querySelector(".lj-s");if(os.textContent!==ns.textContent)os.textContent=ns.textContent;
    const oq=li.querySelector(".lj-qs"),nq=n.querySelector(".lj-qs");
    if(nq&&!oq){li.querySelector(".lj-t").after(nq)}
    else if(nq&&oq){
      const oc=oq.children,nc=nq.children;
      for(let k=0;k<nc.length;k++){
        if(k<oc.length){if(oc[k].outerHTML!==nc[k].outerHTML)oc[k].replaceWith(nc[k].cloneNode(true))}
        else oq.appendChild(nc[k].cloneNode(true));
      }
      while(oc.length>nc.length)oq.lastElementChild.remove();
    }else if(!nq&&oq)oq.remove();
  });
}
function startLive(L){
  clearInterval(liveTimer);paintLive(L,true);
  liveTimer=setInterval(()=>{if(!state.grading){clearInterval(liveTimer);return}paintLive(L,true)},500);
}

/* ---------------- AI 调用 ---------------- */
const dataUrlCache=new WeakMap();
/* 送给 AI 的图片：统一缩放，并记下尺寸，用来换算 AI 给出的坐标 */
async function prepImage(blob,options={}){
  options=options||{};
  const maxDim=Number.isInteger(options.maxDim)&&options.maxDim>=800&&options.maxDim<=4000?options.maxDim:2600;
  const quality=typeof options.quality==='number'&&options.quality>=.5&&options.quality<=1?options.quality:.92;
  const key=maxDim+":"+quality;
  let cache=dataUrlCache.get(blob);if(cache&&cache.has(key))return cache.get(key);
  if(!cache){cache=new Map();dataUrlCache.set(blob,cache)}
  // 缓存按用途尺寸隔离；只生成发送副本，不替换原卷 Blob。
  const pending=(async()=>{
    let src;try{src=await decodeImage(blob)}catch(e){throw {code:"image",message:"有图片读不出来，请换成 JPG 或 PNG 再试。"}}
    try{const c=drawScaled(src,maxDim);return {url:c.toDataURL("image/jpeg",quality),w:c.width,h:c.height}}
    finally{if(typeof src.close==='function')src.close()}
  })();
  cache.set(key,pending);
  try{return await pending}catch(e){cache.delete(key);throw e}
}
async function blobToDataUrl(blob,options){return (await prepImage(blob,options)).url}
/* 把 AI 给的框换算成 0–1 的比例；支持像素坐标、0–1000 归一化坐标和 0–1 比例 */
function normBox(b,w,h){
  if(!Array.isArray(b)||b.length<4)return null;
  let [x0,y0,x1,y1]=b.slice(0,4).map(Number);
  if(![x0,y0,x1,y1].every(Number.isFinite))return null;
  const mx=Math.max(x0,y0,x1,y1);
  if(mx<=1.001){/* 已是比例 */}
  else if(w&&h&&(x0<=w*1.02&&x1<=w*1.02&&y0<=h*1.02&&y1<=h*1.02)){x0/=w;x1/=w;y0/=h;y1/=h}
  else if(mx<=1000){x0/=1000;x1/=1000;y0/=1000;y1/=1000}
  else return null;
  if(x1<x0)[x0,x1]=[x1,x0];if(y1<y0)[y0,y1]=[y1,y0];
  const cl=v=>Math.min(1,Math.max(0,v));
  x0=cl(x0);y0=cl(y0);x1=cl(x1);y1=cl(y1);
  if(x1-x0<0.005||y1-y0<0.003)return null;
  return [x0,y0,x1,y1].map(v=>Math.round(v*10000)/10000);
}
const BOX_RULES=`坐标规则：box 是这道题（题目和作答）在图片上的区域，error_box 是学生写错的那一处（错误的答案或出错的那一步），都写成 [左, 上, 右, 下] 的像素坐标，以这张图片的左上角为原点。答对的题 error_box 填 null；看不准位置时宁可框大一点，也不要漏框。纯文字题两个都填 null。`;
/* AI 在 JSON 里写 LaTeX 时常只写一个反斜杠：\{ \% \, 这类会让 JSON 解析失败。解析不了时，把不合法的反斜杠补成两个再试 */
const fixBadEscapes=s=>s.replace(/\\(u[0-9a-fA-F]{4}|["\\/bfnrt])|\\/g,(m,ok)=>ok?m:"\\\\"); // 合法的转义原样保留（成对扫描），其余单个反斜杠补成两个
// 仅修复不改变值的排版错误，不补引号、括号、答案或不完整对象。
function fixJsonLayout(s){
 let out='',quoted=false,escaped=false;
 for(let i=0;i<s.length;i++){
  const c=s[i];
  if(quoted){
   if(escaped){out+=c;escaped=false;continue}
   if(c==='\\'){out+=c;escaped=true;continue}
   if(c==='"')quoted=false;
   out+=c.charCodeAt(0)<32?JSON.stringify(c).slice(1,-1):c;
  }else{
   if(c==='"')quoted=true;
   if(c===','){let j=i+1;while(/\s/.test(s[j]||'')&&j<s.length)j++;if(s[j]==='}'||s[j]===']')continue}
   out+=c;
  }
 }
 return out;
}
function tryJson(s){try{return JSON.parse(s)}catch(e){}const escaped=fixBadEscapes(s);try{return JSON.parse(escaped)}catch(e){}try{return JSON.parse(fixJsonLayout(escaped))}catch(e){}return undefined}
function parseJsonLoose(text){
  const t=fixTexEscapes(String(text||"").trim());
  let r=tryJson(t);if(r!==undefined)return r;
  const f=/```(?:json)?\s*([\s\S]*?)```/i.exec(t);
  if(f){r=tryJson(f[1]);if(r!==undefined)return r}
  const a=t.search(/[\[{]/),b=Math.max(t.lastIndexOf("}"),t.lastIndexOf("]"));
  if(a>=0&&b>a){r=tryJson(t.slice(a,b+1));if(r!==undefined)return r}
  throw {code:"invalid_json",message:"AI 已返回内容，但格式无法解析，本次未采用结果；请仅重试失败题。",detail:`共 ${t.length} 字。开头：${t.slice(0,300)}\n……\n结尾：${t.slice(-900)}`};
}
async function aiJsonPlain(prompt,o){
  o=o||{};
  const p=provById(o.provider);
  if(!p)throw {code:"no_provider",message:"还没有可用的 AI 接口。请先到「设置」里添加一个。"};
  const imgs=o.images?[].concat(o.images):[];
  if(imgs.length&&!p.vision)throw {code:"no_vision",message:`「${p.name}」不支持图片。请换一个识图模型，或在设置里勾选“支持图片”。`};
  const images=[];for(const b of imgs)images.push(await blobToDataUrl(b,o.image));
  if(o.signal&&o.signal.aborted)throw {code:"cancelled"};
  const full=prompt+"\n\n（重要：只输出 JSON 本身，不要任何解释，也不要用 Markdown 代码块包起来。）";
  let r;
  try{
    r=await fetch("/api/ai/chat",{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({provider_id:p.id,prompt:full,images,effort:Number.isInteger(o.effort)?o.effort:effortLevel(),max_tokens:o.maxTokens}),signal:o.signal});
  }catch(e){
    if(o.signal&&o.signal.aborted)throw {code:"cancelled"};
    throw {code:"network",message:"连不上服务器，请检查网络。"};
  }
  let j=null;try{j=await r.json()}catch(e){}
  if(!r.ok){
    if(r.status===401&&me){me=null;showAuth("登录已过期，请重新登录。")}
    throw {code:"http",status:r.status,message:(j&&j.error)||("服务器出错了（"+r.status+"）")};
  }
  if(j&&j.usage&&o.onUsage)o.onUsage(j.usage);
  return parseJsonLoose(j&&j.text);
}
function hasAI(){return providers.length>0}
/* ---------------- 思考强度 ---------------- */
const EF_NAMES=["关闭","低","中","高","极高"];
const EF_HINTS=["不深度思考，最快，适合日常作业","稍作思考，速度和准确兼顾","认真想一想，难题更稳","想得更久，更准，明显变慢","想到最透彻，最准也最慢，适合压轴题"];
const EF_RECOMMENDED=1;
function effortLevel(){
  const pr=me&&me.prefs||{};
  if(Number.isInteger(pr.effort))return pr.effort;
  return pr.fastMode===false?2:0;
}
let efSaveT=null;
function setEffort(n){
  n=Math.max(0,Math.min(4,Math.round(n)));
  if(!me.prefs)me.prefs={};
  if(me.prefs.effort===n){syncEffort();return}
  me.prefs.effort=n;syncEffort();
  clearTimeout(efSaveT);efSaveT=setTimeout(()=>api("PUT","/api/prefs",{effort:n}).then(j=>{me.prefs=j.prefs;syncEffort()}).catch(e=>toast(e.message)),400);
}
function syncEffort(){
  const lv=effortLevel();
  $$("[data-effort]").forEach(card=>{
    const sel=card.querySelector(".prov-select");const p=sel&&provById(sel.value);
    const kind=p?p.think_kind:"none";
    card.querySelector(".ef-model-t").textContent=p?`${p.name} · ${p.model}`:"先在「设置」里添加 AI";
    const range=card.querySelector("[data-ef-range]");
    const off=!p||!kind||kind==="none";
    card.classList.toggle("off",off);
    range.disabled=off;card.querySelectorAll(".ef-ic").forEach(b=>b.disabled=off);
    const shown=off?0:lv;
    range.value=String(shown);
    card.style.setProperty("--p",String(shown/4));
    range.setAttribute("aria-valuetext",off?"不可调":EF_NAMES[shown]);
    card.querySelector(".ef-level").textContent=off?"不可调":EF_NAMES[shown];
    card.querySelectorAll(".ef-dots i").forEach((d,i)=>d.classList.toggle("on",!off&&i<=shown));
    let hint=off?(p?`「${p.name}」不支持调整思考强度`:""):EF_HINTS[shown];
    if(!off&&kind==="toggle"&&shown>0)hint+="（这个模型只分开、关两档，低到极高效果相同）";
    if(!off&&kind==="deepseek"&&(shown===2||shown===3))hint+="（DeepSeek 只分低、高、极高三档，中和高效果相同）";
    if(!off&&kind==="effort")hint+="（只对 o 系列、GPT-5 这类推理模型有效）";
    card.querySelector(".ef-hint").textContent=hint;
  });
}
document.addEventListener("input",ev=>{if(ev.target.matches("[data-ef-range]"))setEffort(Number(ev.target.value))});
document.addEventListener("click",ev=>{
  const b=ev.target.closest(".ef-ic");if(!b||b.disabled)return;
  setEffort(b.dataset.ef==="reset"?EF_RECOMMENDED:0);
});
document.addEventListener("change",ev=>{if(ev.target.matches(".prov-select"))setTimeout(syncEffort,0)});
function provById(id){return providers.find(p=>p.id===id)}
function provFor(role){
  const pref=me&&me.prefs&&me.prefs[role+"Provider"];
  if(pref&&provById(pref))return pref;
  if(role!=="gen"){const v=providers.find(p=>p.vision);if(v)return v.id}
  return providers[0]?providers[0].id:"";
}
function errText(e,kind){
  const what=kind==="gen"?"生成类题":kind==="key"?"生成标准答案":"批改";
  if(!e)return what+"中断了，请重试。";
  if(e.code==="cancelled"||(e.name==="AbortError"))return"已停止。";
  const msg=e.message||what+"中断了，请重试。";
  reportError(kind,msg,e);
  return msg;
}
/* 出过的错顺手存到服务器的 data/errors.log；连不上服务器的错存不了，就不发了 */
function reportError(kind,msg,e){
  if(e&&e.code==="network")return;
  try{fetch("/api/log",{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({view:state.view,kind:kind||"",code:String(e&&(e.code||e.status)||""),message:msg,detail:e&&e.detail||(e&&e.stack)||""})}).catch(()=>{})}catch(_){}
}
