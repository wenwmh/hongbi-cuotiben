/* 学生端（手机上用）：用班级码加入班级，看老师布置的作业，拍照提交，老师发布后看批改结果 */
"use strict";
const stu={mode:"join",list:[],open:null,keep:{},pending:{},busy:false};
const VLABEL={correct:"对",partial:"部分对",wrong:"错",blank:"没做",review:"待老师核对"};

/* core.js 的 api() 在登录过期时会调这个 */
function showAuth(msg){
  me=null;$("#stuUser").innerHTML="";
  $("#stuHome").hidden=true;$("#stuTeacher").hidden=true;$("#stuAuth").hidden=false;
  $("#stuAuthMsg").textContent=msg||"";syncMode();
}
function syncMode(){
  $$(".seg-b").forEach(b=>b.setAttribute("aria-selected",String(b.dataset.mode===stu.mode)));
  $("#codeField").hidden=stu.mode!=="join";
  $("#stuGo").textContent=stu.mode==="join"?"加入班级":"登录";
  $("#stuPw").autocomplete=stu.mode==="join"?"new-password":"current-password";
}
function enter(user){
  me=user;$("#stuAuth").hidden=true;
  $("#stuUser").innerHTML=`<button class="userbtn" data-stu="menu">${esc(user.username)}</button>`;
  if(user.role!=="student"){$("#stuTeacher").hidden=false;return}
  $("#stuHome").hidden=false;load();
}
async function load(){
  try{stu.list=(await api("GET","/api/student/assignments")).assignments}catch(e){toast(e.message);stu.list=[]}
  const h=location.hash.slice(1);if(h&&!stu.open&&stu.list.some(x=>x.id===h))stu.open=h; // 直接打开某份作业的链接
  renderStu();
}

const fmtDue=t=>{if(!t)return"";const d=new Date(t);return `${d.getMonth()+1}/${d.getDate()} ${String(d.getHours()).padStart(2,"0")}:${String(d.getMinutes()).padStart(2,"0")}`};
function statusOf(a){
  if(a.result)return {cls:"ok",t:a.result.score?`已批改 ${a.result.score.correct}/${a.result.score.total}`:"已批改"};
  if(a.submission&&a.submission.graded)return {cls:"",t:"老师批改中"};
  if(a.submission)return {cls:"",t:"已交"};
  if(a.due_at&&Date.now()>a.due_at)return {cls:"bad",t:"已过截止时间"};
  return {cls:"bad",t:"未交"};
}
function renderStu(){
  const box=$("#stuHome");
  const a=stu.open&&stu.list.find(x=>x.id===stu.open);
  if(!a){stu.open=null;box.innerHTML=listHtml();return}
  box.innerHTML=detailHtml(a);
}
function listHtml(){
  const cls=(me.classes||[]).map(c=>c.name).join("、");
  const head=`<div class="stu-head"><h1>我的作业</h1><p class="hint">${cls?esc(cls):"还没加入班级"} · <button class="linkbtn" data-stu="join">加入其他班级</button></p></div>`;
  if(!stu.list.length)return head+`<div class="panel empty"><div class="big" aria-hidden="true">空</div><p>老师还没有布置作业。</p></div>`;
  return head+`<div class="stu-list">${stu.list.map(a=>{const s=statusOf(a);
    return `<button class="panel stu-item" data-open="${a.id}">
      <span class="stu-item-t">${esc(a.title)}</span>
      <span class="chip ${s.cls}">${s.t}</span>
      <span class="hint">${esc(a.class_name)}${a.subject?" · "+esc(a.subject):""}${a.due_at?" · 截止 "+fmtDue(a.due_at):""}</span>
    </button>`}).join("")}</div>`;
}
function photoHtml(ids,removable){
  return ids.map(id=>`<div class="thumb"><a href="${Store.imageUrl(id)}" target="_blank" rel="noopener"><img src="${Store.imageUrl(id)}" alt="照片"></a>${removable?`<button class="x" data-keeprm="${esc(id)}" aria-label="去掉这张">×</button>`:""}</div>`).join("");
}
function detailHtml(a){
  const s=statusOf(a);const locked=!!(a.submission&&a.submission.graded);
  const keep=stu.keep[a.id]||(stu.keep[a.id]=a.submission?[...a.submission.images]:[]);
  const pend=stu.pending[a.id]||(stu.pending[a.id]=[]);
  const top=`<button class="linkbtn stu-back" data-stu="back">‹ 返回作业列表</button>
    <article class="panel stu-card"><div class="q-meta"><span class="chip ${s.cls}">${s.t}</span><span class="hint">${esc(a.class_name)}${a.due_at?" · 截止 "+fmtDue(a.due_at):""}</span></div>
      <h1>${esc(a.title)}</h1>${a.desc?`<p class="q-text">${mt(a.desc)}</p>`:""}
      ${a.images.length?`<div class="thumbs stu-thumbs">${photoHtml(a.images,false)}</div><p class="hint">点图片可以放大看</p>`:""}
    </article>`;
  if(a.result)return top+resultHtml(a);
  if(locked)return top+`<div class="panel stu-card"><h2>已交，老师批改中</h2><p class="hint">老师批改完、发布以后，这里会显示结果。</p>${keep.length?`<div class="thumbs stu-thumbs">${photoHtml(keep,false)}</div>`:""}</div>`;
  return top+`<div class="panel stu-card">
    <h2>${a.submission?"我的提交（可以改）":"交作业"}</h2>
    ${keep.length||pend.length?`<div class="thumbs stu-thumbs">${photoHtml(keep,true)}${thumbsHtml(pend,"pendrm")}</div>`:""}
    <label class="btn big stu-cam"><input type="file" class="sr-only" id="stuFile" multiple accept="${ACCEPT}">拍照 / 选照片</label>
    <p class="hint">每页拍一张，拍清楚、拍正。也可以传 PDF 或 Word。</p>
    <div class="field"><label for="stuText">文字答案（可不填）</label><textarea id="stuText" rows="3" placeholder="选择题、填空题也可以直接打字">${esc(stu.text!=null&&stu.textFor===a.id?stu.text:(a.submission&&a.submission.text)||"")}</textarea></div>
    <button class="btn primary big" data-stu="submit" ${stu.busy?"disabled":""}>${stu.busy?"正在提交…":a.submission?"重新提交":"提交"}</button>
    ${a.submission?`<p class="hint">上次提交：${fmtDue(a.submission.submitted_at)}。老师批改前都可以重新提交。</p>`:""}
  </div>`;
}
function resultHtml(a){
  const r=a.result;const qs=r.questions||[];
  const sc=r.score?`<div class="stu-score"><b>${r.score.correct}</b>/${r.score.total}</div>`:"";
  return `<div class="panel stu-card"><div class="stu-res-head"><h2>批改结果</h2>${sc}</div>${r.summary?`<p>${mt(r.summary)}</p>`:""}</div>
    <div class="stu-list">${qs.map((q,i)=>{
      const v=q.verdict||"wrong";const ok=v==="correct";const prev=qs[i-1];
      const stem=q.stem&&!(prev&&prev.stem===q.stem)?`<div class="q-stem"><p class="q-text">${mt(q.stem)}</p></div>`:"";
      return `${stem}<div class="panel stu-q ${ok?"ok":"bad"}">
        <div class="q-meta"><b>第 ${esc(q.no)} 题</b><span class="chip ${ok?"ok":v==="partial"?"":"bad"}">${VLABEL[v]||v}</span>${q.error_type?`<span class="chip">${esc(q.error_type)}</span>`:""}</div>
        <p class="q-text">${mt(q.question)}</p>
        <dl class="ans"><div><dt>我的答案</dt><dd${ok?"":' class="wavy"'}>${mt(q.student_answer||"（空）")}</dd></div>
        ${!ok&&q.correct_answer!=null?`<div><dt>正确答案</dt><dd class="right">${mt(q.correct_answer)}</dd></div>`:""}</dl>
        ${!ok&&q.hint?`<div class="fx-hint"><span class="k">提示</span>${mt(q.hint)}</div>`:""}
        ${!ok&&q.explanation?`<p class="expl">${mt(q.explanation)}</p>`:""}
      </div>`}).join("")}</div>`;
}

/* 拍的照片先在手机上压一压再传，省流量也快 */
async function pageToDataUrl(blob){const bmp=await decodeImage(blob);return drawScaled(bmp,2600).toDataURL("image/jpeg",.92)}
async function addPhotos(list){
  const a=stu.list.find(x=>x.id===stu.open);if(!a)return;
  const pend=stu.pending[a.id];
  for(const f of [...list]){
    if(pend.reduce((n,x)=>n+x.pages.length,0)+(stu.keep[a.id]||[]).length>=20){toast("最多 20 张");break}
    const entry={id:newId("f"),name:f.name||"照片",kind:"",pages:[],text:"",busy:true};
    pend.push(entry);renderStu();
    try{await readInto(f,entry,renderStu);entry.busy=false}
    catch(e){stu.pending[a.id]=stu.pending[a.id].filter(x=>x!==entry);toast(fileErr(e,f))}
    renderStu();
  }
}
async function submit(){
  const a=stu.list.find(x=>x.id===stu.open);if(!a||stu.busy)return;
  const pend=stu.pending[a.id]||[];
  if(pend.some(x=>x.busy)){toast("照片还在处理，请稍等");return}
  const text=($("#stuText").value||"").trim()+pend.filter(x=>x.kind==="text").map(x=>"\n"+x.text).join("");
  stu.busy=true;renderStu();
  try{
    const ids=[...(stu.keep[a.id]||[])];
    for(const x of pend)for(const p of x.pages){const r=await api("POST","/api/images",{data:await pageToDataUrl(p.blob)});ids.push(r.id)}
    if(!ids.length&&!text.trim()){toast("请先拍照或写上答案");return}
    await api("POST",`/api/student/assignments/${a.id}/submit`,{images:ids,text:text.trim()});
    stu.pending[a.id]=[];delete stu.keep[a.id];stu.text=null;
    toast("交好了！老师批改后可以在这里看结果");
    await load();
  }catch(e){toast(e.message||"提交失败，请重试")}
  finally{stu.busy=false;renderStu()}
}

document.addEventListener("click",async ev=>{
  const t=ev.target;
  const seg=t.closest(".seg-b");if(seg){stu.mode=seg.dataset.mode;syncMode();return}
  const op=t.closest("[data-open]");if(op){stu.open=op.dataset.open;history.pushState(null,"","#"+stu.open);renderStu();window.scrollTo(0,0);return}
  const kr=t.closest("[data-keeprm]");if(kr){stu.keep[stu.open]=(stu.keep[stu.open]||[]).filter(x=>x!==kr.dataset.keeprm);renderStu();return}
  const pr=t.closest("[data-pendrm]");if(pr){stu.pending[stu.open]=(stu.pending[stu.open]||[]).filter(x=>x.id!==pr.dataset.pendrm);renderStu();return}
  const b=t.closest("[data-stu]");if(!b)return;
  const act=b.dataset.stu;
  if(act==="back"){stu.open=null;history.pushState(null,"","#");renderStu();return}
  if(act==="submit"){submit();return}
  if(act==="logout"||(act==="menu"&&confirm("退出登录吗？"))){try{await api("POST","/api/logout")}catch(e){}showAuth("");return}
  if(act==="join"){
    const code=(prompt("输入老师给的班级码")||"").trim();if(!code)return;
    try{const j=await api("POST","/api/student/join",{code});me=j.user;toast("加入成功");load()}catch(e){toast(e.message)}
  }
});
document.addEventListener("input",ev=>{if(ev.target.id==="stuText"){stu.text=ev.target.value;stu.textFor=stu.open}});
document.addEventListener("change",ev=>{if(ev.target.id==="stuFile"){const l=[...ev.target.files];ev.target.value="";addPhotos(l)}});
window.addEventListener("popstate",()=>{const h=location.hash.slice(1);stu.open=h&&stu.list.some(x=>x.id===h)?h:null;renderStu()});
$("#stuAuthForm").addEventListener("submit",async ev=>{
  ev.preventDefault();
  const username=$("#stuName").value.trim(),password=$("#stuPw").value,class_code=$("#stuCode").value.trim();
  const msg=$("#stuAuthMsg");msg.textContent="";
  if(stu.mode==="join"&&!class_code){msg.textContent="请填写老师给的班级码";return}
  if(!username||!password){msg.textContent="请填写名字和密码";return}
  try{
    const j=stu.mode==="join"?await api("POST","/api/register",{username,password,class_code}):await api("POST","/api/login",{username,password});
    $("#stuPw").value="";enter(j.user);
  }catch(e){msg.textContent=e.message}
});

(async function bootStu(){
  // 老师可以把带班级码的链接发到班级群：/student?code=ABC123
  const code=new URLSearchParams(location.search).get("code");
  if(code)$("#stuCode").value=code.toUpperCase().slice(0,6);
  let j;try{j=await api("GET","/api/me")}catch(e){showAuth(e.message);return}
  if(!j.user){showAuth("");return}
  enter(j.user);
})();
