/* 视图切换、事件绑定、登录、AI 接口设置、账号、管理员、启动（最后加载） */
"use strict";
/* ---------------- view / render ---------------- */
function go(v){state.view=v;try{if(location.hash!=="#"+v)history.replaceState(null,"","#"+v)}catch(e){}render();window.scrollTo(0,0);if(v==="settings"&&me&&me.is_admin)loadAdmin()}
function render(){
  $$(".tab").forEach(t=>t.setAttribute("aria-selected",String(t.dataset.view===state.view)));
  // 手机上标签栏横向滚动时，让选中的标签露出来；刚启动时顶栏可能还没排好，过一会儿再对一次
  const showTab=()=>{const at=$(".tab[aria-selected='true']"),bar=$(".tabs");if(at&&bar&&bar.scrollWidth>bar.clientWidth)bar.scrollLeft=Math.max(0,at.offsetLeft-(bar.clientWidth-at.offsetWidth)/2)};
  showTab();setTimeout(showTab,60);
  $("#view-grade").hidden=state.view!=="grade";$("#view-book").hidden=state.view!=="book";$("#view-class").hidden=state.view!=="class";
  $("#view-settings").hidden=state.view!=="settings";$("#view-fix").hidden=state.view!=="fix";$("#view-hw").hidden=state.view!=="hw";
  $("#view-exam").hidden=state.view!=="exam";
  if(me)$("#userBox").innerHTML=`<button class="userbtn" data-goto="settings" title="账号与设置">${esc(me.username)}</button>`;
  if(!state.grading){const no=!hasAI();$("#gradeBtn").disabled=no;
    if(no)setStatus("还没有可用的 AI 接口。请先到「设置」里添加一个。",true);else if(/还没有可用的 AI 接口/.test($("#gradeStatus").textContent))setStatus("")}
  if(state.view==="settings")renderSettings();
  if(!state.grading&&!$("#results").children.length)renderResults();
  renderBook();
  if(state.view==="class")renderClass();
  if(state.view==="fix")renderFix();
  if(state.view==="hw"){if(!hw.loaded)hwLoad();else renderHw()}
  if(state.view==="exam")renderExam();
}

/* ---------------- events ---------------- */
$$(".tab").forEach(t=>t.addEventListener("click",()=>go(t.dataset.view)));
window.addEventListener("hashchange",()=>{const h=location.hash.slice(1);if(["grade","exam","hw","book","class","fix","settings"].includes(h)){state.view=h;render()}});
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
let searchT;
body.addEventListener("input",ev=>{
  if(ev.target.id==="fq"){clearTimeout(searchT);const v=ev.target.value;searchT=setTimeout(()=>{state.filters.q=v;renderBook()},200)}
});
body.addEventListener("change",ev=>{
  const t=ev.target;
  if(t.id==="fsub"){state.filters.subject=t.value;renderBook()}
  else if(t.id==="fst"){state.filters.status=t.value;renderBook()}
  else if(t.id==="fstu"){state.filters.student=t.value;renderBook()}
  else if(t.id==="selAll"){filtered().forEach(m=>t.checked?state.selected.add(m.id):state.selected.delete(m.id));renderBook()}
  else if(t.classList.contains("sel")){const id=t.closest("[data-id]").dataset.id;t.checked?state.selected.add(id):state.selected.delete(id);renderBook()}
});
body.addEventListener("click",async ev=>{
  const t=ev.target;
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
  else if(act==="master"){try{await Store.update(id,{mastered:!m.mastered});toast(m.mastered?"已标记为待攻克":"已标记为掌握")}catch(e){toast("没能保存，请重试")}}
  else if(act==="del"){
    if(b.dataset.armed){
      try{await Store.remove(id);state.selected.delete(id);toast("已删除")}catch(e){toast("没能删除，请重试")}
    }else{b.dataset.armed="1";b.textContent="确认删除？";b.classList.add("red");setTimeout(()=>{if(b.isConnected){delete b.dataset.armed;b.textContent="删除";b.classList.remove("red")}},3500)}
  }
});

$$(".overlay").forEach(o=>o.addEventListener("click",ev=>{if(ev.target===o||ev.target.closest("[data-close]"))o.hidden=true}));
document.addEventListener("keydown",ev=>{if(ev.key==="Escape")$$(".overlay").forEach(o=>o.hidden=true)});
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
let editingProv=null;
async function loadProviders(){
  try{providers=(await api("GET","/api/providers")).providers||[]}catch(e){providers=[]}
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
  me=u;
  document.body.classList.remove("guest");$("#authView").hidden=true;
  await loadProviders();
  await examRestore(u.id);
  render();renderClass();
  if(state.view==="settings"&&me.is_admin)loadAdmin();
  Store.init().then(restoreBatch);
}
async function boot(){
  {const h=location.hash.slice(1);if(["exam","hw","book","class","fix","settings"].includes(h))state.view=h}
  let j;
  try{j=await api("GET","/api/me")}catch(e){authInfo={};showAuth(e.message);return}
  authInfo=j;
  if(!j.user){showAuth("");return}
  await enterApp(j.user);
}
boot();
