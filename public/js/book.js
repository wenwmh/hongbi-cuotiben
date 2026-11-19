/* 错题本：列表、类题、导出 */
"use strict";
/* ---------------- book ---------------- */
const bookSearch={owner:null,mode:"local",query:"",key:"",phase:"idle",controller:null,result:null,message:"",cache:new Map()};
const bookLocal={owner:null,available:null,checking:false,controller:null,attempted:new Set(),paused:false,message:"",index:null,items:null,revision:-1,limit:40};
function bookLocalReset(){
  if(bookLocal.controller)bookLocal.controller.abort();
  Object.assign(bookLocal,{owner:me&&me.id,available:null,checking:false,controller:null,attempted:new Set(),paused:false,message:"",index:null,items:null,revision:-1,limit:40});
}
function bookLocalStop(){
  bookLocal.controller?.abort();bookLocal.controller=null;
}
function bookLocalFilter(list,q){
  if(!bookLocal.index||bookLocal.items!==Store.mistakes||bookLocal.revision!==Store.revision){
    bookLocal.index=BookSearch.createIndex(Store.mistakes);bookLocal.items=Store.mistakes;bookLocal.revision=Store.revision;
  }
  return bookLocal.index.filter(list,q);
}
function bookLocalPaint(){if(state.view!=="book"||typeof searchComposing!=="undefined"&&searchComposing)return;renderBook()}
async function bookLocalPrepare(){
  const owner=me&&me.id;
  if(!owner||!Store.loaded||Store.error||state.view!=="book"||bookSearch.mode!=="local")return;
  if(bookLocal.owner!==owner)bookLocalReset();
  if(bookLocal.available===null&&!bookLocal.checking){
    bookLocal.checking=true;
    try{const r=await api("GET","/api/search/local-status");if(me&&me.id===owner)bookLocal.available=!!r.available}
    catch(e){if(me&&me.id===owner){bookLocal.available=false;bookLocal.message=e.status===404?"重启本地服务后，即可建立图片搜索记录。":"本机图片识别暂未就绪；已有文字仍可搜索。"}}
    finally{if(me&&me.id===owner){bookLocal.checking=false;bookLocalPaint()}}
  }
  if(!me||me.id!==owner)return;
  if(bookLocal.available&&!bookLocal.controller&&!bookLocal.paused){
    const pending=BookImages.tasks(Store.mistakes).filter(t=>!bookLocal.attempted.has(t.key));
    if(pending.length){bookLocalStart(pending);return}
  }
}
async function bookLocalStart(jobs=BookImages.tasks(Store.mistakes)){
  if(bookLocal.controller||!bookLocal.available||!me||bookSearch.mode!=="local")return;
  const owner=me.id,controller=new AbortController();bookLocal.controller=controller;bookLocal.paused=false;
  let saved=0,failed=0,lastError="",activeKey="";
  const current=()=>me&&me.id===owner&&bookLocal.controller===controller&&!controller.signal.aborted;
  try{
    for(let i=0;i<jobs.length;i++){
      if(!current())return;
      const job=jobs[i];activeKey=job.key;bookLocal.attempted.add(job.key);
      bookLocal.message=`正在本机处理图片 ${i+1} / ${jobs.length}，已有文字可立即搜索。`;bookLocalPaint();
      const target=Store.mistakes.find(m=>job.ids.includes(m.id)&&BookImages.key(m)===job.key);if(!target)continue;
      try{
        const r=await fetch("/api/mistakes/"+encodeURIComponent(target.id)+"/local-search",{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:"{}",signal:controller.signal});
        let data={};try{data=await r.json()}catch(e){}
        if(!r.ok){if(r.status===401){me=null;showAuth("登录已过期，请重新登录。");return}throw Object.assign(Error(data.error||"本机图片识别未完成"),{status:r.status})}
        if(!current())return;
        const index=BookImages.cleanIndex(data.image_search);
        if(!index||index.source_key!==job.key)throw Error("原图定位已变化，请重新建立图片搜索记录");
        for(const m of Store.mistakes)if(BookImages.key(m)===job.key){m.image_search=index;if(bookLocal.index&&bookLocal.items===Store.mistakes)bookLocal.index.upsert(m)}
        Store.revision++;if(bookLocal.index&&bookLocal.items===Store.mistakes)bookLocal.revision=Store.revision;
        bookSearch.cache.clear();saved++;activeKey="";
      }catch(e){
        if(!current())return;
        failed++;lastError=e.message||"本机识别暂未完成";
        if([403,404,503].includes(e.status)){bookLocal.paused=true;break}
      }
    }
    if(current())bookLocal.message=`本机已处理 ${saved} 张题图${failed?`，${failed} 张未完成：${lastError}`:"；后续搜索直接使用已保存内容。"}`;
  }finally{
    if(controller.signal.aborted&&activeKey)bookLocal.attempted.delete(activeKey);
    if(bookLocal.controller===controller){bookLocal.controller=null;bookLocalPaint()}
  }
}
function bookLocalStatusHtml(){
  const pending=BookImages.tasks(Store.mistakes).length,ready=Store.mistakes.filter(m=>BookImages.current(m)).length;
  return `<div class="book-local-status"><span class="hint">${esc(bookLocal.message|| (bookLocal.available===false?"图片本机识别目前支持 Mac。":"图片在 Mac 本机后台识别文字和基本图形；不调用 AI 接口。"))} ${ready?`${ready} 道题已可搜图片内容。`:""}</span>
    ${bookLocal.controller?`<button class="btn small" id="bookLocalStop">暂停图片处理</button>`:pending&&bookLocal.available?`<button class="btn small" id="bookLocalRetry">${bookLocal.paused?"继续":"重试未完成图片"}（${pending}）</button>`:""}</div>`;
}
function bookLocalMatchHtml(m){
  if(bookSearch.mode!=="local"||!state.filters.q.trim()||!BookImages.current(m)||BookSearch.keyword({...m,image_search:null},state.filters.q))return "";
  const page=BookImages.current(m).scope==="page";
  return `<div class="book-match"><b>${page?"原图页面内容命中":"图片内容命中"}</b><span>${hideAns()?"图片内容与关键词相关，答案隐藏时不展示识别文字。":`来自本机识别的文字或图形标签，请核对${page?"整页原图（可能包含相邻题）":"原图"}。`}</span></div>`;
}
function bookSearchReset(clearCache=false){
  if(bookSearch.controller)bookSearch.controller.abort();
  Object.assign(bookSearch,{key:"",phase:"idle",controller:null,result:null,message:""});
  if(clearCache){bookSearch.cache.clear();bookSearch.owner=me&&me.id;bookSearch.mode="local";bookSearch.query=""}
}
function bookSearchKey(items=filtered(false)){
  const p=provById(provFor("gen"))||{},f=state.filters;
  return JSON.stringify([me&&me.id,p.id,p.model,p.base_url,f.subject,f.status,f.kp,f.student,BookSearch.key(bookSearch.query,items)]);
}
function bookSearchSync(){
  if(bookSearch.owner!==(me&&me.id))bookSearchReset(true);
  if(bookSearch.key&&bookSearch.key!==bookSearchKey())bookSearchReset();
}
async function bookSearchStart(){
  bookLocalStop();
  bookSearchSync();
  if(!bookSearch.query.trim()){toast("先写一句想找的题，例如：要旋转的几何题，思路很妙");return}
  if(!me||!Store.loaded||Store.error)return;
  if(!hasAI()){toast("先到「设置」里添加 AI 接口");return}
  const items=filtered(false),key=bookSearchKey(items);
  if(bookSearch.phase==="busy"&&bookSearch.key===key)return;
  bookSearchReset();bookSearch.key=key;
  if(bookSearch.cache.has(key)){
    Object.assign(bookSearch,{phase:"done",result:bookSearch.cache.get(key),message:"已显示本次打开页面时保存的结果，未再次调用 AI。"});renderBook();return;
  }
  const controller=new AbortController(),provider=provFor("gen");
  Object.assign(bookSearch,{phase:"busy",controller,message:"正在查找相关题目…"});renderBook();
  const current=()=>bookSearch.controller===controller&&!controller.signal.aborted&&bookSearch.key===key&&bookSearchKey()===key;
  try{
    const result=await BookSearch.search({query:bookSearch.query,items,signal:controller.signal,
      ask:(prompt,opts)=>aiJson(prompt,{...opts,provider}),
      onProgress:message=>{if(current()){bookSearch.message=message;renderBook()}}});
    if(!current())return;
    bookSearch.cache.set(key,result);
    if(bookSearch.cache.size>8)bookSearch.cache.delete(bookSearch.cache.keys().next().value);
    Object.assign(bookSearch,{phase:"done",result,message:""});
  }catch(e){
    if(!current())return;
    Object.assign(bookSearch,{phase:"error",message:e.message||"按描述找题未完成，请手动重试。"});
  }finally{
    if(bookSearch.controller===controller){bookSearch.controller=null;renderBook()}
  }
}
function bookSearchStatusHtml(){
  const s=bookSearch,r=s.result,hidden=hideAns();
  if(s.mode==="local")return `<p class="hint book-search-help">普通搜索 · 输入即查来源、题号、题目和已识别的图片内容，不调用 AI 接口。按 ⌘K 可快速聚焦搜索框。</p>${bookLocalStatusHtml()}`;
  if(s.phase==="idle")return `<p class="hint book-search-help">AI 搜索 · 适合“要旋转的几何题，思路很妙”等抽象描述。点击搜索后使用现有接口，按实际用量计费。</p>`;
  const message=s.phase==="done"?`找到 ${r.matches.length} 个候选，核对了 ${r.checked} 道题（筛选范围共 ${r.total} 道）。${s.message}`:s.message;
  return `<div class="book-search-status${s.phase==="error"?" bad":""}" role="status"><b>${esc(message)}</b>
    ${s.phase==="done"?`<span>${hidden?"答案已隐藏，仅显示候选题。":esc(r.interpretation)}</span><span class="hint">${hidden?"":esc(r.note)} 结果供核对；“思路很妙”等主观描述只作参考，长题目或题库可能有遗漏。</span>`:""}</div>`;
}
function bookSearchMatchHtml(m){
  const hit=bookSearch.phase==="done"&&bookSearch.result.matches.find(x=>x.id===String(m.id));if(!hit)return "";
  if(hideAns())return `<div class="book-match"><b>描述相关候选</b><span>题目或解析与描述相关；答案隐藏时不展示匹配依据。</span></div>`;
  const names={question:"题目",stem:"共用题干",explanation:"解析",knowledge_points:"知识点",source:"来源",no:"题号",subject:"科目",grade:"年级",error_type:"错因",image_text:"图片本机识别文字",image_description:"图片本机识别图形",image_tags:"图片本机识别标签"};
  return `<div class="book-match"><b>${hit.possible?"可能相关，请核对":"匹配线索"}</b><span>${esc(hit.reason)}</span><span class="hint">${names[hit.field]||"原文"}：${esc(hit.evidence)}</span></div>`;
}
function filtered(search=true){
  const f=state.filters;
  const list=Store.mistakes.filter(m=>{
    if(!BookLibrary.inScope(m,bookView.scope))return false;
    if(f.status==="active"&&m.mastered)return false;
    if(f.status==="mastered"&&!m.mastered)return false;
    if(f.subject&&m.subject!==f.subject)return false;
    if(f.kp&&!(m.knowledge_points||[]).includes(f.kp))return false;
    if(f.student&&m.student!==f.student)return false;
    return true;
  });
  if(!search)return list;
  bookSearchSync();
  if(bookSearch.mode==="ai"&&bookSearch.phase==="done"){
    const rank=new Map(bookSearch.result.matches.map((m,i)=>[m.id,i]));
    return list.filter(m=>rank.has(String(m.id))).sort((a,b)=>rank.get(String(a.id))-rank.get(String(b.id)));
  }
  if(bookSearch.mode==="ai")return bookSearch.phase==="idle"?list:[];
  return bookLocalFilter(list,f.q);
}
function bookFigureBlock(m){
    const statement=fullQ(m);
    const fh=figOf(m.image_id?Store.imageUrl(m.image_id):"",m.img_ar,m.figure_box,m.figure,statement);
    const local=typeof MathFigure!=="undefined"&&MathFigure.rightAngleRotationFigure(statement);
    if(!local&&(!hasAI()||!fh&&!isGeoText(statement)))return {fh,btn:""};
    const busyF=state.figBusy&&state.figBusy.has(m.id);
    const title=local?"根据题设在本机作图":"使用现有 AI 接口，按实际用量计费。请核对题设。";
    const btn=`<button class="${fh?"loc":"btn small"}" data-act="fig" title="${title}" ${busyF?"disabled":""} style="align-self:flex-end">${busyF?"正在配图…":fh?"重新配图":"AI 配图"}</button>`;
    return {fh,btn:!local&&!fh?btn+'<small class="hint" style="display:block;margin-top:5px">按实际用量计费，生成后保存复用</small>':btn};
  };
function bookPartHtml(m,inGroup){
    const busy=state.genBusy.size>0;
    const v=vinfo(m.verdict);const sims=m.similar||[];const g=state.genBusy.has(m.id);
    const {fh,btn}=bookFigureBlock(m);
    const fx=typeof fixOf==='function'?fixOf(m.id):null,correcting=!!fx?.open;
    const hideSolution=hideAns()||(correcting&&!fx.showAns);
    return `<input type="checkbox" class="sel" aria-label="选择这道题" ${state.selected.has(m.id)?"checked":""} style="width:18px;height:18px;margin-top:3px;accent-color:var(--red)">
      <div class="q-body">
        <div class="q-meta">${m.student?`<span class="chip" style="color:var(--ink);font-weight:500">${esc(m.student)}</span>`:""}${inGroup?`<span class="q-no">${esc(m.no||"")}</span>`:`<span class="chip">${esc(m.subject)}</span>`}<span class="chip ${v.cls}">${v.label}</span>${m.error_type?`<span class="chip">${esc(m.error_type)}</span>`:""}${m.mastered?`<span class="chip ok">已掌握</span>`:""}
          ${inGroup?"":`<span class="hint" style="margin-left:auto">${esc(fmtDate(m.created_at))} · ${esc(m.source||"")}${m.no?` · 第 ${esc(m.no)} 题`:""}</span>`}</div>
        ${!inGroup&&m.stem?stemHtml(m.group_no,m.stem):""}
        ${qWithFig(`<p class="q-text">${mt(m.question)}</p>`,fh,btn)}
        ${hideSolution?"":bookSearchMatchHtml(m)}
        ${hideSolution?"":bookLocalMatchHtml(m)}
        ${BookImages.current(m)&&!hideSolution?`<details class="fold book-image-text" data-book-fold="${esc(m.id)}-image"><summary>图片文字与图形 · 本机识别</summary><div><p class="hint">${BookImages.current(m).scope==="page"?"本记录覆盖整页原图，可能包含相邻题。":"仅依据题目区域识别，可能有错漏。"}</p><p>${esc(BookImages.current(m).tags.join("、"))}</p><p>${esc(BookImages.current(m).text)}</p></div></details>`:""}
        <dl class="ans"><div><dt>当时的作答</dt><dd class="wavy">${mt(m.student_answer||"（空）")}</dd></div>${correcting&&hideSolution?"":hideSolution?`<div><dt>提示</dt><dd>${m.hint?mt(m.hint):`<span class="hint">答案已隐藏，点击下方“订正”查看提示或重新作答</span>`}</dd></div>`:`<div><dt>正确答案</dt><dd class="right">${mt(m.correct_answer)}</dd></div>`}</dl>
        ${m.explanation&&!hideSolution?`<details class="fold" data-book-fold="${esc(m.id)}-explanation"><summary>解析</summary><div><p class="expl">${mt(m.explanation)}</p></div></details>`:""}
        ${sims.length?`<details class="fold" data-book-fold="${esc(m.id)}-similar"><summary>类题 · ${sims.length} 道</summary><div><ol class="sims">${sims.map((s,i)=>`<li class="sim"><div class="sim-h">类题 ${i+1}</div>${qWithFig(`<p>${mt(s.question)}</p>`,figureSvg(s.figure,undefined,s.question))}${hideSolution?"":`<details><summary>看答案</summary><p><b>${mt(s.answer)}</b>${s.explanation?"\n"+mt(s.explanation):""}</p></details>`}</li>`).join("")}</ol></div></details>`:""}
        <div class="q-foot"><div class="tags">${(m.knowledge_points||[]).map(k=>`<span class="chip">${esc(k)}</span>`).join("")}</div>
          <div class="m-actions">
            <button class="btn small" data-book-favorite="${esc(m.id)}">${m.book_favorite?"★ 已收藏":"☆ 收藏"}</button><button class="btn small" data-book-add="${esc(m.id)}">加入专题</button>
            ${m.image_id?`<button class="btn small" data-act="img">看原图</button>`:""}
            <button class="btn small red" data-act="gen" ${g||busy||!hasAI()?"disabled":""}>${g?"生成中…":(sims.length?"再出类题":"生成类题")}</button>
            <button class="btn small" data-act="master">${m.mastered?"取消掌握":"已掌握"}</button>
            <button type="button" class="btn small" data-act="fix" data-book-fix-toggle="${esc(m.id)}" aria-expanded="${correcting}">${correcting?"收起订正":"订正"}</button>
            <button class="btn small" data-act="del">删除</button>
          </div></div>
        <div data-book-correction="${esc(m.id)}">${correcting?fixPart(m):""}</div>
      </div>`;
  };

const bookView={owner:null,scope:{kind:'home',id:''},detailId:'',detailFocus:'',collectionMode:'',collectionId:'',collectionIds:[],collectionBusy:false};
function bookViewReset(){
  bookDetailClose(false);bookCollectionClose(false);
  Object.assign(bookView,{owner:me&&me.id,scope:{kind:'home',id:''},detailId:'',detailFocus:'',collectionMode:'',collectionId:'',collectionIds:[],collectionBusy:false});
}
function bookNavigate(kind,id=''){
  bookDetailClose(false);bookSearchReset();state.filters.q='';bookSearch.query='';state.selected.clear();bookLocal.limit=40;
  bookView.scope={kind,id};renderBook();
}
function bookScopeTitle(){
 const s=bookView.scope;
 if(s.kind==='source')return BookLibrary.archives(Store.mistakes).find(x=>x.key===s.id)?.title||'来源已移空';
 if(s.kind==='collection')return Store.collections.find(x=>x.id===s.id)?.name||'专题已移除';
 return s.kind==='favorites'?'我的收藏':s.kind==='all'?'全部题目':'我的目录';
}
function bookBaseItems(){
 const f=state.filters;
 return Store.mistakes.filter(m=>!(f.status==='active'&&m.mastered)&&!(f.status==='mastered'&&!m.mastered)&&(!f.subject||m.subject===f.subject)&&(!f.kp||(m.knowledge_points||[]).includes(f.kp))&&(!f.student||m.student===f.student));
}
function bookHomeHtml(items){
 const archives=BookLibrary.archives(items),counts=new Map();
 for(const m of items)for(const id of m.book_collection_ids||[]){if(!counts.has(id))counts.set(id,[]);counts.get(id).push(m)}
 return `<section class="book-directory"><div class="book-section-head"><h2>我的专题</h2><button class="btn small" data-book-new-collection>＋ 新建专题</button></div>
 ${Store.collectionsError?`<p class="hint">${esc(Store.collectionsError)}</p>`:''}
 <div class="book-folders"><button class="panel book-folder book-favorites" data-book-nav="favorites"><span class="book-folder-icon" aria-hidden="true">☆</span><span class="book-folder-title">我的收藏</span><span class="hint">${countText(items.filter(m=>m.book_favorite),mUnit)}</span></button>
 ${Store.collections.map(c=>`<button class="panel book-folder" data-book-collection="${esc(c.id)}"><span class="book-folder-icon" aria-hidden="true">▤</span><span class="book-folder-title">${esc(c.name)}</span><span class="hint">${countText(counts.get(c.id)||[],mUnit)}</span></button>`).join('')}</div>
 <div class="book-section-head"><div><h2>试卷与作业</h2><p class="hint">按已有来源自动归档 · 最近加入的排在前面</p></div><button class="btn small" data-book-nav="all">查看全部题目</button></div>
 ${archives.length?`<div class="book-folders">${archives.slice(0,bookLocal.limit).map(a=>`<button class="panel book-folder" data-book-source="${esc(a.key)}"><span class="book-folder-top"><span class="book-folder-icon" aria-hidden="true">${a.kind==='试卷'?'▧':'▤'}</span><span class="chip">${esc(a.kind)}</span></span><span class="book-folder-title">${esc(a.title)}</span><span class="hint">${countText(a.items,mUnit)}${a.subjects.size?' · '+esc([...a.subjects].join('、')):''}</span><span class="hint">${a.updated_at?esc(fmtDate(a.updated_at)):''}${a.students.size?' · '+a.students.size+' 位学生':''}</span></button>`).join('')}</div>${archives.length>bookLocal.limit?'<div class="book-more"><button class="btn" id="bookLocalMore">显示更多来源</button></div>':''}`:'<div class="panel empty"><p>当前筛选条件下没有试卷或作业。</p></div>'}</section>`;
}
function bookPreviewHtml(u){
 const m=u[0],owner=u.find(x=>x.figure||x.figure_box||x.image_id)||m;
 let thumbnail=figOf('',null,null,owner.figure,fullQ(owner));
 if(!thumbnail&&owner.image_id){const b=BookImages.box({box:owner.figure_box})||BookImages.box(owner);const style=b?`width:${100/(b[2]-b[0])}%;height:${100/(b[3]-b[1])}%;left:${-100*b[0]/(b[2]-b[0])}%;top:${-100*b[1]/(b[3]-b[1])}%;`:'';thumbnail=`<img src="${Store.imageUrl(owner.image_id)}" loading="lazy" alt="题目原图缩略图" ${style?`style="${style}"`:''}>`}
 const no=u.length>1?(m.group_no||m.no):m.no;
 const selected=u.every(x=>state.selected.has(x.id)),favorite=u.every(x=>x.book_favorite);
 const kp=[...new Set(u.flatMap(x=>x.knowledge_points||[]))].slice(0,3);
 const text=m.stem||m.question||'打开查看题目';
 const hit=bookSearch.phase==='done'&&bookSearch.result.matches.find(x=>u.some(m=>String(m.id)===x.id));
 const localHit=bookSearch.mode==='local'&&state.filters.q.trim()&&u.some(m=>BookImages.current(m)&&!BookSearch.keyword({...m,image_search:null},state.filters.q));
 return `<article class="panel book-preview${u.every(x=>x.mastered)?' done':''}" data-id="${esc(m.id)}"><label class="book-select"><input type="checkbox" data-book-select-unit="${esc(m.id)}" aria-label="选择第 ${esc(no||'未编号')} 题${u.length>1?'及全部小问':''}" ${selected?'checked':''}></label>
 <button class="book-preview-open" id="book-open-${esc(m.id)}" data-book-open="${esc(m.id)}"><span class="book-preview-content"><span class="book-preview-meta"><b>${no?'第 '+esc(no)+' 题':'未编号题目'}</b>${u.length>1?`<span class="chip">${u.length} 个小问</span>`:''}<span>${esc(m.subject||'')}</span>${m.student?`<span>${esc(m.student)}</span>`:''}</span><span class="book-preview-text">${mt(text.slice(0,600))}</span><span class="book-preview-tags">${kp.map(k=>`<span class="chip">${esc(k)}</span>`).join('')}${hit?`<span class="book-preview-hit">${hideAns()?'描述相关候选':esc(hit.reason)}</span>`:localHit?'<span class="book-preview-hit">图片内容命中</span>':''}</span><span class="book-preview-source">${esc(m.source||'未整理')}${m.created_at?' · '+esc(fmtDate(m.created_at)):''}</span></span>${thumbnail?`<span class="book-thumb">${thumbnail}</span>`:''}</button>
 <button class="book-star" data-book-favorite="${esc(m.id)}" aria-pressed="${favorite}" aria-label="${favorite?'取消收藏':'收藏'}第 ${esc(no||'未编号')} 题">${favorite?'★':'☆'}</button></article>`;
}
function bookDetailUnit(m){return m.group_id?Store.mistakes.filter(x=>x.group_id===m.group_id).sort((a,b)=>(a.created_at||0)-(b.created_at||0)):[m]}
function bookDetailOpen(id){
 const m=Store.mistakes.find(m=>m.id===id);if(!m)return;
 if(bookView.detailId!==id){$('#bookDetailBody').innerHTML='';$('#bookDetailBody').scrollTop=0}
 bookView.detailId=id;bookView.detailFocus=id;
 bookDetailRender();$('#bookDetailOverlay').hidden=false;document.body.classList.add('book-detail-open');
 $('main').inert=true;$('.top').inert=true;$('#bookDetailClose').focus();
}
function bookDetailClose(focus=true){
 if(typeof bookView==='undefined')return;
 bookView.detailId='';const overlay=$('#bookDetailOverlay');if(overlay)overlay.hidden=true;
 document.body?.classList.remove('book-detail-open');const main=$('main'),top=$('.top');if(main)main.inert=false;if(top)top.inert=false;
 if(focus)document.getElementById?.('book-open-'+bookView.detailFocus)?.focus();
}
function bookDetailStep(direction){
 const units=groupUnits(filtered()),at=units.findIndex(u=>u.some(m=>m.id===bookView.detailId));
 const next=units[at+direction];if(next)bookDetailOpen(next[0].id);
}
function bookDetailRender(){
 if(!bookView.detailId)return;
 const m=Store.mistakes.find(m=>m.id===bookView.detailId);if(!m){bookDetailClose();return}
 const holder=$('#bookDetailBody'),unit=bookDetailUnit(m),scroll=holder.scrollTop||0;
 const opened=[...(holder.querySelectorAll?.('details[open]')||[])].map(d=>d.dataset.bookFold);
 $('#bookDetailTitle').textContent=unit.length>1?'第 '+(m.group_no||m.no||'')+' 题 · '+unit.length+' 个小问':m.no?'第 '+m.no+' 题':'题目详情';
 $('#bookDetailSource').textContent=m.source||'未整理';
 const units=groupUnits(filtered()),at=units.findIndex(u=>u.some(x=>x.id===m.id));
 $('#bookDetailPrev').disabled=at<=0;$('#bookDetailNext').disabled=at<0||at>=units.length-1;
 holder.innerHTML=(unit.length>1&&m.stem?`<div class="book-detail-stem">${stemHtml(m.group_no,m.stem)}</div>`:'')+unit.map(x=>`<article class="mcard" data-id="${esc(x.id)}">${bookPartHtml(x,unit.length>1)}</article>`).join('');
 for(const d of holder.querySelectorAll?.('details')||[])if(opened.includes(d.dataset.bookFold))d.open=true;
 holder.scrollTop=scroll;
}
function bookCollectionClose(focus=true){
 if(typeof bookView==='undefined')return;
 bookView.collectionMode='';const el=$('#bookCollectionOverlay');if(el)el.hidden=true;
 if(focus&&bookView.detailId)$('#bookDetailClose').focus();
}
function bookCollectionOpen(mode,ids=[],id=''){
 if(bookView.collectionBusy)return;
 bookView.collectionMode=mode;bookView.collectionIds=ids;bookView.collectionId=id;
 bookCollectionRender();$('#bookCollectionOverlay').hidden=false;
 if(mode!=='pick')$('#bookCollectionName').focus();else $('#bookCollectionOverlay [data-book-collection-close]').focus();
}
function bookCollectionRender(){
 const mode=bookView.collectionMode,ids=bookView.collectionIds,c=Store.collections.find(c=>c.id===bookView.collectionId),items=Store.mistakes.filter(m=>ids.includes(m.id));
 $('#bookCollectionTitle').textContent=mode==='pick'?'加入专题 · '+countText(items,mUnit):mode==='rename'?'管理专题':'新建专题';
 $('#bookCollectionStatus').textContent='';$('#bookCollectionSave').hidden=mode==='pick';$('#bookCollectionSave').disabled=bookView.collectionBusy;
 $('#bookCollectionBody').innerHTML=mode==='pick'?`<p class="hint">同一道题可以放进多个专题，原题保留一份。</p>${Store.collections.length?`<div class="book-collection-options">${Store.collections.map(c=>{const n=items.filter(m=>(m.book_collection_ids||[]).includes(c.id)).length;return `<label class="chk"><input type="checkbox" data-book-collection-toggle="${esc(c.id)}" ${n===items.length&&n?'checked':''} ${bookView.collectionBusy?'disabled':''}><span>${esc(c.name)}${n&&n<items.length?`（已加入 ${n} 道）`:''}</span></label>`}).join('')}</div>`:'<p>还没有专题，先创建一个。</p>'}<button class="btn" data-book-new-collection>＋ 新建专题</button>`:`<div class="field"><label for="bookCollectionName">专题名称</label><input id="bookCollectionName" maxlength="50" value="${esc(c?.name||'')}" placeholder="例如：旋转几何、考前重点"></div>${mode==='rename'?'<p class="hint">删除专题只移除分类，题目仍保留在原来的试卷和作业中。</p><button class="btn small red" data-book-delete-collection>删除专题</button>':''}`;
}
async function bookCollectionSave(){
 if(bookView.collectionBusy)return;const name=$('#bookCollectionName').value;
 try{BookLibrary.collectionName(name)}catch(e){$('#bookCollectionStatus').textContent=e.message;return}
 const mode=bookView.collectionMode,id=bookView.collectionId,ids=bookView.collectionIds.slice(),owner=me?.id;
 bookView.collectionBusy=true;$('#bookCollectionSave').disabled=true;
 try{
  if(mode==='rename')await Store.renameCollection(id,name);
  else{const c=await Store.createCollection(name);if(ids.length)await Store.organize(ids,{add_collection:c.id})}
  if(me?.id===owner){bookCollectionClose();toast(mode==='rename'?'专题已重命名':'专题已创建')}
 }catch(e){if(me?.id===owner)$('#bookCollectionStatus').textContent=e.message||'保存失败，请重试'}
 finally{if(me?.id===owner){bookView.collectionBusy=false;$('#bookCollectionSave').disabled=false}}
}
function renderBook(){
 if(bookView.owner!==(me&&me.id))bookViewReset();
 if(bookLocal.owner!==(me&&me.id))bookLocalReset();bookSearchSync();
 const all=Store.mistakes,active=all.filter(m=>!m.mastered),badge=$('#bookBadge');badge.hidden=!active.length;badge.textContent=unitCount(active,mUnit);
 $('#stats').innerHTML=`<div class="stat red"><div class="v">${unitCount(active,mUnit)}</div><div class="k">待攻克</div></div><div class="stat"><div class="v">${unitCount(all.filter(m=>m.mastered),mUnit)}</div><div class="k">已掌握</div></div><div class="stat"><div class="v">${Store.collections.length}</div><div class="k">专题</div></div>`;
 const body=$('#bookBody');
 if(!Store.loaded){body.innerHTML='<div class="panel empty"><p>正在打开错题本…</p></div>';return}
 if(Store.error){body.innerHTML='<div class="panel empty"><p>错题本暂时打不开，请刷新后重试。</p></div>';return}
 if(bookView.scope.kind==='collection'&&!Store.collections.some(c=>c.id===bookView.scope.id))bookView.scope={kind:'home',id:''};
 const f=state.filters,subjects=[...new Set(all.map(m=>m.subject).filter(Boolean))],studs=[...new Set(all.map(m=>m.student).filter(Boolean))].sort((a,b)=>a.localeCompare(b,'zh'));
 if(f.student&&!studs.includes(f.student))f.student='';
 const base=bookBaseItems(),list=filtered(),aiMode=bookSearch.mode==='ai',home=bookView.scope.kind==='home'&&(aiMode?bookSearch.phase==='idle':!f.q.trim());
 const kpCount={};base.forEach(m=>(m.knowledge_points||[]).forEach(k=>kpCount[k]=(kpCount[k]||0)+1));
 const topKp=Object.entries(kpCount).sort((a,b)=>b[1]-a[1]).slice(0,6);
 const valid=new Set(all.map(m=>m.id));for(const id of state.selected)if(!valid.has(id))state.selected.delete(id);
 const selN=state.selected.size,allSel=list.length&&list.every(m=>state.selected.has(m.id)),busy=state.genBusy.size>0;
 const filtersHtml=`<div class="panel filters"><div class="book-search-modes" role="tablist" aria-label="搜索方式"><button class="btn ${aiMode?'':'primary'}" role="tab" id="bookModeLocal" aria-selected="${!aiMode}">普通搜索</button><button class="btn ${aiMode?'primary':''}" role="tab" id="bookModeAI" aria-selected="${aiMode}">AI 搜索</button></div>
 <div class="f-row"><div class="field" style="flex:2 1 280px">${aiMode?`<label for="faiq">描述你想找的题</label><div class="book-search-input"><input type="search" id="faiq" maxlength="400" placeholder="例如：要旋转的几何题，思路很妙" aria-describedby="bookSearchHelp" value="${esc(bookSearch.query)}"><button class="btn primary" id="bookSearchGo" ${bookSearch.phase==='busy'?'disabled':''}>${bookSearch.phase==='error'?'重试':'AI 搜索'}</button></div>`:`<label for="fq">${bookView.scope.kind==='home'?'搜索整个错题本':'搜索当前范围'}</label><input type="search" id="fq" maxlength="400" placeholder="搜索来源、题号、文字或图片中的图形…" aria-describedby="bookSearchHelp" value="${esc(f.q)}">`}</div>
 <div class="field"><label for="fsub">科目</label><select id="fsub"><option value="">全部科目</option>${subjects.map(s=>`<option ${s===f.subject?'selected':''}>${esc(s)}</option>`).join('')}</select></div><div class="field"><label for="fst">状态</label><select id="fst"><option value="active" ${f.status==='active'?'selected':''}>待攻克</option><option value="mastered" ${f.status==='mastered'?'selected':''}>已掌握</option><option value="all" ${f.status==='all'?'selected':''}>全部</option></select></div>
 ${studs.length?`<div class="field"><label for="fstu">学生</label><select id="fstu"><option value="">全部学生</option>${studs.map(n=>`<option ${n===f.student?'selected':''}>${esc(n)}</option>`).join('')}</select></div>`:''}</div>
 <div class="book-search-actions">${bookSearch.phase==='busy'?'<button class="btn" id="bookSearchStop">停止查找</button>':''}${bookSearch.phase!=='idle'?'<button class="btn" id="bookSearchBack">清除 AI 搜索结果</button>':''}</div><div id="bookSearchHelp">${bookSearchStatusHtml()}</div>
 ${topKp.length?`<details class="book-filter-extra" ${f.kp?'open':''}><summary>按知识点筛选${f.kp?' · '+esc(f.kp):''}</summary><div class="kp-row">${topKp.map(([k,n])=>`<button class="chip" data-kp="${esc(k)}" aria-pressed="${f.kp===k}">${esc(k)} · ${n}</button>`).join('')}${f.kp&&!topKp.some(([k])=>k===f.kp)?`<button class="chip" data-kp="${esc(f.kp)}" aria-pressed="true">${esc(f.kp)} ×</button>`:''}</div></details>`:''}</div>`;
 const title=bookView.scope.kind==='home'&&!home?'全库搜索结果':bookScopeTitle();
 const navHtml=`<div class="book-nav"><div class="book-nav-links"><button class="btn small ${home?'primary':''}" data-book-nav="home">我的目录</button><button class="btn small ${bookView.scope.kind==='all'?'primary':''}" data-book-nav="all">全部题目</button><button class="btn small ${bookView.scope.kind==='favorites'?'primary':''}" data-book-nav="favorites">☆ 收藏</button></div>${bookView.scope.kind==='collection'?`<button class="btn small" data-book-manage-collection="${esc(bookView.scope.id)}">管理专题</button>`:''}</div>`;
 const bulkHtml=`<div class="bulk"><label class="chk"><input type="checkbox" id="selAll" ${allSel?'checked':''} ${list.length?'':'disabled'}> 全选</label><span class="count">${selN?`已选 <b>${selN}</b> 道`:`共 ${countText(list,mUnit)}`}</span>${selN?'<button class="btn small" data-book-add-selected>加入专题</button><button class="btn small" data-book-favorite-selected>收藏所选</button><button class="btn small" data-book-clear-selected>取消选择</button>':''}<select id="genN" aria-label="每题生成几道类题" style="width:auto"><option value="1">每题 1 道</option><option value="2" selected>每题 2 道</option><option value="3">每题 3 道</option></select>${busy?'<button class="btn" id="genStop">停止生成</button>':selN?`<button class="btn red" id="genSel" ${hasAI()?'':'disabled'}>为所选生成类题</button>`:''}<button class="btn primary" id="openExport">导出错题本</button></div>`;
 const units=groupUnits(list),shown=units.slice(0,bookLocal.limit);
 const empty=bookSearch.phase==='busy'?'正在查找相关题目…':bookSearch.phase==='error'?'查找未完成，可手动重试。':bookSearch.phase==='done'?'没有找到有明确依据的候选题。':bookView.scope.kind==='favorites'?'点击题目旁的星标，就能收藏到这里。':bookView.scope.kind==='collection'?'这个专题还没有题目。打开一道题，点击“加入专题”即可。':'当前范围没有符合条件的题目。';
 const content=home?bookHomeHtml(base):`<div class="book-section-head"><h2>${esc(title)}</h2><span class="hint">点开题目查看完整作答与解析</span></div>${bulkHtml}${list.length?`<div class="mlist book-previews">${shown.map(bookPreviewHtml).join('')}</div>${shown.length<units.length?`<div class="book-more"><span class="hint">先显示 ${shown.length} 组，共 ${units.length} 组；导出包含全部结果。</span><button class="btn" id="bookLocalMore">显示更多</button></div>`:''}`:`<div class="panel empty"><p>${empty}</p></div>`}`;
 const focusId=document.activeElement?.id,caret=['fq','faiq'].includes(focusId)?$('#'+focusId).selectionStart:null;
 body.innerHTML=filtersHtml+navHtml+content;
 if(focusId&&$('#'+focusId)){const el=$('#'+focusId);el.focus();if(caret!=null)try{el.setSelectionRange(caret,caret)}catch(e){}}
 bookDetailRender();
 if(me&&state.view==='book'&&!bookLocal.checking&&!bookLocal.controller)queueMicrotask(bookLocalPrepare);
}

/* ---------------- similar questions ---------------- */
async function genSimilar(ids,k,signal,onStep){
  const items=ids.map(id=>Store.mistakes.find(m=>m.id===id)).filter(Boolean);
  ids.forEach(id=>state.genBusy.add(id));render();
  let done=0;
  try{
    for(let i=0;i<items.length;i+=4){
      const ch=items.slice(i,i+4);
      onStep&&onStep(`正在生成类题 ${Math.min(i+ch.length,items.length)} / ${items.length}…`);
      const data=ch.map(m=>({id:m.id,subject:m.subject,grade:m.grade||undefined,question:fullQ(m),original_figure:m.figure||undefined,correct_answer:m.correct_answer,student_wrong_answer:m.student_answer,error_type:m.error_type,knowledge_points:m.knowledge_points,
        avoid:(m.similar||[]).map(s=>s.question).slice(-6)}));
      const prompt=`你是一位出题老师。下面是学生的错题（JSON 列表）。请为每道错题各出 ${k} 道“类题”：
- 考查同样的知识点，针对学生同样的易错点（参考 error_type 和 student_wrong_answer），让学生能检验自己是否真的改正了；
- 题型相近，但换数字、换情境或换问法，不要和原题或 avoid 里的题重复；难度与原题相当，可以稍有提高；
- 每道题给出答案和简明解析；${MATH_RULE}
- ${LEVEL_RULE("")}错题里有 grade 字段时以它为准；类题的难度和方法也不能超出这个年级。
- 原题带图（几何图形等）时，类题也要配图：用 figure 字段描述新题的图形，字母和题干一致；不需要图的题 figure 填 null。
${FIG_SPEC}

只输出 JSON，不要其他文字：
{"items":[{"id":"错题的 id","similar":[{"question":"题目","answer":"答案","explanation":"解析","figure":null}]}]}

错题：
${JSON.stringify(data)}`;
      const res=await aiJson(prompt,{signal,provider:provFor("gen")});
      const arr=res&&Array.isArray(res.items)?res.items:[];
      for(const it of arr){
        const m=Store.mistakes.find(x=>x.id===String(it&&it.id));if(!m)continue;
        const add=(Array.isArray(it.similar)?it.similar:[]).filter(s=>s&&s.question).slice(0,k).map(s=>({question:String(s.question),answer:String(s.answer??""),explanation:String(s.explanation??""),figure:checkedFigure(s.figure,s.question).figure,created_at:Date.now()}));
        if(!add.length)continue;
        const merged=[...(m.similar||[]),...add].slice(-9);
        try{await Store.update(m.id,{similar:merged});m.similar=merged;done++}catch(e){}
        state.genBusy.delete(m.id);
      }
      ch.forEach(m=>state.genBusy.delete(m.id));render();
    }
  }finally{ids.forEach(id=>state.genBusy.delete(id));render()}
  return done;
}
async function genFromUI(ids){
  if(!ids.length)return;if(!hasAI()){toast("先到「设置」里添加 AI 接口");return}
  const k=Number($("#genN")&&$("#genN").value)||2;
  state.genCtl=new AbortController();
  try{
    const n=await genSimilar(ids,k,state.genCtl.signal,msg=>toast(msg));
    toast(n?`已为 ${n} 道错题生成类题，展开“类题”查看`:"没有生成出类题，请重试");
  }catch(e){toast(errText(e,"gen"))}
  finally{state.genCtl=null;render()}
}

/* ---------------- export ---------------- */
function exportItems(scope){
  if(scope==="selected")return Store.mistakes.filter(m=>state.selected.has(m.id));
  if(scope==="filtered")return filtered();
  return Store.mistakes.slice();
}
function openExport(){
  const hasSel=state.selected.size>0;
  $("#scopeSel").disabled=!hasSel;$("#scopeSel").closest("label").style.opacity=hasSel?"":".45";
  (hasSel?$("#scopeSel"):$("#scopeFil")).checked=true;
  $("#optGen").disabled=!hasAI();
  updateExportHint();$("#exportStatus").textContent="";$("#exportGo").disabled=false;
  $("#exportOverlay").hidden=false;
}
function updateExportHint(){
  const scope=$("#exportForm").scope.value;const items=exportItems(scope);
  const noSim=items.filter(m=>!(m.similar||[]).length).length;
  $("#exportScopeHint").textContent=`将导出 ${items.length} 道错题`+(noSim?`，其中 ${noSim} 道还没有类题。`:"。");
}
const dateTag=()=>{const d=new Date();return `${d.getFullYear()}${String(d.getMonth()+1).padStart(2,"0")}${String(d.getDate()).padStart(2,"0")}`};

function buildMarkdown(items,o){
  items=groupUnits(items).flat();
  const L=[];const ansEnd=[];
  L.push(`# 错题本`,"",`导出日期：${new Date().toLocaleDateString("zh-CN")} · 共 ${items.length} 题`,"");
  items.forEach((m,i)=>{
    const n=i+1;
    L.push(`## ${n}. ${m.subject}${(m.knowledge_points||[]).length?" · "+m.knowledge_points.join("、"):""}`,"");
    if(m.source||m.student)L.push(`> ${m.student?"学生："+m.student+" · ":""}来源：${m.source||""}${m.no?` 第 ${m.no} 题`:""}${m.error_type?` · 错因：${m.error_type}`:""}`,"");
    if(m.stem&&(!i||items[i-1].group_id!==m.group_id))L.push(`**${m.group_no&&!/^大题/.test(m.group_no)?"第 "+m.group_no+" 题":"大题"}（各小问共用）**`,"",m.stem,"");
    L.push(`**题目**`,"",m.question,"");
    if(o.orig)L.push(`**我的答案**：${m.student_answer||"（空）"}`,"");
    const ans=`**正确答案**：${m.correct_answer}${m.explanation?"\n\n**解析**："+m.explanation:""}`;
    if(o.ans==="inline")L.push(ans,"");else if(o.ans==="end")ansEnd.push(`### ${n}.`,"",ans,"");
    if(o.sim&&(m.similar||[]).length){
      L.push(`**类题**`,"");
      m.similar.forEach((s,j)=>{
        L.push(`${n}.${j+1}　${s.question}`,"");
        const sa=`答案：${s.answer}${s.explanation?"　解析："+s.explanation:""}`;
        if(o.ans==="inline")L.push(`> ${sa}`,"");else if(o.ans==="end")ansEnd.push(`- 类题 ${n}.${j+1}　${sa}`,"");
      });
    }
    L.push("---","");
  });
  if(ansEnd.length)L.push("# 参考答案","",...ansEnd);
  return L.join("\n");
}
async function buildHtml(items,o){
  items=groupUnits(items).flat();
  const imgs={};
  for(const m of items)if(m.image_id&&(o.img||m.figure_box)&&!(m.image_id in imgs))imgs[m.image_id]=await Store.getImage(m.image_id);
  const p=s=>`<p class="t">${mt(s,"mathml")}</p>`;const ansEnd=[];
  const shownFigures=new Map();
  const body=items.map((m,i)=>{
    const n=i+1;
    const ans=`<div class="a"><span class="k">正确答案</span>${p(m.correct_answer)}${m.explanation?`<span class="k">解析</span>${p(m.explanation)}`:""}</div>`;
    if(o.ans==="end")ansEnd.push(`<div class="ae"><h3>${n}.</h3>${ans}${o.sim?(m.similar||[]).map((s,j)=>`<div class="a"><span class="k">类题 ${n}.${j+1}</span>${p(s.answer+(s.explanation?"　"+s.explanation:""))}</div>`).join(""):""}</div>`);
    const sims=o.sim&&(m.similar||[]).length?`<div class="sims"><div class="k">类题</div>${m.similar.map((s,j)=>`<div class="sim"><b>${n}.${j+1}</b>${qWithFig(p(s.question),figureSvg(s.figure,undefined,s.question))}<div class="blank"></div>${o.ans==="inline"?`<div class="sa">答案：${mt(s.answer,"mathml")}${s.explanation?"　"+mt(s.explanation,"mathml"):""}</div>`:""}</div>`).join("")}</div>`:"";
    return `<section class="item"><h2><span class="no">${n}</span>${esc(m.subject)}${(m.knowledge_points||[]).length?`<small>${esc(m.knowledge_points.join("、"))}</small>`:""}</h2>
      ${m.source||m.student?`<div class="src">${m.student?esc(m.student)+" · ":""}${esc(m.source||"")}${m.no?` · 第 ${esc(m.no)} 题`:""}${m.error_type?` · 错因：${esc(m.error_type)}`:""}</div>`:""}
      ${(()=>{let fig=figOf(imgs[m.image_id],m.img_ar,m.figure_box,m.figure,fullQ(m));
        // 兼容旧版整组共享图：相同图只导出一次；不同小问的新图分别保留。
        if(fig&&m.group_id){const seen=shownFigures.get(m.group_id)||new Set();if(seen.has(fig))fig="";else{seen.add(fig);shownFigures.set(m.group_id,seen)}}
        if(!m.stem)return qWithFig(p(m.question),fig);
        const first=!m.group_id||!i||items[i-1].group_id!==m.group_id;
        return (first?`<div class="stem"><span class="k">${m.group_no&&!/^大题/.test(m.group_no)?"第 "+esc(m.group_no)+" 题":"大题"}（各小问共用）</span>${p(m.stem)}</div>`:"")+qWithFig(p(m.question),fig)})()}${o.img&&imgs[m.image_id]?annoHtml(imgs[m.image_id],[{i:0,no:m.no||"",verdict:m.verdict||"wrong",box:m.box,error_box:m.error_box}],"作业原图").replace(/<button type="button" class="hl/g,'<span class="hl').replace(/<\/span><\/button>/g,"</span></span>"):""}
      ${o.orig?`<div class="mine"><span class="k">我的答案</span>${p(m.student_answer||"（空）")}</div>`:""}
      ${o.ans==="inline"?ans:""}${sims}</section>`}).join("");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>错题本 ${dateTag()}</title>
<style>html{background:#fff}body{font-family:"Noto Sans SC","PingFang SC","Microsoft YaHei",sans-serif;color:#1b2530;max-width:780px;margin:0 auto;padding:32px 20px;line-height:1.7;font-size:15px}
h1{font-family:"Noto Serif SC",serif;font-size:28px;margin:0}.meta{color:#5a6775;margin:4px 0 24px;font-size:13px}
.stem{background:#f2f5f7;border-radius:8px;padding:8px 12px;margin:6px 0 10px}.item{border-top:1.5px solid #1b2530;padding:14px 0 18px;break-inside:avoid-page}h2{font-family:"Noto Serif SC",serif;font-size:17px;margin:0 0 4px;display:flex;align-items:baseline;gap:10px}
h2 .no{color:#c42d24;font-size:22px}h2 small{font-family:"Noto Sans SC",sans-serif;font-weight:400;color:#5a6775;font-size:13px}
.src{color:#5a6775;font-size:12.5px;margin-bottom:8px}.t{white-space:pre-wrap;margin:2px 0 8px}.k{display:block;font-size:12px;color:#5a6775;letter-spacing:.05em}
.mine .t{text-decoration:underline wavy #c42d24;text-underline-offset:4px}.a{background:#f2f5f7;border-radius:6px;padding:8px 12px;margin:6px 0}
img{max-width:100%;border:1px solid #d3dbe3;border-radius:6px;margin:6px 0}
.anno{position:relative;display:block;line-height:0;margin:6px 0;max-width:640px}.anno img{display:block;width:100%;margin:0}
.anno .qarea{position:absolute;border:1.5px dashed rgba(224,38,27,.55);border-radius:4px}
.anno .hl{position:absolute;border:2.5px solid #e0261b;background:rgba(224,38,27,.16);border-radius:4px}.anno .hl.part{border-color:#e08a00;background:rgba(224,138,0,.16)}
.anno .tag{position:absolute;left:-2px;bottom:100%;margin-bottom:2px;font:600 12px/1.45 sans-serif;background:#e0261b;color:#fff;padding:0 6px;border-radius:4px;white-space:nowrap}
.anno .hl.low .tag{bottom:auto;top:100%;margin:2px 0 0}
@media print{.anno{-webkit-print-color-adjust:exact;print-color-adjust:exact}}
.qfig-wrap{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:14px;align-items:start}.qfig{width:220px}
.figcrop{position:relative;display:block;width:100%;overflow:hidden;border:1px solid #d3dbe3;border-radius:6px;background:#fff}.figcrop img{position:absolute;max-width:none;border:0;margin:0;border-radius:0}
math{font-size:1.12em}math[display="block"]{margin:.4em 0}
.figsvg{display:block;width:100%;height:auto}.figsvg .ln,.figsvg .poly{stroke:#1b2530;stroke-width:1.6;fill:none}.figsvg .dash{stroke-dasharray:5 4}
.figsvg .shade{fill:rgba(196,45,36,.16);stroke:none}.figsvg .ra{fill:none;stroke:#1b2530;stroke-width:1.2}.figsvg .pt{fill:#1b2530}
.figsvg .lb{font:italic 14px "Times New Roman",serif;fill:#1b2530;text-anchor:middle}
@media (max-width:560px){.qfig-wrap{grid-template-columns:1fr}.qfig{width:min(220px,100%)}}.sims{margin-top:10px;padding-left:12px;border-left:2px solid #c42d24}
.sim{margin:8px 0}.sim b{color:#c42d24;font-family:monospace}.blank{height:48px;border-bottom:1px dashed #c8d0d8;margin-bottom:6px}.sa{font-size:13.5px;color:#27744a}
.answers{page-break-before:always;break-before:page;margin-top:40px}.answers h1{font-size:22px;margin-bottom:12px}.ae h3{margin:12px 0 4px;color:#c42d24}
@media print{body{padding:0}}</style></head><body>
<h1>错题本</h1><div class="meta">导出日期 ${new Date().toLocaleDateString("zh-CN")} · 共 ${items.length} 题 · 用浏览器打开后按 Ctrl/⌘ + P 可打印或存为 PDF</div>
${body}${ansEnd.length?`<div class="answers"><h1>参考答案</h1>${ansEnd.join("")}</div>`:""}</body></html>`;
}
async function runExport(ev){
  ev.preventDefault();
  const fm=$("#exportForm");
  const o={scope:fm.scope.value,fmt:fm.fmt.value,ans:fm.ans.value,sim:$("#optSim").checked,gen:$("#optGen").checked&&hasAI(),genN:Number($("#optGenN").value)||2,img:$("#optImg").checked&&fm.fmt.value==="html",orig:$("#optOrig").checked};
  let items=exportItems(o.scope);
  const st=$("#exportStatus");
  if(!items.length){st.textContent="没有可导出的错题。";return}
  $("#exportGo").disabled=true;
  try{
    if(o.sim&&o.gen){
      const need=items.filter(m=>!(m.similar||[]).length).map(m=>m.id);
      if(need.length){
        state.genCtl=new AbortController();
        try{await genSimilar(need,o.genN,state.genCtl.signal,msg=>{st.textContent=msg})}
        catch(e){st.textContent=errText(e,"gen")+" 将不带新类题继续导出。"}
        finally{state.genCtl=null}
        const ids=new Set(items.map(m=>m.id));items=Store.mistakes.filter(m=>ids.has(m.id));
      }
    }
    st.textContent="正在整理文件…";
    const name=`错题本_${dateTag()}.${o.fmt}`;
    const data=o.fmt==="md"?buildMarkdown(items,o):await buildHtml(items,o);
    downloadFile(name,data);st.textContent="";$("#exportOverlay").hidden=true;
  }finally{$("#exportGo").disabled=false}
}
