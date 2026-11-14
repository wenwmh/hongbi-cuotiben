/* 班级作业（老师端）：建班级拿班级码 → 布置作业 → 学生在手机上拍照提交 → AI 批改、总结 → 发布给学生 */
"use strict";
const hw={loaded:false,classes:[],assignments:[],cls:"",open:null,detail:null,form:null,formFiles:[],expanded:new Set(),grading:false,ctl:null,prog:"",summarizing:false};
const VNAME={correct:"对",partial:"部分对",wrong:"错",blank:"未作答",review:"待核对"};

async function hwLoad(){
  try{
    const [c,a,l]=await Promise.all([api("GET","/api/classes"),api("GET","/api/assignments"),api("GET","/api/lan").catch(()=>null)]);
    hw.classes=c.classes;hw.assignments=a.assignments;hw.lan=l;hw.loaded=true;
    if(!hw.classes.some(x=>x.id===hw.cls))hw.cls=hw.classes[0]?hw.classes[0].id:"";
  }catch(e){toast(e.message)}
  renderHw();
}
async function hwOpen(id){
  hw.open=id;hw.detail=null;hw.expanded.clear();renderHw();
  try{hw.detail=await api("GET",`/api/assignments/${id}/submissions`)}catch(e){toast(e.message);hw.open=null}
  renderHw();
}
/* 老师在本机用 localhost 打开时，手机打不开 localhost，换成这台电脑的局域网地址 */
const studentBase=()=>/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)&&hw.lan&&hw.lan.addrs.length?`http://${hw.lan.addrs[0]}:${location.port||hw.lan.port}`:location.origin;
const studentLink=c=>`${studentBase()}/student?code=${c.code}`;
const fmtTime=t=>{if(!t)return"";const d=new Date(t);return `${d.getMonth()+1}/${d.getDate()} ${String(d.getHours()).padStart(2,"0")}:${String(d.getMinutes()).padStart(2,"0")}`};

function renderHw(){
  const box=$("#hwBody");if(!box||state.view!=="hw")return;
  if(!hw.loaded){box.innerHTML=`<div class="panel empty"><p>正在打开…</p></div>`;return}
  if(hw.open){box.innerHTML=hwDetailHtml();return}
  const cls=hw.classes.find(c=>c.id===hw.cls);
  const newCls=`<form class="hw-newcls" id="hwNewCls"><input id="hwClsName" maxlength="40" placeholder="班级名称，如：八年级一班"><button class="btn${hw.classes.length?"":" primary"}">新建班级</button></form>`;
  if(!cls){box.innerHTML=`<div class="panel empty"><div class="big" aria-hidden="true">班</div><h2>先建一个班级</h2><p>建好后会得到一个班级码。把它（或学生端链接）发到班级群，学生用手机打开就能加入、交作业。</p>${newCls}</div>`;return}
  const tabs=hw.classes.length>1?`<div class="kp-row">${hw.classes.map(c=>`<button class="chip" data-hwcls="${c.id}" aria-pressed="${c.id===hw.cls}">${esc(c.name)} · ${c.students.length} 人</button>`).join("")}</div>`:"";
  const list=hw.assignments.filter(a=>a.class_id===cls.id);
  box.innerHTML=`${tabs}
  <div class="hw-grid">
    <section class="panel hw-cls">
      <div class="set-h"><h2>${esc(cls.name)}</h2></div>
      <div class="hw-code"><span class="hint">班级码</span><b>${esc(cls.code)}</b></div>
      <p class="hint">学生用手机打开下面的链接（已经带上班级码），填名字和密码就能加入：</p>
      <div class="hw-link"><input readonly value="${esc(studentLink(cls))}" aria-label="学生端链接"><button class="btn small" data-hwcopy="${esc(studentLink(cls))}">复制</button></div>
      <p class="hint">学生的手机和这台电脑要能连上同一个网站：同一个 Wi-Fi 下用“局域网访问”地址，或者把网站部署到云服务器。</p>
      <details class="fold"><summary>学生 · ${cls.students.length} 人</summary><div>${cls.students.length?`<ul class="hw-studs">${cls.students.map(s=>`<li>${esc(s.name)}<button class="linkbtn" data-hwrm="${s.id}">移出</button></li>`).join("")}</ul>`:`<p class="hint">还没有学生加入。</p>`}</div></details>
      ${newCls}
    </section>
    <section class="hw-main">
      <div class="set-h"><h2>作业</h2>${hw.form?"":`<button class="btn primary small" data-hw="new">布置作业</button>`}</div>
      ${hw.form?hwFormHtml():""}
      ${list.length?`<div class="mlist">${list.map(a=>`<button class="panel hw-item" data-hwopen="${a.id}">
        <span class="hw-item-t">${esc(a.title)}</span>
        <span class="hint">已交 ${a.submitted}/${cls.students.length} · 已批 ${a.graded}${a.due_at?" · 截止 "+fmtTime(a.due_at):""}</span>
        <span class="chip ${a.published?"ok":""}">${a.published?"已发布结果":a.graded?"已批改，未发布":"收作业中"}</span>
      </button>`).join("")}</div>`:hw.form?"":`<div class="panel empty"><p>还没有布置作业。</p></div>`}
    </section>
  </div>`;
}
function hwFormHtml(){
  const f=hw.form;
  return `<form class="panel hw-form" id="hwForm">
    <div class="field"><label for="hwTitle">标题</label><input id="hwTitle" maxlength="80" value="${esc(f.title||"")}" placeholder="如：第 3 章课后练习"></div>
    <div class="field"><label for="hwDesc">要求（学生看得到）</label><textarea id="hwDesc" rows="3" placeholder="如：完成练习册第 12–13 页，每页拍一张">${esc(f.desc||"")}</textarea></div>
    <div class="field"><span class="lbl">题目照片（可选，学生看得到）</span>
      ${hw.formFiles.length?`<div class="thumbs">${thumbsHtml(hw.formFiles,"hwfrm")}</div>`:""}
      <label class="btn small hw-up"><input type="file" class="sr-only" id="hwFormFile" multiple accept="${ACCEPT}">添加题目照片 / PDF</label></div>
    <div class="field"><label for="hwKey">参考答案（学生看不到，AI 批改时以它为准）</label><textarea id="hwKey" rows="3" placeholder="可不填。有标准答案就贴在这里，批改会准很多">${esc(f.key||"")}</textarea></div>
    <div class="f-row">
      <div class="field"><label for="hwDue">截止时间（可选）</label><input id="hwDue" type="datetime-local" value="${esc(f.due||"")}"></div>
      <div class="field"><label for="hwSubject">科目</label><select id="hwSubject">${["","数学","语文","英语","物理","化学","生物","历史","地理","政治","其他"].map(x=>`<option ${x===(f.subject||"")?"selected":""} value="${x}">${x||"自动识别"}</option>`).join("")}</select></div>
      <div class="field"><label for="hwGrade">年级</label><select id="hwGrade">${["","小学低年级","小学高年级","初一","初二","初三","高一","高二","高三"].map(x=>`<option ${x===(f.grade||"")?"selected":""} value="${x}">${x||"不指定"}</option>`).join("")}</select></div>
    </div>
    <label class="chk"><input type="checkbox" id="hwShowAns" ${f.show_answers?"checked":""}> 发布结果时，学生能看到正确答案和解析（不勾只给对错和提示）</label>
    <div class="rep-actions"><button class="btn primary" id="hwPublish" ${hw.formBusy?"disabled":""}>${hw.formBusy?"正在发布…":"发布作业"}</button><button type="button" class="btn" data-hw="cancel">取消</button></div>
  </form>`;
}

function hwDetailHtml(){
  const d=hw.detail;
  if(!d)return `<button class="linkbtn" data-hw="back">‹ 返回</button><div class="panel empty"><p>正在打开…</p></div>`;
  const a=d.assignment;const rows=d.rows;
  const subs=rows.filter(r=>r.submission);const graded=subs.filter(r=>r.submission.result);const todo=subs.filter(r=>!r.submission.result);
  const busy=hw.grading||hw.summarizing;
  const pending=graded.reduce((n,r)=>n+gradingStats(r.submission.result.questions||[]).pending,0);
  return `<button class="linkbtn" data-hw="back">‹ 返回作业列表</button>
  <section class="panel hw-detail">
    <div class="set-h"><h2>${esc(a.title)}</h2><span class="chip ${a.published?"ok":""}">${a.published?"结果已发布给学生":"结果未发布"}</span></div>
    <p class="hint">已交 ${subs.length}/${rows.length} · 已批改 ${graded.length}${a.due_at?" · 截止 "+fmtTime(a.due_at):""}${a.key?" · 有参考答案":""}${a.grade?" · "+esc(a.grade):""}</p>
    ${a.desc?`<p class="q-text">${mt(a.desc)}</p>`:""}
    <div class="rep-actions hw-acts">
      ${hw.grading?`<button class="btn" data-hw="stop">停止批改</button>`:`<button class="btn red" data-hw="grade" ${todo.length&&hasAI()&&!busy?"":"disabled"}>AI 批改${todo.length?`（${todo.length} 份未批）`:""}</button>`}
      <button class="btn" data-hw="summary" ${graded.length&&hasAI()&&!busy&&!pending?"":"disabled"}>${hw.summarizing?"正在总结…":a.summary?"重新总结":"AI 总结全班"}</button>
      <button class="btn ${a.published?"":"primary"}" data-hw="publish" ${graded.length&&!busy&&(!pending||a.published)?"":"disabled"}>${a.published?"取消发布":"发布结果给学生"}</button>
      <label class="chk"><input type="checkbox" data-hw="showans" ${a.show_answers?"checked":""}> 学生能看答案和解析</label>
    </div>
    ${hw.prog?`<p class="status">${esc(hw.prog)}</p>`:""}
    ${pending?`<p class="grading-review-note">还有 ${pending} 个小问待核对。展开学生提交，点「核对并修改」确认后，再总结和发布。</p>`:""}
    ${!hasAI()?`<p class="status err">还没有可用的 AI 接口，请先到「设置」里添加。</p>`:""}
  </section>
  ${a.summary?hwSummaryHtml(a.summary):""}
  <section class="panel hw-subs">
    <h2>学生提交</h2>
    <div class="hw-rows">${rows.map(r=>hwRowHtml(a,r)).join("")||`<p class="hint">班里还没有学生。</p>`}</div>
  </section>
  <p><button class="linkbtn danger" data-hw="delete">删除这份作业</button></p>`;
}
function hwRowHtml(a,r){
  const x=r.submission;const open=hw.expanded.has(r.student_id);
  const waiting=x&&x.result?gradingStats(x.result.questions||[]).pending:0;
  const st=!x?`<span class="chip bad">未交</span>`:x.result?`<span class="chip ${waiting?"part":"ok"}">${waiting?"已判 ":""}${x.result.score?`${x.result.score.correct}/${x.result.score.total}`:"已批"}${waiting?` · ${waiting} 待核对`:""}</span>`:`<span class="chip">已交 ${fmtTime(x.submitted_at)}</span>`;
  const body=open&&x?`<div class="hw-sub">
      ${x.images.length?`<div class="thumbs">${x.images.map(id=>`<div class="thumb"><a href="${Store.imageUrl(id)}" target="_blank" rel="noopener"><img src="${Store.imageUrl(id)}" alt=""></a></div>`).join("")}</div>`:""}
      ${x.text?`<p class="q-text">${mt(x.text)}</p>`:""}
      ${x.result?`${x.result.partial?`<p class="status err">这份有页面结果太长被截断，最后几题可能没批到。</p>`:""}${x.result.summary?`<p>${mt(x.result.summary)}</p>`:""}
        <ol class="qs hw-qs">${(x.result.questions||[]).map((q,i)=>`<li class="q ${vinfo(q.verdict).cls}"><div class="mark" aria-hidden="true">${vinfo(q.verdict).mark}</div><div class="q-body">
          <div class="q-meta"><span class="q-no">第 ${esc(q.no)} 题</span><span class="chip ${vinfo(q.verdict).cls}">${VNAME[q.verdict]||q.verdict}</span>${q.error_type?`<span class="chip">${esc(q.error_type)}</span>`:""}</div>
          <p class="q-text">${mt(q.question)}</p>${graphChoiceHtml(q)}
          ${needsGradingReview(q)?`<p class="grading-review-note">${esc(q.review_reason||"请对照学生原图核对。")} 核对完成后再发布。</p>`:""}
          <dl class="ans"><div><dt>作答</dt><dd>${mt(q.student_answer||"（空）")}</dd></div>${isGradedWrong(q)?`<div><dt>正确答案</dt><dd class="right">${mt(q.correct_answer)}</dd></div>`:""}</dl>
          ${isGradedWrong(q)&&q.explanation?`<p class="expl">${mt(q.explanation)}</p>`:""}
          <button class="btn small" data-qedit="hw:${x.id}:${i}">${q._editing?"取消修改":"核对并修改"}</button>
          ${q._editing?gradingEditorHtml(q,`hw:${x.id}:${i}`):""}
        </div></li>`).join("")}</ol>
        <button class="linkbtn" data-hwregrade="${x.id}">清除结果，重新批改这份</button>`:`<p class="hint">还没批改。</p>`}
    </div>`:"";
  return `<div class="hw-row"><button class="hw-row-h" data-hwrow="${r.student_id}" ${x?"":"disabled"} aria-expanded="${open}"><span class="hw-name">${esc(r.name)}</span>${st}</button>${body}</div>`;
}
function hwSummaryHtml(s){
  const ai=s.ai||{};const stats=s.stats||{};
  return `<section class="panel hw-sum">
    <div class="set-h"><h2>全班总结</h2><span class="hint">${fmtTime(s.at)}</span></div>
    <p class="hint">已批改 ${stats.graded||0} 人 · 平均正确率 ${stats.avg!=null?Math.round(stats.avg*100)+"%":"—"}</p>
    ${ai.overview?`<p>${mt(ai.overview)}</p>`:""}
    ${(stats.questions||[]).length?`<div class="hw-rates">${stats.questions.map(q=>`<div class="hw-rate" title="第 ${esc(q.no)} 题：${q.right}/${q.n} 人对"><span>${esc(q.no)}</span><i style="--r:${q.rate}"></i><b>${Math.round(q.rate*100)}%</b></div>`).join("")}</div>`:""}
    ${(ai.common_mistakes||[]).length?`<h3>主要问题</h3><ul>${ai.common_mistakes.map(m=>`<li><b>第 ${esc(m.no||"")} 题</b> ${mt(m.issue||"")}${m.advice?`<br><span class="hint">建议：${mt(m.advice)}</span>`:""}</li>`).join("")}</ul>`:""}
    ${(ai.attention||[]).length?`<h3>需要关注的学生</h3><ul>${ai.attention.map(m=>`<li><b>${esc(m.name||"")}</b> ${mt(m.reason||"")}</li>`).join("")}</ul>`:""}
    ${(ai.teaching_tips||[]).length?`<h3>讲评建议</h3><ul>${ai.teaching_tips.map(t=>`<li>${mt(t)}</li>`).join("")}</ul>`:""}
    ${stats.missing&&stats.missing.length?`<p class="hint">未交：${stats.missing.map(esc).join("、")}</p>`:""}
  </section>`;
}

/* 批改一份学生提交：每页一个请求、带上全部页做参考（和“合起来批改”一样），被截断就接着批 */
async function hwGradeOne(a,x,prov,signal){
  const pages=[];
  for(const id of x.images){const b=await (await fetch(Store.imageUrl(id),{credentials:"same-origin"})).blob();pages.push({blob:b,n:pages.length+1})}
  const references=[];
  for(const id of a.images||[]){const r=await fetch(Store.imageUrl(id),{credentials:"same-origin"});if(!r.ok)throw {code:"image",message:"老师布置的题目图片读取失败，请刷新后再批改。"};references.push({blob:await r.blob()})}
  const opts={subject:a.subject,grade:a.grade,key:a.key,teacherText:a.desc||"",merge:pages.length>1};
  const out=[];let meta=null,partial=false;
  const ctx=p=>gradingContext(pages,p.n);
  if(!pages.length){const r=await gradeFocusPage({pages:[],focus:0,text:x.text||"",opts,prov,signal,references});out.push(...r.questions);meta=r.meta;partial=r.partial}
  for(const p of pages){
    const r=await gradeFocusPage({pages:ctx(p),focus:p.n,text:p.n===1?x.text||"":"",opts,prov,signal,references});
    out.push(...r.questions);meta=meta||r.meta;partial=partial||r.partial;
  }
  const reconciled=reconcileGrading(out.map(q=>({...q,no:String(q.no??"").trim()||"?",page:Number(q.page)||0,question:String(q.question),student_answer:String(q.student_answer??""),
    verdict:VERDICT[q.verdict]?q.verdict:"review",correct_answer:String(q.correct_answer??""),explanation:String(q.explanation??""),hint:String(q.hint??""),
    graph_check:q.graph_check||null,reading_review:q.reading_review||null,error_type:String(q.error_type??""),knowledge_points:strArr(q.knowledge_points),group:String(q.group??""),stem:String(q.stem??"")})),opts);
  const questions=reconciled.questions,s=gradingStats(questions);
  return {questions,summary:s.pending?`${s.pending} 个小问待老师核对。`:(meta&&meta.summary)||"",score:{correct:s.correct,total:s.graded,pending:s.pending,recognized:s.total},qualityNotes:reconciled.notes,partial,graded_by:prov};
}
async function hwGradeAll(){
  const d=hw.detail;if(!d||hw.grading)return;
  const prov=provFor("grade");if(!provById(prov)){toast("还没有可用的 AI 接口");return}
  const todo=d.rows.filter(r=>r.submission&&!r.submission.result);
  if(todo.some(r=>r.submission.images.length)&&!provById(prov).vision){toast(`「${provById(prov).name}」不能看图片，请在设置里换一个识图模型批改作业`);return}
  hw.grading=true;hw.ctl=new AbortController();const signal=hw.ctl.signal;
  let done=0,fail=0,idx=0;const conc=Math.max(1,Math.min(6,(me.prefs&&me.prefs.concurrency)||3));
  const tick=()=>{hw.prog=`正在批改：完成 ${done}/${todo.length}${fail?`，失败 ${fail}`:""}…`;renderHw()};tick();
  const worker=async()=>{while(idx<todo.length&&!signal.aborted){const r=todo[idx++];
    try{const res=await hwGradeOne(d.assignment,r.submission,prov,signal);await api("PUT",`/api/submissions/${r.submission.id}/result`,{result:res});r.submission.result=res;done++}
    catch(e){if(e&&e.code==="cancelled")return;fail++;errText(e,"grade")}
    tick();}};
  try{await Promise.all(Array.from({length:Math.min(conc,todo.length)},worker))}
  finally{
    hw.grading=false;hw.ctl=null;
    hw.prog=signal.aborted?`已停止。批好了 ${done} 份。`:`批改完成：${done} 份${fail?`，${fail} 份失败（可以再点一次“AI 批改”重试）`:""}。`;
    await hwOpen(d.assignment.id);hwLoad();
  }
}
/* 全班总结：每题正确率自己算，AI 只负责找共性问题、点名需要关注的学生、给讲评建议 */
async function hwSummarize(){
  const d=hw.detail;if(!d||hw.summarizing)return;
  const graded=d.rows.filter(r=>r.submission&&r.submission.result);
  const byNo=new Map();
  if(graded.some(r=>r.submission.result.questions.some(needsGradingReview))){toast("请先核对待确认的小问，再生成全班总结");return}
  for(const r of graded)for(const q of r.submission.result.questions){const no=gradingNo(q.no);const s=byNo.get(no)||{no,n:0,right:0,errors:{}};s.n++;if(q.verdict==="correct")s.right++;else if(q.error_type)s.errors[q.error_type]=(s.errors[q.error_type]||0)+1;byNo.set(no,s)}
  const questions=[...byNo.values()].map(s=>Object.assign(s,{rate:s.n?s.right/s.n:0}));
  const scores=graded.map(r=>{const sc=r.submission.result.score||{};return sc.total?sc.correct/sc.total:0});
  const stats={graded:graded.length,avg:scores.length?scores.reduce((x,y)=>x+y,0)/scores.length:null,questions,missing:d.rows.filter(r=>!r.submission).map(r=>r.name)};
  const students=graded.map(r=>({name:r.name,score:r.submission.result.score,wrong:r.submission.result.questions.filter(q=>q.verdict!=="correct").map(q=>({no:q.no,error_type:q.error_type,answer:String(q.student_answer||"").slice(0,60)}))}));
  hw.summarizing=true;renderHw();
  try{
    const ai=await aiJson(`你是一位有经验的老师，刚用 AI 批改完全班的一份作业。请根据下面的统计写一份简明的讲评总结。
作业：${d.assignment.title}${d.assignment.grade?"（"+d.assignment.grade+"）":""}
每题情况（no 题号，n 批改人数，right 答对人数，errors 各错因人数）：${JSON.stringify(questions)}
每个学生的得分和错题（error_type 错因，answer 学生的答案）：${JSON.stringify(students).slice(0,30000)}
${MATH_RULE}
只输出 JSON：{"overview":"整体情况 2-3 句","common_mistakes":[{"no":"题号","issue":"多数学生错在哪里","advice":"讲评时怎么讲"}],"attention":[{"name":"学生名字","reason":"为什么需要关注"}],"teaching_tips":["接下来的教学建议，1-3 条"]}
common_mistakes 按错的人数从多到少，最多 5 条；attention 只列确实需要关注的学生，最多 8 个。`,{provider:provFor("gen")});
    const summary={stats,ai:ai&&typeof ai==="object"?ai:{},at:Date.now()};
    await api("PATCH",`/api/assignments/${d.assignment.id}`,{summary});d.assignment.summary=summary;
  }catch(e){toast(errText(e,"gen"))}
  finally{hw.summarizing=false;renderHw()}
}

async function hwSubmitForm(){
  if(hw.formBusy)return;
  const title=$("#hwTitle").value.trim();if(!title){toast("请填写作业标题");return}
  if(hw.formFiles.some(x=>x.busy)){toast("照片还在处理，请稍等");return}
  hw.formBusy=true;renderHw();
  try{
    const images=[];
    for(const x of hw.formFiles)for(const p of x.pages){const bmp=await decodeImage(p.blob);images.push((await api("POST","/api/images",{data:drawScaled(bmp,2600).toDataURL("image/jpeg",.92)})).id)}
    const due=hw.form.due?new Date(hw.form.due).getTime():null;
    await api("POST","/api/assignments",{class_id:hw.cls,title,desc:hw.form.desc||"",key:hw.form.key||"",subject:hw.form.subject||"",grade:hw.form.grade||"",due_at:due,images,show_answers:!!hw.form.show_answers});
    hw.form=null;hw.formFiles=[];toast("作业已发布，学生打开学生端就能看到");await hwLoad();
  }catch(e){toast(e.message)}
  finally{hw.formBusy=false;renderHw()}
}

document.addEventListener("input",ev=>{
  if(!hw.form)return;const id=ev.target.id;
  const map={hwTitle:"title",hwDesc:"desc",hwKey:"key",hwDue:"due",hwSubject:"subject",hwGrade:"grade"};
  if(map[id])hw.form[map[id]]=ev.target.value;if(id==="hwShowAns")hw.form.show_answers=ev.target.checked;
});
document.addEventListener("change",async ev=>{
  const t=ev.target;
  if(t.id==="hwShowAns"&&hw.form){hw.form.show_answers=t.checked;return}
  if(t.id==="hwFormFile"){const l=[...t.files];t.value="";for(const f of l){const e={id:newId("f"),name:f.name||"照片",kind:"",pages:[],text:"",busy:true};hw.formFiles.push(e);renderHw();
    try{await readInto(f,e,renderHw);e.busy=false;if(e.kind==="text"){hw.form.desc=(hw.form.desc?hw.form.desc+"\n":"")+e.text;hw.formFiles=hw.formFiles.filter(x=>x!==e)}}catch(err){hw.formFiles=hw.formFiles.filter(x=>x!==e);toast(fileErr(err,f))}renderHw()}return}
  if(t.dataset.hw==="showans"&&hw.detail){
    try{await api("PATCH",`/api/assignments/${hw.detail.assignment.id}`,{show_answers:t.checked});hw.detail.assignment.show_answers=t.checked;toast(t.checked?"学生能看到答案和解析了":"学生只能看到对错和提示")}catch(e){toast(e.message)}renderHw();
  }
});
document.addEventListener("submit",ev=>{
  if(ev.target.id==="hwNewCls"){ev.preventDefault();const name=$("#hwClsName").value.trim();if(!name){toast("请填写班级名称");return}
    api("POST","/api/classes",{name}).then(j=>{hw.cls=j.class.id;toast(`建好了，班级码 ${j.class.code}`);hwLoad()}).catch(e=>toast(e.message))}
  if(ev.target.id==="hwForm"){ev.preventDefault();hwSubmitForm()}
});
document.addEventListener("click",async ev=>{
  const t=ev.target;if(!t.closest||!t.closest("#view-hw"))return;
  const c=t.closest("[data-hwcls]");if(c){hw.cls=c.dataset.hwcls;renderHw();return}
  const o=t.closest("[data-hwopen]");if(o){hwOpen(o.dataset.hwopen);window.scrollTo(0,0);return}
  const cp=t.closest("[data-hwcopy]");if(cp){try{await navigator.clipboard.writeText(cp.dataset.hwcopy);toast("已复制，发到班级群里就行")}catch(e){toast("复制不了，请手动选中链接复制")}return}
  const rm=t.closest("[data-hwrm]");if(rm){if(!confirm("把这个学生移出班级吗？他交过的作业还会保留。"))return;try{await api("POST",`/api/classes/${hw.cls}/remove`,{student_id:rm.dataset.hwrm});hwLoad()}catch(e){toast(e.message)}return}
  const fr=t.closest("[data-hwfrm]");if(fr){hw.formFiles=hw.formFiles.filter(x=>x.id!==fr.dataset.hwfrm);renderHw();return}
  const row=t.closest("[data-hwrow]");if(row){const id=row.dataset.hwrow;hw.expanded.has(id)?hw.expanded.delete(id):hw.expanded.add(id);renderHw();return}
  const rg=t.closest("[data-hwregrade]");if(rg){if(!confirm("清除这份的批改结果？之后点“AI 批改”会重新批。"))return;try{await api("PUT",`/api/submissions/${rg.dataset.hwregrade}/result`,{result:null});await hwOpen(hw.open)}catch(e){toast(e.message)}return}
  const b=t.closest("[data-hw]");if(!b||b.type==="checkbox")return;
  const act=b.dataset.hw;
  if(act==="new"){hw.form={};hw.formFiles=[];renderHw();return}
  if(act==="cancel"){hw.form=null;hw.formFiles=[];renderHw();return}
  if(act==="back"){hw.open=null;hw.detail=null;hw.prog="";renderHw();return}
  if(act==="grade"){hwGradeAll();return}
  if(act==="stop"){hw.ctl&&hw.ctl.abort();return}
  if(act==="summary"){hwSummarize();return}
  if(act==="publish"&&hw.detail){const a=hw.detail.assignment;
    if(!a.published&&!confirm(`把批改结果发布给学生吗？${a.show_answers?"学生能看到对错、提示、正确答案和解析。":"学生能看到对错和提示，看不到答案。"}`))return;
    try{await api("PATCH",`/api/assignments/${a.id}`,{published:!a.published});a.published=!a.published;toast(a.published?"已发布，学生刷新就能看到":"已取消发布");hwLoad()}catch(e){toast(e.message)}renderHw();return}
  if(act==="delete"&&hw.detail){if(!confirm("删除这份作业和全部学生提交？删除后不能恢复。"))return;
    try{await api("DELETE",`/api/assignments/${hw.detail.assignment.id}`);hw.open=null;hw.detail=null;toast("已删除");hwLoad()}catch(e){toast(e.message)}}
});
