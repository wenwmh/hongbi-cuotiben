/* 视图切换、事件绑定、登录、AI 接口设置、账号、管理员、启动（最后加载） */
"use strict";
/* ---------------- view / render ---------------- */
function go(v){v=v==="fix"?"book":v;state.view=v;try{if(location.hash!=="#"+v)history.replaceState(null,"","#"+v)}catch(e){}render();window.scrollTo(0,0);if(v==="settings"&&me&&me.is_admin)loadAdmin()}
function render(){
  $$(".tab").forEach(t=>t.setAttribute("aria-selected",String(t.dataset.view===state.view)));
  // 手机上标签栏横向滚动时，让选中的标签露出来；刚启动时顶栏可能还没排好，过一会儿再对一次
  const showTab=()=>{const at=$(".tab[aria-selected='true']"),bar=$(".tabs");if(at&&bar&&bar.scrollWidth>bar.clientWidth)bar.scrollLeft=Math.max(0,at.offsetLeft-(bar.clientWidth-at.offsetWidth)/2)};
  showTab();setTimeout(showTab,60);
  $("#view-grade").hidden=state.view!=="grade";$("#view-book").hidden=state.view!=="book";$("#view-class").hidden=state.view!=="class";
  $("#view-settings").hidden=state.view!=="settings";$("#view-hw").hidden=state.view!=="hw";
  $("#view-exam").hidden=state.view!=="exam";
  if(me)$("#userBox").innerHTML=`<button class="userbtn" data-goto="settings" title="账号与设置">${esc(me.username)}</button>`;
  renderSetupNotice();
  if(!state.grading){const no=!hasAI();$("#gradeBtn").disabled=no;
    if(no)setStatus("还没有可用的 AI 接口。请先到「设置」里添加一个。",true);else if(/还没有可用的 AI 接口/.test($("#gradeStatus").textContent))setStatus("")}
  if(state.view==="settings")renderSettings();
  if(!state.grading&&!$("#results").children.length)renderResults();
  renderBook();
  if(state.view==="class")renderClass();
  if(state.view==="hw"){if(!hw.loaded)hwLoad();else renderHw()}
  if(state.view==="exam")renderExam();
}

function renderSetupNotice(){
  const box=$('#setupNotice');if(!box)return;
  const p=provById(provFor(state.view==='class'?'class':'grade'));let title='',message='',retry=false;
  if(me&&['grade','exam','hw','class'].includes(state.view)){
    if(providersLoadError){title='暂时没有读到接口配置';message='请确认启动窗口还开着，再点“重新检查”。已有配置不会被删除。';retry=true}
    else if(!p){title='开始批改前，还需要完成一次配置';message='请由负责配置的人先添加批改接口。配好以后，老师直接上传作业或试卷即可。'}
    else if(!p.vision){title='当前批改模型只能处理文字';message='批改照片和试卷需要支持图片的模型，请到设置中更换批改模型。'}
  }
  box.hidden=!title;
  box.innerHTML=title?`<div><strong>${esc(title)}</strong><p>${esc(message)}</p></div><button class="btn small" ${retry?'data-retry-providers':'data-goto="settings"'}>${retry?'重新检查':'去设置'}</button>`:'';
}

/* ---------------- events ---------------- */
$$(".tab").forEach(t=>t.addEventListener("click",()=>go(t.dataset.view)));
window.addEventListener("hashchange",()=>{const h=location.hash.slice(1);if(h==="fix"){go("book");return}if(["grade","exam","hw","book","class","fix","settings"].includes(h)){state.view=h;render()}});
const fi=$("#fileInput");fi.addEventListener("change",()=>{addFiles(fi.files);fi.value=""});
const drop=$("#drop");
["dragenter","dragover"].forEach(e=>drop.addEventListener(e,ev=>{ev.preventDefault();drop.classList.add("over")}));
["dragleave","drop"].forEach(e=>drop.addEventListener(e,ev=>{ev.preventDefault();drop.classList.remove("over")}));
drop.addEventListener("drop",ev=>{if(ev.dataTransfer&&ev.dataTransfer.files)addFiles(ev.dataTransfer.files)});
document.addEventListener("paste",ev=>{
  const files=[...((ev.clipboardData&&ev.clipboardData.files)||[])];
  if(files.length&&state.view==="grade"){ev.preventDefault();addFiles(files);toast("已添加粘贴的图片")}
});
$("#thumbs").addEventListener("click",ev=>{const b=ev.target.closest("[data-rm]");if(!b)return;state.files=state.files.filter(f=>f.id!==b.dataset.rm);renderThumbs()});
$("#gradeBtn").addEventListener("click",()=>runGrade(false));
$("#stopBtn").addEventListener("click",()=>state.gradeCtl&&state.gradeCtl.abort());

$("#results").addEventListener("click",async ev=>{
  const jump=ev.target.closest("[data-jump]");
  if(jump){const li=$("#q-"+jump.dataset.jump);if(li){li.scrollIntoView({behavior:"smooth",block:"center"});li.animate([{background:"var(--red-soft)"},{background:"transparent"}],{duration:1600})}return}
  if(ev.target.closest("[data-retry]")){runGrade(true);return}
  const loc=ev.target.closest("[data-loc]");
  if(loc){flashMark($("#results"),loc.dataset.loc);return}
  const r=state.result;if(!r)return;
  const a=ev.target.closest("[data-add]"),u=ev.target.closest("[data-unadd]");
  if(a){a.disabled=true;const q=r.questions[Number(a.dataset.add)];if(await addToBook(q,r,false))toast("已加入错题本");renderResults()}
  if(u){const q=r.questions[Number(u.dataset.unadd)];if(q&&q._mid){try{await Store.remove(q._mid);q._mid=null;toast("已从错题本移出")}catch(e){toast("没能移出，请重试")}renderResults()}}
});

const body=$("#bookBody");
let searchT,searchComposing=false;
function bookInputChanged(t,delay=true){
  clearTimeout(searchT);bookSearchReset();bookLocal.limit=40;if(t.id==="faiq")bookSearch.query=t.value;else state.filters.q=t.value;
  if(!searchComposing){if(delay)searchT=setTimeout(renderBook,60);else renderBook()}
}
body.addEventListener("compositionstart",ev=>{if(["fq","faiq"].includes(ev.target.id)){searchComposing=true;clearTimeout(searchT);bookSearchReset()}});
body.addEventListener("compositionend",ev=>{if(["fq","faiq"].includes(ev.target.id)){searchComposing=false;bookInputChanged(ev.target)}});
body.addEventListener("input",ev=>{
  if(["fq","faiq"].includes(ev.target.id))bookInputChanged(ev.target);
});
body.addEventListener("keydown",ev=>{
  if(["fq","faiq"].includes(ev.target.id)&&ev.key==="Enter"&&!ev.isComposing&&!searchComposing){
    ev.preventDefault();bookInputChanged(ev.target,false);if(ev.target.id==="faiq")bookSearchStart();
  }
});
function bookChange(ev){
  const t=ev.target;
  if(["fsub","fst","fstu"].includes(t.id))bookLocal.limit=40;
  if(t.dataset?.bookSelectUnit){const u=groupUnits(filtered()).find(u=>u.some(m=>m.id===t.dataset.bookSelectUnit))||[];u.forEach(m=>t.checked?state.selected.add(m.id):state.selected.delete(m.id));renderBook();return}
  if(t.id==="fsub"){state.filters.subject=t.value;renderBook()}
  else if(t.id==="fst"){state.filters.status=t.value;renderBook()}
  else if(t.id==="fstu"){state.filters.student=t.value;renderBook()}
  else if(t.id==="selAll"){filtered().forEach(m=>t.checked?state.selected.add(m.id):state.selected.delete(m.id));renderBook()}
  else if(t.classList.contains("sel")){const id=t.closest("[data-id]").dataset.id;t.checked?state.selected.add(id):state.selected.delete(id);renderBook()}
 }
body.addEventListener("change",bookChange);
$("#bookDetailOverlay").addEventListener("change",bookChange);

async function bookClick(ev){
  const t=ev.target;
  const nav=t.closest('[data-book-nav]');if(nav){bookNavigate(nav.dataset.bookNav);return}
  const source=t.closest('[data-book-source]');if(source){bookNavigate('source',source.dataset.bookSource);return}
  const collection=t.closest('[data-book-collection]');if(collection){bookNavigate('collection',collection.dataset.bookCollection);return}
  const open=t.closest('[data-book-open]');if(open){bookDetailOpen(open.dataset.bookOpen);return}
  if(t.closest('[data-book-detail-close]')){bookDetailClose();return}
  const step=t.closest('[data-book-step]');if(step){bookDetailStep(Number(step.dataset.bookStep));return}
  if(t.closest('[data-book-collection-close]')){bookCollectionClose();return}
  const manage=t.closest('[data-book-manage-collection]');if(manage){bookCollectionOpen('rename',[],manage.dataset.bookManageCollection);return}
  if(t.closest('[data-book-new-collection]')){bookCollectionOpen('create',bookView.collectionMode==='pick'?bookView.collectionIds.slice():[]);return}
  if(t.closest('#bookCollectionSave')){await bookCollectionSave();return}
  const deletion=t.closest('[data-book-delete-collection]');if(deletion){
    if(!deletion.dataset.armed){deletion.dataset.armed='1';deletion.textContent='确认删除专题（保留题目）';return}
    if(bookView.collectionBusy)return;const owner=me?.id;bookView.collectionBusy=true;deletion.disabled=true;
    try{await Store.removeCollection(bookView.collectionId);if(me?.id===owner){bookCollectionClose();toast('专题已删除，题目仍然保留')}}catch(e){if(me?.id===owner)$('#bookCollectionStatus').textContent=e.message}finally{if(me?.id===owner)bookView.collectionBusy=false}return;
  }
  const favorite=t.closest('[data-book-favorite]');if(favorite){
    const m=Store.mistakes.find(m=>m.id===favorite.dataset.bookFavorite);if(!m)return;
    const items=bookDetailUnit(m),on=!items.every(m=>m.book_favorite);favorite.disabled=true;
    try{await Store.organize(items.map(m=>m.id),{favorite:on});toast(on?'已收藏':'已取消收藏')}catch(e){toast(e.message);favorite.disabled=false}return;
  }
  const add=t.closest('[data-book-add]');if(add){const m=Store.mistakes.find(m=>m.id===add.dataset.bookAdd);if(m)bookCollectionOpen('pick',bookDetailUnit(m).map(m=>m.id));return}
  if(t.closest('[data-book-add-selected]')){bookCollectionOpen('pick',[...state.selected]);return}
  if(t.closest('[data-book-favorite-selected]')){try{await Store.organize([...state.selected],{favorite:true});toast('所选题目已收藏')}catch(e){toast(e.message)}return}
  if(t.closest('[data-book-clear-selected]')){state.selected.clear();renderBook();return}

  if(t.closest("#bookModeLocal")||t.closest("#bookModeAI")){clearTimeout(searchT);bookSearchReset();bookLocal.limit=40;bookSearch.mode=t.closest("#bookModeAI")?"ai":"local";if(bookSearch.mode==="ai")bookLocalStop();renderBook();$(bookSearch.mode==="ai"?"#faiq":"#fq").focus();return}
  if(t.closest("#bookSearchGo")){clearTimeout(searchT);bookSearch.query=$("#faiq").value;bookSearchStart();return}
  if(t.closest("#bookSearchStop")){bookSearchReset();renderBook();toast("已停止查找；已发出的请求可能仍产生用量。");return}
  if(t.closest("#bookSearchBack")){bookSearchReset();renderBook();return}
  if(t.closest("#bookLocalStop")){bookLocal.paused=true;bookLocalStop();bookLocal.message="图片处理已暂停，已保存的内容仍可搜索。";renderBook();return}
  if(t.closest("#bookLocalRetry")){bookLocalStart();return}
  if(t.closest("#bookLocalMore")){bookLocal.limit+=40;renderBook();return}
  const goB=t.closest("[data-go]");if(goB){go(goB.dataset.go);return}
  const kp=t.closest("[data-kp]");if(kp){state.filters.kp=state.filters.kp===kp.dataset.kp?"":kp.dataset.kp;renderBook();return}
  if(t.closest("#openExport")){openExport();return}
  if(t.closest("#genSel")){genFromUI([...state.selected]);return}
  if(t.closest("#genStop")){state.genCtl&&state.genCtl.abort();return}
  const b=t.closest("[data-act]");if(!b)return;
  const id=b.closest("[data-id]").dataset.id;const m=Store.mistakes.find(x=>x.id===id);if(!m)return;
  const act=b.dataset.act;
  if(act==="img"){
    $("#imgHolder").innerHTML='<p class="hint">正在加载…</p>';$("#imgCaption").textContent=(m.source||"作业原图")+(m.no?` · 第 ${m.no} 题`:"");$("#imgOverlay").hidden=false;
    const src=Store.imageUrl(m.image_id);
    const im=new Image();
    im.onerror=()=>{$("#imgHolder").innerHTML='<p class="hint">原图没找到。</p>'};
    im.onload=()=>{
      $("#imgHolder").innerHTML=annoHtml(src,[{i:0,no:m.no||"",verdict:m.verdict||"wrong",box:m.box,error_box:m.error_box}],"作业原图")+
        (m.box||m.error_box?`<p class="hint" style="line-height:1.5;margin:8px 0 0">红框是这道题出错的地方。</p>`:"");
      setTimeout(()=>flashMark($("#imgHolder"),0),60);
    };
    im.src=src;
  }else if(act==="gen"){genFromUI([id])}
  else if(act==="fig"){
    if(!state.figBusy)state.figBusy=new Set();
    state.figBusy.add(id);renderBook();
    try{const p=await drawFigureFor(m);toast(p.figure_box?"已从原图截出配图":"已画好配图")}
    catch(e){toast(errText(e,"gen"))}
    finally{state.figBusy.delete(id);renderBook()}
  }
  else if(act==="fix"){toggleBookFix(id)}
  else if(act==="master"){try{await Store.update(id,{mastered:!m.mastered});toast(m.mastered?"已标记为待攻克":"已标记为掌握")}catch(e){toast("没能保存，请重试")}}
  else if(act==="del"){
    if(b.dataset.armed){
      try{await Store.remove(id);state.selected.delete(id);toast("已删除")}catch(e){toast("没能删除，请重试")}
    }else{b.dataset.armed="1";b.textContent="确认删除？";b.classList.add("red");setTimeout(()=>{if(b.isConnected){delete b.dataset.armed;b.textContent="删除";b.classList.remove("red")}},3500)}
  }
 }
body.addEventListener("click",bookClick);
$("#bookDetailOverlay").addEventListener("click",bookClick);
$("#bookCollectionOverlay").addEventListener("click",bookClick);
$("#bookCollectionOverlay").addEventListener("keydown",ev=>{if(ev.key==="Enter"&&ev.target.id==="bookCollectionName"){ev.preventDefault();bookCollectionSave()}});
$("#bookCollectionOverlay").addEventListener("change",async ev=>{
 const input=ev.target;if(!input.matches('[data-book-collection-toggle]')||bookView.collectionBusy)return;
 const owner=me?.id,ids=bookView.collectionIds.slice(),mode=bookView.collectionMode;bookView.collectionBusy=true;input.disabled=true;
 try{await Store.organize(ids,{[input.checked?'add_collection':'remove_collection']:input.dataset.bookCollectionToggle});if(me?.id===owner&&bookView.collectionMode===mode){bookView.collectionBusy=false;bookCollectionRender();$('#bookCollectionStatus').textContent='已保存'}}
 catch(e){if(me?.id===owner){input.checked=!input.checked;$('#bookCollectionStatus').textContent=e.message}}
 finally{if(me?.id===owner){bookView.collectionBusy=false;input.disabled=false}}
});


$$(".overlay").forEach(o=>o.addEventListener("click",ev=>{if(ev.target===o||ev.target.closest("[data-close]")){if(o.id==='bookDetailOverlay')bookDetailClose();else if(o.id==='bookCollectionOverlay')bookCollectionClose();else o.hidden=true}}));
document.addEventListener("keydown",ev=>{
 const overlays=$$(".overlay").filter(o=>!o.hidden),other=overlays.filter(o=>!['bookDetailOverlay','bookCollectionOverlay'].includes(o.id));
 const top=other.at(-1)||(!$('#bookCollectionOverlay').hidden?$('#bookCollectionOverlay'):!$('#bookDetailOverlay').hidden?$('#bookDetailOverlay'):null);
 if(ev.key==='Escape'&&top){ev.preventDefault();if(top.id==='bookCollectionOverlay')bookCollectionClose();else if(top.id==='bookDetailOverlay')bookDetailClose();else top.hidden=true}
 if(ev.key==='Tab'&&top){const controls=[...top.querySelectorAll('button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),summary,[tabindex="0"]')].filter(el=>el.getClientRects().length);if(!controls.length)return;const first=controls[0],last=controls.at(-1);if(ev.shiftKey&&(document.activeElement===first||!top.contains(document.activeElement))){ev.preventDefault();last.focus()}else if(!ev.shiftKey&&(document.activeElement===last||!top.contains(document.activeElement))){ev.preventDefault();first.focus()}}
});
document.addEventListener("keydown",ev=>{
  if((ev.metaKey||ev.ctrlKey)&&ev.key.toLowerCase()==="k"&&me){ev.preventDefault();bookSearchReset();bookSearch.mode="local";bookDetailClose(false);bookCollectionClose(false);bookView.scope={kind:"home",id:""};go("book");$("#fq").focus()}
});
$("#exportForm").addEventListener("change",ev=>{if(ev.target.name==="scope")updateExportHint()});
$("#exportForm").addEventListener("submit",runExport);
$("#copyBtn").addEventListener("click",()=>{
  const ta=$("#textOut");
  const fallback=()=>{ta.focus();ta.select();toast("已选中全部内容，按 Ctrl/⌘ + C 复制")};
  try{navigator.clipboard.writeText(ta.value).then(()=>toast("已复制"),fallback)}catch(e){fallback()}
});

/* ---------------- boot ---------------- */
/* ---------------- 登录 ---------------- */
function syncAuthMode(){
  const reg=$("#amReg").checked;
  $("#auPass2Wrap").hidden=!reg;
  $("#authGo").textContent=reg?"注册并登录":"登录";
  $("#auPass").setAttribute("autocomplete",reg?"new-password":"current-password");
  $("#authHint").textContent=authInfo.firstUser?"欢迎！先注册一个账号，第一个注册的账号会成为管理员。":(reg?"注册后，错题保存在服务器上，换电脑、换手机都能看到。":"登录后，错题保存在服务器上，换电脑、换手机都能看到。");
}
function showAuth(msg){
  clearTimeout(searchT);searchComposing=false;bookSearchReset(true);bookLocalReset();bookViewReset();fixReset();
  document.body.classList.add("guest");
  $("#authView").hidden=false;
  $$(".overlay").forEach(o=>o.hidden=true);
  const canReg=authInfo.allowRegister!==false;
  $("#amRegWrap").hidden=!canReg;
  if(authInfo.firstUser)$("#amReg").checked=true;else if(!canReg)$("#amLogin").checked=true;
  syncAuthMode();
  $("#authErr").textContent=msg||"";
  setTimeout(()=>{try{$("#auUser").focus()}catch(e){}},50);
}
$("#authSeg").addEventListener("change",()=>{syncAuthMode();$("#authErr").textContent=""});
$("#authForm").addEventListener("submit",async ev=>{
  ev.preventDefault();
  const reg=$("#amReg").checked;const u=$("#auUser").value.trim(),p=$("#auPass").value;
  const err=t=>{$("#authErr").textContent=t};
  if(!u||!p){err("请填写用户名和密码。");return}
  if(reg&&p.length<6){err("密码至少 6 位。");return}
  if(reg&&p!==$("#auPass2").value){err("两次输入的密码不一样。");return}
  const btn=$("#authGo");btn.disabled=true;err("");
  try{
    const j=await api("POST",reg?"/api/register":"/api/login",{username:u,password:p});
    $("#auPass").value="";$("#auPass2").value="";
    await enterApp(j.user);
  }catch(e){err(e.message||"登录失败，请重试。")}
  finally{btn.disabled=false}
});

/* ---------------- AI 接口设置 ---------------- */
const PRESETS={
  custom:{name:"",type:"openai",base:"",model:"",vision:true},
  openai:{name:"OpenAI",type:"openai",base:"https://api.openai.com/v1",model:"gpt-4o",vision:true},
  claude:{name:"Claude",type:"anthropic",base:"https://api.anthropic.com",model:"claude-sonnet-5-5",vision:true},
  deepseek:{name:"DeepSeek",type:"openai",base:"https://api.deepseek.com",model:"deepseek-flash",vision:true},
  qwen:{name:"通义千问",type:"openai",base:"https://dashscope.aliyuncs.com/compatible-mode/v1",model:"qwen-vl-max",vision:true},
  zhipu:{name:"智谱 GLM",type:"openai",base:"https://open.bigmodel.cn/api/paas/v4",model:"glm-4v-plus",vision:true},
  kimi:{name:"Kimi",type:"openai",base:"https://api.moonshot.cn/v1",model:"",vision:false},
  doubao:{name:"豆包",type:"openai",base:"https://ark.cn-beijing.volces.com/api/v3",model:"",vision:true},
  silicon:{name:"硅基流动",type:"openai",base:"https://api.siliconflow.cn/v1",model:"Qwen/Qwen2.5-VL-72B-Instruct",vision:true},
  openrouter:{name:"OpenRouter",type:"openai",base:"https://openrouter.ai/api/v1",model:"",vision:true},
};
let editingProv=null,providersLoadError='';
async function loadProviders(){
  try{providers=(await api("GET","/api/providers")).providers||[];providersLoadError=''}catch(e){providers=[];providersLoadError=e.message||'暂时无法读取配置'}
  fillProvSelects();
}
function fillProvSelects(){
  setTimeout(syncEffort,0);
  $$(".prov-select").forEach(sel=>{
    const role=sel.dataset.role,auto=sel.dataset.auto==="1";
    const cur=auto?((me&&me.prefs&&me.prefs[role+"Provider"])||""):provFor(role);
    const opts=providers.map(p=>`<option value="${esc(p.id)}">${esc(p.name)} · ${esc(p.model)}${p.vision?"":"（仅文字）"}</option>`).join("");
    sel.innerHTML=(auto?`<option value="">自动选择</option>`:"")+(opts||(auto?"":`<option value="">还没有 AI 接口</option>`));
    sel.value=cur;if(sel.value!==cur)sel.value=auto?"":(providers[0]?providers[0].id:"");
  });
}
async function savePref(patch){
  try{const j=await api("PUT","/api/prefs",patch);me.prefs=j.prefs}catch(e){toast(e.message)}
  fillProvSelects();render();
}
document.addEventListener("change",ev=>{
  const sel=ev.target.closest(".prov-select");
  if(sel){savePref({[sel.dataset.role+"Provider"]:sel.value});return}
  if(ev.target.id==="prefReviewHandwriting")savePref({reviewHandwriting:ev.target.checked});
  if(ev.target.id==="prefConc")savePref({concurrency:Number(ev.target.value)});
  if(ev.target.id==="prefHideAns")savePref({hideAnswers:ev.target.checked}).then(renderResults); // 批改结果不随 render() 重画，这里单独刷新
  if(ev.target.id==="allowReg")api("PUT","/api/admin/settings",{allowRegister:ev.target.checked}).then(()=>toast(ev.target.checked?"已允许注册":"已关闭注册")).catch(e=>toast(e.message));
});
function renderSettings(){
  if(!me)return;
  const list=$("#provList");
  list.innerHTML=providers.length?providers.map(p=>`<div class="prov" data-pid="${esc(p.id)}">
      <div style="min-width:0"><div class="prov-name"><b>${esc(p.name)}</b>${p.vision?'<span class="chip ok">识图</span>':'<span class="chip">仅文字</span>'}${p.think_kind&&p.think_kind!=="none"?'<span class="chip">可调思考强度</span>':""}
        ${p.mine&&p.shared?'<span class="chip">已共享给所有账号</span>':""}${!p.mine?`<span class="chip">${esc(p.owner||"管理员")} 共享</span>`:""}</div>
        <div class="hint">${esc(p.model)}${p.mine?` · ${esc(p.base_url)} · Key ${esc(p.key_hint)}`:""}</div>
        <div class="hint prov-test" id="pt-${esc(p.id)}"></div></div>
      <div class="m-actions"><button class="btn small" data-pact="test">测试</button>${p.mine?`<button class="btn small" data-pact="edit">编辑</button><button class="btn small" data-pact="del">删除</button>`:""}</div>
    </div>`).join("")
    :`<div class="empty" style="padding:20px 0"><p>还没有 AI 接口。点右上角“添加接口”，填上服务商给的地址、API Key 和模型名称。</p></div>`;
  fillProvSelects();
  $("#prefConc").value=String((me.prefs&&me.prefs.concurrency)||3);
  $("#prefHideAns").checked=!!(me.prefs&&me.prefs.hideAnswers);
  $("#prefReviewHandwriting").checked=!(me.prefs&&me.prefs.reviewHandwriting===false);
  $("#meName").textContent=me.username;$("#meAdmin").textContent=me.is_admin?"（管理员）":"";
  $("#adminSec").hidden=!me.is_admin;
}
function openProvDialog(p){
  editingProv=p||null;
  $("#provTitle").textContent=p?"编辑 AI 接口":"添加 AI 接口";
  $("#pvPreset").value="custom";$("#pvPreset").closest(".field").hidden=!!p;
  $("#pvName").value=p?p.name:"";$("#pvType").value=p?p.type:"openai";
  $("#pvBase").value=p?p.base_url:"";$("#pvKey").value="";
  $("#pvKey").placeholder=p?`不修改请留空（当前 ${p.key_hint}）`:"sk-…";
  $("#pvModel").value=p?p.model:"";$("#pvModel").placeholder="";$("#pvModelHint").textContent="以服务商控制台里的模型名为准。";
  $("#pvVision").checked=p?p.vision:true;$("#pvMax").value=p&&p.max_tokens?p.max_tokens:"";
  $("#pvSharedWrap").hidden=!me.is_admin;$("#pvShared").checked=!!(p&&p.shared);
  $("#pvStatus").textContent="";$("#pvStatus").classList.remove("err");$("#pvSave").disabled=false;
  $("#provOverlay").hidden=false;setTimeout(()=>$(p?"#pvName":"#pvPreset").focus(),30);
}
$("#pvPreset").addEventListener("change",ev=>{
  const x=PRESETS[ev.target.value]||PRESETS.custom;
  $("#pvName").value=x.name;$("#pvType").value=x.type;$("#pvBase").value=x.base;$("#pvVision").checked=x.vision;
  $("#pvModel").value="";$("#pvModel").placeholder=x.model?"例如 "+x.model:"";
  $("#pvModelHint").textContent=ev.target.value==="doubao"?"豆包填控制台里的模型名或推理接入点 ID（ep- 开头）。":ev.target.value==="deepseek"?"DeepSeek 填 deepseek-flash，能看图片，可以直接批改作业照片，也能生成类题。":"以服务商控制台里的模型名为准，批改照片要选带视觉/识图能力的模型。";
});
$("#provForm").addEventListener("submit",async ev=>{
  ev.preventDefault();
  const st=$("#pvStatus");const setSt=(t,bad)=>{st.textContent=t;st.classList.toggle("err",!!bad)};
  const body={name:$("#pvName").value.trim(),type:$("#pvType").value,base_url:$("#pvBase").value.trim(),api_key:$("#pvKey").value.trim(),
    model:$("#pvModel").value.trim(),vision:$("#pvVision").checked,max_tokens:$("#pvMax").value?Number($("#pvMax").value):null,shared:$("#pvShared").checked};
  if(!body.name){setSt("请填写名称。",true);return}
  if(!body.base_url){setSt("请填写接口地址。",true);return}
  if(!editingProv&&!body.api_key){setSt("请填写 API Key。",true);return}
  if(!body.model){setSt("请填写模型名称。",true);return}
  $("#pvSave").disabled=true;setSt("正在保存…");
  try{
    const j=editingProv?await api("PUT","/api/providers/"+encodeURIComponent(editingProv.id),body):await api("POST","/api/providers",body);
    const id=j.provider.id;
    await loadProviders();
    if(!me.prefs)me.prefs={};
    setSt("已保存，正在测试连接…");
    try{
      const t=await api("POST","/api/providers/"+encodeURIComponent(id)+"/test");
      setSt(`连接成功（${(t.ms/1000).toFixed(1)} 秒）。`);
      setTimeout(()=>{$("#provOverlay").hidden=true},900);
    }catch(e){setSt("已保存，但测试没通过："+e.message,true);editingProv=provById(id)||null;$("#provTitle").textContent="编辑 AI 接口";$("#pvPreset").closest(".field").hidden=true;$("#pvKey").value="";$("#pvKey").placeholder="不修改请留空"}
    render();
  }catch(e){setSt(e.message,true)}
  finally{$("#pvSave").disabled=false}
});
$("#provAdd").addEventListener("click",()=>openProvDialog(null));
$("#provList").addEventListener("click",async ev=>{
  const b=ev.target.closest("[data-pact]");if(!b)return;
  const id=b.closest("[data-pid]").dataset.pid;const p=provById(id);if(!p)return;
  const out=$("#pt-"+CSS.escape(id));
  if(b.dataset.pact==="test"){
    b.disabled=true;out.className="hint prov-test";out.textContent="正在测试…";
    try{const t=await api("POST","/api/providers/"+encodeURIComponent(id)+"/test");out.className="hint prov-test ok";out.textContent=`连接正常，${(t.ms/1000).toFixed(1)} 秒响应。`}
    catch(e){out.className="hint prov-test bad";out.textContent=e.message}
    finally{b.disabled=false}
  }else if(b.dataset.pact==="edit")openProvDialog(p);
  else if(b.dataset.pact==="del"){
    if(!b.dataset.armed){b.dataset.armed="1";b.textContent="确认删除？";b.classList.add("red");setTimeout(()=>{if(b.isConnected){delete b.dataset.armed;b.textContent="删除";b.classList.remove("red")}},3500);return}
    try{await api("DELETE","/api/providers/"+encodeURIComponent(id));await loadProviders();toast("已删除接口");render()}catch(e){toast(e.message)}
  }
});

/* ---------------- 账号 ---------------- */
$("#pwForm").addEventListener("submit",async ev=>{
  ev.preventDefault();const st=$("#pwStatus");
  try{await api("POST","/api/password",{old:$("#pwOld").value,password:$("#pwNew").value});$("#pwOld").value="";$("#pwNew").value="";st.classList.remove("err");st.textContent="密码已修改，其他设备需要重新登录。"}
  catch(e){st.classList.add("err");st.textContent=e.message}
});
$("#logoutBtn").addEventListener("click",async()=>{try{await api("POST","/api/logout",{})}catch(e){}location.hash="";location.reload()});
document.addEventListener("click",ev=>{const g=ev.target.closest("[data-goto]");if(g)go(g.dataset.goto)});
document.addEventListener('click',async ev=>{
  const b=ev.target.closest('[data-retry-providers]');if(!b||b.disabled)return;
  b.disabled=true;b.textContent='正在检查…';await loadProviders();render();
});

/* ---------------- 管理员 ---------------- */
async function loadAdmin(){
  const box=$("#userTable");
  try{
    const j=await api("GET","/api/admin/users");
    $("#allowReg").checked=!!j.allowRegister;
    box.innerHTML=`<div class="matrix-wrap"><table class="matrix"><thead><tr><th>用户名</th><th>注册日期</th><th>错题</th><th>接口</th><th>AI 调用</th><th>操作</th></tr></thead><tbody>
      ${j.users.map(u=>`<tr data-uid="${esc(u.id)}"><td>${esc(u.username)}${u.is_admin?' <span class="chip">管理员</span>':""}${u.disabled?' <span class="chip bad">已停用</span>':""}</td>
        <td>${esc(new Date(u.created_at).toLocaleDateString("zh-CN"))}</td><td>${u.mistakes}</td><td>${u.providers}</td><td>${u.calls}</td>
        <td class="uops">${u.is_admin?"":`<button class="btn small" data-uact="pw">重置密码</button> <button class="btn small" data-uact="dis" data-dis="${u.disabled?0:1}">${u.disabled?"恢复":"停用"}</button>`}</td></tr>`).join("")}
      </tbody></table></div>`;
  }catch(e){box.textContent=e.message}
}
$("#userTable").addEventListener("click",async ev=>{
  const b=ev.target.closest("[data-uact]");if(!b)return;
  const uid=b.closest("[data-uid]").dataset.uid;const cell=b.closest(".uops");
  if(b.dataset.uact==="pw"){
    cell.innerHTML=`<input type="text" id="rp-${esc(uid)}" placeholder="新密码，至少 6 位" style="width:11em;padding:4px 8px"> <button class="btn small" data-uact="pwgo">确定</button>`;
    cell.querySelector("input").focus();
  }else if(b.dataset.uact==="pwgo"){
    const v=cell.querySelector("input").value;
    try{await api("POST","/api/admin/users/"+encodeURIComponent(uid)+"/password",{password:v});toast("密码已重置");loadAdmin()}catch(e){toast(e.message)}
  }else if(b.dataset.uact==="dis"){
    try{await api("POST","/api/admin/users/"+encodeURIComponent(uid)+"/disable",{disabled:b.dataset.dis==="1"});loadAdmin()}catch(e){toast(e.message)}
  }
});

/* ---------------- 启动 ---------------- */
async function enterApp(u){
  if(u.role==="student"){location.href="/student";return} // 学生账号走学生端
  clearTimeout(searchT);searchComposing=false;bookSearchReset(true);bookLocalReset();bookViewReset();fixReset();
  Store.mistakes=[];Store.collections=[];Store.collectionsError="";Store.loaded=false;Store.error=null;state.selected.clear();
  me=u;
  document.body.classList.remove("guest");$("#authView").hidden=true;
  await loadProviders();
  await examRestore(u.id);
  if(cls.owner!==u.id)classReset(u.id);
  render();renderClass();
  if(state.view==="settings"&&me.is_admin)loadAdmin();
  Store.init().then(restoreBatch);
}
async function boot(){
  {const h=location.hash.slice(1);if(["exam","hw","book","class","fix","settings"].includes(h)){state.view=h==="fix"?"book":h;if(h==="fix")try{history.replaceState(null,"","#book")}catch(e){}}}
  let j;
  try{j=await api("GET","/api/me")}catch(e){authInfo={};showAuth(e.message);return}
  authInfo=j;
  if(!j.user){showAuth("");return}
  await enterApp(j.user);
}
boot();
