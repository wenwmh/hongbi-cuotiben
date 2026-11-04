/* 订正：只给提示，不直接给答案。学生写下新答案，AI 判断对不对并继续给提示；改对了就标成已掌握 */
"use strict";
const fixState={}; // 错题 id → {attempt 正在写的新答案, busy, fb AI 的反馈, showAns, hintBusy}
const hideAns=()=>!!(me&&me.prefs&&me.prefs.hideAnswers);
const fixOf=id=>fixState[id]||(fixState[id]={attempt:"",busy:false,fb:null,showAns:false,hintBusy:false});

function fixPart(m,inGroup){
  const f=fixOf(m.id);const ai=hasAI();
  const hint=m.hint?`<div class="fx-hint"><span class="k">提示</span>${mt(m.hint)}</div>`
    :ai?`<div class="fx-hint"><button class="btn small" data-fx="hint" ${f.hintBusy?"disabled":""}>${f.hintBusy?"正在想提示…":"生成提示"}</button></div>`:"";
  const ans=f.showAns&&!hideAns()?`<div class="fx-ans"><dl class="ans"><div><dt>正确答案</dt><dd class="right">${mt(m.correct_answer)}</dd></div></dl>${m.explanation?`<p class="expl">${mt(m.explanation)}</p>`:""}</div>`:"";
  return `<div class="fx-part" data-id="${m.id}">
    ${inGroup?`<div class="q-meta"><span class="q-no">${esc(m.no||"")}</span>${m.error_type?`<span class="chip">${esc(m.error_type)}</span>`:""}</div>`:""}
    <p class="q-text">${mt(m.question)}</p>
    <dl class="ans"><div><dt>当时的作答</dt><dd class="wavy">${mt(m.student_answer||"（空）")}</dd></div></dl>
    ${hint}
    <div class="field"><label for="fx-${m.id}">重新作答</label><textarea id="fx-${m.id}" data-fx-input rows="3" placeholder="写下你的新答案或关键步骤">${esc(f.attempt)}</textarea></div>
    <div class="m-actions fx-actions">
      <button class="btn primary small" data-fx="check" ${f.busy||!ai?"disabled":""}>${f.busy?"AI 正在看…":"让 AI 看看"}</button>
      ${hideAns()?"":`<button class="btn small" data-fx="ans">${f.showAns?"收起答案":"实在不会，看答案"}</button>`}
      <button class="btn small" data-fx="master">我会了，标为已掌握</button>
    </div>
    ${f.fb?`<div class="fx-fb ${f.fb.ok?"ok":"bad"}"><b>${f.fb.ok?"对了！":"还不对"}</b>${mt(f.fb.text)}</div>`:""}
    ${ans}
  </div>`;
}

function renderFix(){
  const box=$("#fixBody");if(!box)return;
  if(!Store.loaded){box.innerHTML=`<div class="panel empty"><p>正在打开错题本…</p></div>`;return}
  const list=Store.mistakes.filter(m=>!m.mastered);
  if(!list.length){box.innerHTML=`<div class="panel empty"><div class="big" aria-hidden="true">好</div><h2>没有要订正的题</h2><p>批改作业后，做错的题会出现在这里。</p><button class="btn primary" data-goto="grade">去批改作业</button></div>`;return}
  const focusId=document.activeElement&&document.activeElement.id;
  const caret=focusId&&focusId.startsWith("fx-")?document.activeElement.selectionStart:null;
  const cards=groupUnits(list).map(u=>{
    const m=u[0];const figOwner=u.find(x=>x.figure||x.figure_box)||m;
    const fig=figOf(figOwner.image_id?Store.imageUrl(figOwner.image_id):"",figOwner.img_ar,figOwner.figure_box,figOwner.figure);
    const head=`<div class="q-meta"><span class="chip">${esc(m.subject)}</span>${u.length>1?`<span class="chip">${u.length} 个小问</span>`:(m.error_type?`<span class="chip">${esc(m.error_type)}</span>`:"")}<span class="hint" style="margin-left:auto">${esc(fmtDate(m.created_at))} · ${esc(m.source||"")}${u.length===1&&m.no?` · 第 ${esc(m.no)} 题`:""}</span></div>`;
    const top=m.stem?qWithFig(stemHtml(m.group_no,m.stem),fig):(fig?qWithFig("",fig):"");
    return `<article class="panel fx-card">${head}${top}${u.map(x=>fixPart(x,u.length>1)).join("")}</article>`;
  }).join("");
  box.innerHTML=`<p class="hint fx-intro">${countText(list,mUnit)}待订正。先看提示自己想，把新答案写下来让 AI 看看对不对；${hideAns()?"答案已隐藏（可在「设置」里打开）。":"实在不会再看答案。"}</p><div class="mlist">${cards}</div>`;
  if(focusId&&$("#"+focusId)){const el=$("#"+focusId);el.focus();if(caret!=null)try{el.setSelectionRange(caret,caret)}catch(e){}}
}

/* 给还没有提示的错题补一条提示 */
async function genHint(m){
  const res=await aiJson(`你是一位耐心的老师。下面是学生做错的一道题。请写一句启发性的提示，点出学生该回头检查哪一步、该用什么定理或思路，引导学生自己改对。
绝不能写出答案、关键结果或完整步骤。${MATH_RULE}
只输出 JSON：{"hint":"提示"}

题目：${fullQ(m)}
学生当时的作答：${m.student_answer||"（空）"}
正确答案（只给你参考，不能告诉学生）：${m.correct_answer}
解析（只给你参考）：${m.explanation||""}`,{provider:provFor("gen")});
  const hint=String(res&&res.hint||"").trim().slice(0,600);
  if(!hint)throw {message:"AI 没有给出提示，请再试一次。"};
  await Store.update(m.id,{hint});
}
/* 学生的新答案：让 AI 判断，并且只给提示，不给答案 */
async function checkAttempt(m,attempt){
  const res=await aiJson(`你是一位耐心的老师，学生正在订正一道做错的题。请判断学生这次的新答案对不对。
- 对了（结论正确，关键步骤也合理）：ok 填 true，feedback 用一两句话肯定，并点出这次改对的关键。
- 不对或不完整：ok 填 false，feedback 指出现在错在哪一步或还缺什么，再给一个往下想的提示。
- 无论对错，feedback 都绝不能写出正确答案、关键结果或完整步骤。
${MATH_RULE}
只输出 JSON：{"ok":true,"feedback":"…"}

题目：${fullQ(m)}
正确答案（只给你参考，不能告诉学生）：${m.correct_answer}
解析（只给你参考）：${m.explanation||""}
学生当时的错误作答：${m.student_answer||"（空）"}
学生这次的新答案：${attempt}`,{provider:provFor("gen")});
  if(!res||typeof res!=="object"||!("ok" in res))throw {message:"AI 的回复看不懂，请再试一次。"};
  return {ok:res.ok===true||res.ok==="true",text:String(res.feedback||"").trim()};
}

document.addEventListener("input",ev=>{
  if(!ev.target.matches("[data-fx-input]"))return;
  const id=ev.target.closest("[data-id]").dataset.id;fixOf(id).attempt=ev.target.value;
});
document.addEventListener("click",async ev=>{
  const b=ev.target.closest("[data-fx]");if(!b)return;
  const id=b.closest("[data-id]").dataset.id;const m=Store.mistakes.find(x=>x.id===id);if(!m)return;
  const f=fixOf(id);const act=b.dataset.fx;
  if(act==="ans"){if(!hideAns())f.showAns=!f.showAns;renderFix();return}
  if(act==="master"){
    try{await Store.update(id,{mastered:true});toast("太好了，这道题标成已掌握了")}catch(e){toast(errText(e,"gen"))}
    return;
  }
  if(act==="hint"){
    f.hintBusy=true;renderFix();
    try{await genHint(m)}catch(e){toast(errText(e,"gen"))}
    finally{f.hintBusy=false;renderFix()}
    return;
  }
  if(act==="check"){
    const attempt=f.attempt.trim();
    if(!attempt){toast("先在框里写下你的新答案");$("#fx-"+id)&&$("#fx-"+id).focus();return}
    f.busy=true;f.fb=null;renderFix();
    try{f.fb=await checkAttempt(m,attempt)}catch(e){toast(errText(e,"gen"))}
    finally{f.busy=false;renderFix()}
  }
});
