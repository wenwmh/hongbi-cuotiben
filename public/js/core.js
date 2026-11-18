/* 工具函数、全局状态、提示条、服务器接口、错题存储、公式排版 */
"use strict";
const $=(s,r=document)=>r.querySelector(s);
const $$=(s,r=document)=>[...r.querySelectorAll(s)];
const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const newId=p=>p+Date.now().toString(36)+Math.random().toString(36).slice(2,8);
const fmtDate=t=>{try{return new Date(t).toLocaleDateString("zh-CN",{month:"numeric",day:"numeric"})}catch(e){return""}};
const VERDICT={correct:{mark:"✓",label:"正确",cls:"ok"},partial:{mark:"半",label:"部分正确",cls:"part"},wrong:{mark:"✗",label:"错误",cls:"bad"},blank:{mark:"✗",label:"未作答",cls:"bad"},review:{mark:"?",label:"待核对",cls:"part"}};
const vinfo=v=>VERDICT[v]||VERDICT.wrong;
const strArr=a=>Array.isArray(a)?a.map(x=>String(x||"").trim()).filter(Boolean).slice(0,6):(a?[String(a)]:[]);

const MAX_IMAGES=6;
let me=null, providers=[], authInfo={};
const state={view:"grade",files:[],result:null,gradeCtl:null,grading:false,selected:new Set(),
  filters:{q:"",subject:"",status:"active",kp:"",student:""},genBusy:new Set(),genCtl:null};

/* ---------------- toast ---------------- */
let toastTimer;
function toast(msg,actLabel,act){
  $("#toastMsg").textContent=msg;const b=$("#toastAct");
  if(actLabel){b.hidden=false;b.textContent=actLabel;b.onclick=()=>{$("#toast").hidden=true;act()}}else b.hidden=true;
  $("#toast").hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>{$("#toast").hidden=true},actLabel?6000:3500);
}

/* ---------------- 服务器接口 ---------------- */
async function api(method,url,body){
  const opt={method,headers:{},credentials:"same-origin"};
  if(body===undefined&&method!=="GET")body={};
  if(body!==undefined){opt.headers["Content-Type"]="application/json";opt.body=JSON.stringify(body)}
  let r;
  try{r=await fetch(url,opt)}catch(e){throw {code:"network",message:"连不上服务器，请检查网络，或确认服务器还在运行。"}}
  let j=null;try{j=await r.json()}catch(e){}
  if(r.status===401&&me&&!/\/api\/(login|password)/.test(url)){me=null;showAuth("登录已过期，请重新登录。")}
  if(!r.ok)throw {code:"http",status:r.status,message:(j&&j.error)||("服务器出错了（"+r.status+"）")};
  return j||{};
}
function downloadFile(name,data){
  const type=name.endsWith(".html")?"text/html;charset=utf-8":name.endsWith(".csv")?"text/csv;charset=utf-8":"text/markdown;charset=utf-8";
  const blob=data instanceof Blob?data:new Blob([data],{type});
  const a=document.createElement("a");a.href=URL.createObjectURL(blob);a.download=name;
  document.body.appendChild(a);a.click();
  setTimeout(()=>{URL.revokeObjectURL(a.href);a.remove()},3000);
  toast("已导出 "+name);
}

/* ---------------- 错题存储（服务器） ---------------- */
const Store={
  mistakes:[],collections:[],collectionsError:"",loaded:false,error:null,revision:0,
  async init(){
    const owner=me?.id;
    const [mistakes,collections]=await Promise.allSettled([api("GET","/api/mistakes"),api("GET","/api/book/collections")]);
    if(me?.id!==owner)return;
    if(collections.status==="fulfilled"){this.collections=collections.value.collections||[];this.collectionsError=""}else{this.collections=[];this.collectionsError="专题暂时未加载，请刷新重试。"}
    try{if(mistakes.status==="rejected")throw mistakes.reason;const j=mistakes.value;this.mistakes=j.mistakes||[];this.error=null}
    catch(e){this.error=e.message}
    this.loaded=true;this.revision++;render();
  },
  async add(m){
    const j=await api("POST","/api/mistakes",m);const x=j.items[0];m.id=x.id;
    this.mistakes.unshift(x);this.revision++;render();return x;
  },
  async update(id,patch){
    await api("PATCH","/api/mistakes/"+encodeURIComponent(id),patch);
    const m=this.mistakes.find(x=>x.id===id);if(m)Object.assign(m,patch);this.revision++;render();
  },
  async remove(id){
    await api("DELETE","/api/mistakes/"+encodeURIComponent(id));
    this.mistakes=this.mistakes.filter(x=>x.id!==id);this.revision++;render();
  },
  async createCollection(name){const owner=me?.id,r=await api("POST","/api/book/collections",{name});if(me?.id!==owner)throw Error("账号已切换，请在当前账号重新操作");this.collections.push(r.collection);render();return r.collection},
  async renameCollection(id,name){const owner=me?.id,r=await api("PATCH","/api/book/collections/"+encodeURIComponent(id),{name});if(me?.id!==owner)throw Error("账号已切换，请重新操作");const c=this.collections.find(c=>c.id===id);if(c)Object.assign(c,r.collection);render()},
  async removeCollection(id){const owner=me?.id;await api("DELETE","/api/book/collections/"+encodeURIComponent(id));if(me?.id!==owner)throw Error("账号已切换，请重新操作");this.collections=this.collections.filter(c=>c.id!==id);for(const m of this.mistakes)if(m.book_collection_ids)m.book_collection_ids=m.book_collection_ids.filter(x=>x!==id);this.revision++;render()},
  async organize(ids,patch){const owner=me?.id,r=await api("PATCH","/api/book/organize",{ids,...patch});if(me?.id!==owner)throw Error("账号已切换，请重新操作");const byId=new Map(this.mistakes.map(m=>[m.id,m]));for(const x of r.items){const m=byId.get(x.id);if(m)Object.assign(m,x)}this.revision++;render()},
  async saveImage(dataUrl){try{return (await api("POST","/api/images",{data:dataUrl})).id}catch(e){return null}},
  imageUrl(id){return "/api/images/"+encodeURIComponent(id)},
  async getImage(id){
    try{
      const r=await fetch(this.imageUrl(id),{credentials:"same-origin"});if(!r.ok)return null;
      const b=await r.blob();
      return await new Promise(res=>{const fr=new FileReader();fr.onload=()=>res(fr.result);fr.onerror=()=>res(null);fr.readAsDataURL(b)});
    }catch(e){return null}
  },
  async saveBatch(b){await api("PUT","/api/batches/"+encodeURIComponent(b.id),b)},
  async loadBatch(){try{return (await api("GET","/api/batches/latest")).batch}catch(e){return null}}
};

/* ---------------- 数学公式排版 ----------------
   AI 把公式写成 $...$ 里的 LaTeX，这里用 KaTeX 排成课本上的样子（上标、分数线、根号）。
   旧数据里的 5^(2p)、x^2、a_1 这类写法也会转成上标、下标。 */
const MATH_RULE=`数学式子写成 LaTeX 并放在 $ 符号之间，例如 $25^{p}=5^{2p}=9$、$\\frac{1}{2}(x^2+y^2)$、$\\sqrt{3}$、$\\angle ABC=90^\\circ$、$\\triangle ABC\\cong\\triangle DEF$；每一个式子都必须完整放在 $ 里，\\frac、\\cdot、\\sqrt 这类带反斜杠的写法绝不能出现在 $ 外面；度数写成 $60^\\circ$；中文和普通文字不要放进 $ 里。JSON 字符串里每个反斜杠都要写成两个，例如 "$\\\\frac{1}{2}$"。`;
/* 解题只用学生这个年级学过的方法：初中题用余弦定理之类的高中知识，答案虽对，学生看不懂也没法照着订正 */
const LEVEL_RULE=g=>`${g?`学生是${g}学生`:"先根据题目内容判断学生在哪个年级（如初二、高一）"}：正确答案、解析和提示只用这个年级已经学过的知识和方法，写成学生能看懂、能照着订正的样子；不要用超纲的定理和工具（例如初中题不要用余弦定理、正弦定理、建坐标系、向量、导数）。几何题如果题干没有建立平面直角坐标系（没有给出坐标系，也没有给出点的坐标），正确答案、解析和提示一律不能自己建系、设坐标来求解，要用几何方法（全等、相似、勾股定理、三角形和四边形的性质、面积法等）；只有题干本身给了平面直角坐标系，才可以用坐标。`;
const TEX_CMDS="frac|dfrac|tfrac|sqrt|times|cdot|cdots|ldots|div|pm|mp|leq|le|geq|ge|neq|ne|approx|equiv|cong|sim|angle|triangle|perp|parallel|pi|alpha|beta|gamma|theta|varphi|phi|omega|lambda|mu|sigma|Delta|circ|degree|left|right|text|mathrm|overline|overrightarrow|vec|because|therefore|infty|sum|log|ln|lg|sin|cos|tan|in|notin|cup|cap|subset|Rightarrow|rightarrow|Leftrightarrow|quad|qquad|prime|lt|gt|binom|odot|bot|square|boxed|underline|hat|bar|dot|ddot|exists|forall|emptyset|mathbb|operatorname|begin|end|cases|displaystyle|to|mid|vert|lvert|rvert|lbrace|rbrace|mathbf|iff|implies|neg|bigl|bigr|Big|big";
const TEX_FIX=new RegExp("(?<!\\\\)\\\\(?=(?:"+TEX_CMDS+")(?![a-zA-Z]))","g");
/* AI 常把 LaTeX 的反斜杠只写一个，JSON 会把 \f \t \b 当成转义字符吃掉；解析前补成两个 */
function fixTexEscapes(t){return String(t||"").replace(TEX_FIX,"\\\\")}
/* 普通文字里的 ^、_ 写法：5^(m+n) → 5<sup>m+n</sup> */
function plainMath(h){
  return h
    .replace(/\\([{}%#&])/g,"$1").replace(/\\[,;:!](?![A-Za-z])/g," ") // 公式外面的 \{ \% \, 这类转义，去掉反斜杠
    .replace(/\^\(([^()]{1,30})\)/g,"<sup>$1</sup>")
    .replace(/\^\{([^{}]{1,30})\}/g,"<sup>$1</sup>")
    .replace(/\^(-?[0-9A-Za-z]{1,4})/g,"<sup>$1</sup>")
    .replace(/(?<=[A-Za-z])_\{([^{}]{1,12})\}/g,"<sub>$1</sub>")
    .replace(/(?<=[A-Za-z])_([0-9A-Za-z]{1,3})/g,"<sub>$1</sub>")
    .replace(/sqrt\(([^()]{1,30})\)/g,'√<span class="ovl">$1</span>');
}
function texPlain(tex){
  return `<span class="tex-fallback">${plainMath(esc(tex.replace(/\\(?:left|right)/g,"").replace(/\\frac\{([^{}]*)\}\{([^{}]*)\}/g,"($1)/($2)").replace(/\\(?:times)/g,"×").replace(/\\cdot/g,"·").replace(/\\div/g,"÷").replace(/\\pm/g,"±").replace(/\\(?:leq|le)\b/g,"≤").replace(/\\(?:geq|ge)\b/g,"≥").replace(/\\(?:neq|ne)\b/g,"≠").replace(/\\angle/g,"∠").replace(/\\triangle/g,"△").replace(/\\pi/g,"π").replace(/\^?\\circ/g,"°").replace(/\\sqrt\{([^{}]*)\}/g,"sqrt($1)").replace(/[{}]/g,"").replace(/\\/g,"")))}</span>`;
}
function texHtml(tex,display,mode){
  tex=tex.replace(/([0-9])\s*\\circ(?![a-zA-Z])/g,"$1^\\circ"); // AI 常把 60^\circ 写成 60\circ
  const k=window.katex;
  if(k&&typeof k.renderToString==="function"){
    try{return k.renderToString(tex,{throwOnError:false,displayMode:!!display,output:mode||"html",strict:"ignore"})}catch(e){}
  }
  return texPlain(tex);
}
/* AI 有时把 LaTeX 写在 $ 外面（\frac{DE}{AC}、2\cdot CE、\cos60\circ）：找出带反斜杠命令的算式片段，照样排成公式，其余文字交给 rest 处理 */
const TEX_CMD_RE=new RegExp("\\\\(?:"+TEX_CMDS+")(?![a-zA-Z])");
const TEX_RUN=/[A-Za-z0-9+\-−=<>^_{}()\[\]|.,'\/!\\ ×·÷≤≥≠]+/g;
function bareTex(raw,mode,rest){
  let out="",last=0,m;
  TEX_RUN.lastIndex=0;
  while((m=TEX_RUN.exec(raw))){
    if(!TEX_CMD_RE.test(m[0]))continue;
    const lead=m[0].match(/^[\s.,]*/)[0].length;
    const run=m[0].slice(lead).replace(/[\s.,]+$/,"");
    const start=m.index+lead;
    out+=rest(raw.slice(last,start));
    const balanced=[...run].reduce((d,c)=>d<0?d:d+(c==="{")-(c==="}"),0)===0;
    const h=balanced?texHtml(run,false,mode):"";
    out+=h&&!/katex-error/.test(h)?h:texPlain(run);
    last=start+run.length;
  }
  return out+rest(raw.slice(last));
}
/* 旧数据：没有 $ 的文字里，把“5^(m+n)=24”这样的算式片段找出来，转成 LaTeX 再排版 */
const MATH_RUN=/[A-Za-z0-9(√][A-Za-z0-9+\-−×·÷=<>≤≥≠()^_.\/√' ⁰¹²³⁴⁵⁶⁷⁸⁹⁻]*[A-Za-z0-9)'⁰¹²³⁴⁵⁶⁷⁸⁹]|[A-Za-z0-9]/g;
const SUPS={"⁰":"0","¹":"1","²":"2","³":"3","⁴":"4","⁵":"5","⁶":"6","⁷":"7","⁸":"8","⁹":"9","⁻":"-"};
function runToTex(r){
  return r.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹⁻]+/g,m=>"^{"+[...m].map(c=>SUPS[c]).join("")+"}").replace(/sqrt\(([^()]*)\)/g,"\\sqrt{$1}").replace(/√\(([^()]*)\)/g,"\\sqrt{$1}").replace(/√([A-Za-z0-9]+)/g,"\\sqrt{$1}")
    .replace(/\^\(([^()]*)\)/g,"^{$1}").replace(/\^(-?[0-9]+|[A-Za-z])/g,"^{$1}")
    .replace(/_\(([^()]*)\)/g,"_{$1}").replace(/_([0-9]+|[A-Za-z])/g,"_{$1}")
    .replace(/·/g,"\\cdot ").replace(/×/g,"\\times ").replace(/÷/g,"\\div ").replace(/≤/g,"\\le ").replace(/≥/g,"\\ge ").replace(/≠/g,"\\neq ").replace(/−/g,"-");
}
function autoMath(raw,mode){
  let out="",last=0,m;
  MATH_RUN.lastIndex=0;
  while((m=MATH_RUN.exec(raw))){
    const run=m[0];
    if(!/[=^+\-−×·÷<>≤≥≠_√⁰¹²³⁴⁵⁶⁷⁸⁹]/.test(run)||/[A-Za-z]{4,}/.test(run.replace(/sqrt/g,""))||!window.katex){continue}
    out+=plainMath(esc(raw.slice(last,m.index)));
    const h=texHtml(runToTex(run),false,mode);
    out+=/katex-error/.test(h)?plainMath(esc(run)):h;
    last=m.index+run.length;
  }
  return out+plainMath(esc(raw.slice(last)));
}
/* 把一段文字排版成 HTML：$…$、$$…$$、\(…\)、\[…\] 里的按公式排，其余转义后处理上下标 */
function mt(text,mode){
  const s=String(text??"");
  if(!s)return "";
  const re=/\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$|\\\(([\s\S]+?)\\\)|\\\[([\s\S]+?)\\\]/g;
  let out="",last=0,m;
  const hasDollar=re.test(s);re.lastIndex=0;
  const plain=t=>plainMath(esc(t));
  if(!hasDollar)return bareTex(s,mode,t=>autoMath(t,mode));
  while((m=re.exec(s))){
    out+=bareTex(s.slice(last,m.index),mode,plain);
    const disp=m[1]!=null||m[4]!=null;
    out+=texHtml(m[1]??m[2]??m[3]??m[4],disp,mode);
    last=re.lastIndex;
  }
  return out+bareTex(s.slice(last),mode,plain);
}
/* 纯文本场合（搜索、导出 Markdown）去掉 $ 符号 */
const plainTex=t=>String(t??"").replace(/\$\$?([^$]+?)\$\$?/g,"$1");

/* ---------------- 同一道大题的几个小问 ----------------
   每个小问单独存一条错题（可以分别标“已掌握”、删除、出类题），但带着同一个 group_id 和大题共用的题干 stem。 */
const fullQ=m=>(m.stem?m.stem+"\n":"")+(m.question||"");
/* 把列表按大题归成一组一组：组的位置跟着它最先出现的那一条，组内按收进来的先后排（列表本身是新的在前） */
function groupUnits(list){
  const units=[],byG=new Map();
  for(const m of list){
    if(!m.group_id){units.push([m]);continue}
    let u=byG.get(m.group_id);if(!u){u=[];byG.set(m.group_id,u);units.push(u)}
    u.push(m);
  }
  units.forEach(u=>{if(u.length>1)u.sort((a,b)=>(a.created_at||0)-(b.created_at||0))});
  return units;
}
/* 大题共用的题干，显示在这道大题各小问的上面 */
const stemHtml=(no,stem)=>`<div class="q-stem"><span class="q-stem-no">${no&&!/^大题/.test(no)?`第 ${esc(no)} 题`:"大题"}</span><p class="q-text">${mt(stem)}</p></div>`;
/* 计数时同一道大题只算一题：key 取出所属大题，取不到就单独算一题 */
function unitCount(list,key){const s=new Set();let n=0;for(const x of list){const k=key(x);if(k)s.add(k);else n++}return n+s.size}
const qUnit=q=>q.group?"g:"+q.group:"";   // 批改结果里的题
const mUnit=m=>m.group_id||"";             // 错题本里的题
/* “3 题”，有大题时写成“1 题（5 个小问）” */
const countText=(list,key)=>{const u=unitCount(list,key);return u===list.length?`${u} 题`:`${u} 题（${list.length} 个小问）`};
