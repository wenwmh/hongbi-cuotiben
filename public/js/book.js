/* 错题本：列表、类题、导出 */
"use strict";
/* ---------------- book ---------------- */
function filtered(){
  const f=state.filters,q=f.q.trim().toLowerCase();
  return Store.mistakes.filter(m=>{
    if(f.status==="active"&&m.mastered)return false;
    if(f.status==="mastered"&&!m.mastered)return false;
    if(f.subject&&m.subject!==f.subject)return false;
    if(f.kp&&!(m.knowledge_points||[]).includes(f.kp))return false;
    if(f.student&&m.student!==f.student)return false;
    if(q&&!(fullQ(m)+" "+(m.knowledge_points||[]).join(" ")+" "+m.explanation+" "+(m.source||"")+" "+(m.student||"")).toLowerCase().includes(q))return false;
    return true;
  });
}
function renderBook(){
  const all=Store.mistakes,active=all.filter(m=>!m.mastered);
  const badge=$("#bookBadge");badge.hidden=!active.length;badge.textContent=unitCount(active,mUnit);
  const kpCount={};active.forEach(m=>(m.knowledge_points||[]).forEach(k=>kpCount[k]=(kpCount[k]||0)+1));
  const topKp=Object.entries(kpCount).sort((a,b)=>b[1]-a[1]).slice(0,10);
  const errCount={};active.forEach(m=>{if(m.error_type)errCount[m.error_type]=(errCount[m.error_type]||0)+1});
  const topErr=Object.entries(errCount).sort((a,b)=>b[1]-a[1])[0];
  $("#stats").innerHTML=`<div class="stat red"><div class="v">${unitCount(active,mUnit)}</div><div class="k">待攻克</div></div>
    <div class="stat"><div class="v">${unitCount(all.filter(m=>m.mastered),mUnit)}</div><div class="k">已掌握</div></div>
    <div class="stat"><div class="v">${all.reduce((s,m)=>s+((m.similar||[]).length),0)}</div><div class="k">类题</div></div>
    ${topErr?`<div class="stat"><div class="v" style="font-family:var(--f-display);font-size:20px;line-height:1.55">${esc(topErr[0])}</div><div class="k">最常见错因</div></div>`:""}`;

  const body=$("#bookBody");
  if(!Store.loaded){body.innerHTML=`<div class="panel empty"><p>${Store.slow?"错题本加载得有点慢，请检查网络。":"正在打开错题本…"}</p></div>`;return}
  if(Store.error){body.innerHTML=`<div class="panel empty"><p>错题本暂时打不开。请刷新页面再试。</p></div>`;return}
  if(!all.length){body.innerHTML=`<div class="panel empty"><div class="big" aria-hidden="true">空</div><h2>错题本还是空的</h2><p>批改一份作业，做错的题会自动收进来。之后可以在这里复习、生成类题、导出打印。</p><button class="btn primary" data-go="grade">去批改作业</button></div>`;return}

  const f=state.filters;const subjects=[...new Set(all.map(m=>m.subject).filter(Boolean))];
  const studs=[...new Set(all.map(m=>m.student).filter(Boolean))].sort((a,b)=>a.localeCompare(b,"zh"));
  if(f.student&&!studs.includes(f.student))f.student="";
  const list=filtered();
  for(const id of [...state.selected])if(!all.some(m=>m.id===id))state.selected.delete(id);
  const selN=state.selected.size;const allSel=list.length&&list.every(m=>state.selected.has(m.id));
  const busy=state.genBusy.size>0;

  const filtersHtml=`<div class="panel filters">
    <div class="f-row">
      <div class="field" style="flex:2 1 220px"><label for="fq">搜索</label><input type="search" id="fq" placeholder="题目、知识点、来源" value="${esc(f.q)}"></div>
      <div class="field"><label for="fsub">科目</label><select id="fsub"><option value="">全部科目</option>${subjects.map(s=>`<option ${s===f.subject?"selected":""}>${esc(s)}</option>`).join("")}</select></div>
      <div class="field"><label for="fst">状态</label><select id="fst"><option value="active" ${f.status==="active"?"selected":""}>待攻克</option><option value="mastered" ${f.status==="mastered"?"selected":""}>已掌握</option><option value="all" ${f.status==="all"?"selected":""}>全部</option></select></div>
      ${studs.length?`<div class="field"><label for="fstu">学生</label><select id="fstu"><option value="">全部学生</option>${studs.map(n=>`<option ${n===f.student?"selected":""}>${esc(n)}</option>`).join("")}</select></div>`:""}
    </div>
    ${topKp.length?`<div class="kp-row"><span class="lbl">高频知识点</span>${topKp.map(([k,n])=>`<button class="chip" data-kp="${esc(k)}" aria-pressed="${f.kp===k}">${esc(k)} · ${n}</button>`).join("")}</div>`:""}
  </div>`;

  const bulkHtml=`<div class="bulk">
    <label class="chk"><input type="checkbox" id="selAll" ${allSel?"checked":""} ${list.length?"":"disabled"}> 全选</label>
    <span class="count">${selN?`已选 <b>${selN}</b> 题`:`显示 <b>${countText(list,mUnit).replace(/^(\d+)/,"$1</b>")}`}</span>
    <select id="genN" aria-label="每题生成几道类题" style="width:auto"><option value="1">每题 1 道</option><option value="2" selected>每题 2 道</option><option value="3">每题 3 道</option></select>
    ${busy?`<button class="btn" id="genStop">停止生成</button>`:`<button class="btn red" id="genSel" ${selN&&hasAI()?"":"disabled"}>为所选生成类题</button>`}
    <button class="btn primary" id="openExport">导出错题本</button>
  </div>`;

  /* 一道题的主体。单独一张卡片时带上日期来源、共用题干和配图；作为大题里的一个小问时，这些放在大题的卡片头上 */
  const figBlock=m=>{
    const fh=figOf(m.image_id?Store.imageUrl(m.image_id):"",m.img_ar,m.figure_box,m.figure);
    const busyF=state.figBusy&&state.figBusy.has(m.id);
    const btn=!hasAI()?"":!fh?(isGeoText(fullQ(m))?`<button class="btn small" data-act="fig" ${busyF?"disabled":""}>${busyF?"正在画图…":"画图"}</button>`:"")
      :`<button class="loc" data-act="fig" ${busyF?"disabled":""} style="align-self:flex-end">${busyF?"正在重画…":"图不对？重画"}</button>`;
    return {fh,btn};
  };
  const partBody=(m,inGroup)=>{
    const v=vinfo(m.verdict);const sims=m.similar||[];const g=state.genBusy.has(m.id);
    const {fh,btn}=inGroup?{fh:"",btn:""}:figBlock(m);
    return `<input type="checkbox" class="sel" aria-label="选择这道题" ${state.selected.has(m.id)?"checked":""} style="width:18px;height:18px;margin-top:3px;accent-color:var(--red)">
      <div class="q-body">
        <div class="q-meta">${m.student?`<span class="chip" style="color:var(--ink);font-weight:500">${esc(m.student)}</span>`:""}${inGroup?`<span class="q-no">${esc(m.no||"")}</span>`:`<span class="chip">${esc(m.subject)}</span>`}<span class="chip ${v.cls}">${v.label}</span>${m.error_type?`<span class="chip">${esc(m.error_type)}</span>`:""}${m.mastered?`<span class="chip ok">已掌握</span>`:""}
          ${inGroup?"":`<span class="hint" style="margin-left:auto">${esc(fmtDate(m.created_at))} · ${esc(m.source||"")}${m.no?` · 第 ${esc(m.no)} 题`:""}</span>`}</div>
        ${!inGroup&&m.stem?stemHtml(m.group_no,m.stem):""}
        ${qWithFig(`<p class="q-text">${mt(m.question)}</p>`,fh,btn)}
        <dl class="ans"><div><dt>当时的作答</dt><dd class="wavy">${mt(m.student_answer||"（空）")}</dd></div>${hideAns()?`<div><dt>提示</dt><dd>${m.hint?mt(m.hint):`<span class="hint">答案已隐藏，去「订正」页看提示</span>`}</dd></div>`:`<div><dt>正确答案</dt><dd class="right">${mt(m.correct_answer)}</dd></div>`}</dl>
        ${m.explanation&&!hideAns()?`<details class="fold"><summary>解析</summary><div><p class="expl">${mt(m.explanation)}</p></div></details>`:""}
        ${sims.length?`<details class="fold"><summary>类题 · ${sims.length} 道</summary><div><ol class="sims">${sims.map((s,i)=>`<li class="sim"><div class="sim-h">类题 ${i+1}</div>${qWithFig(`<p>${mt(s.question)}</p>`,figureSvg(s.figure))}${hideAns()?"":`<details><summary>看答案</summary><p><b>${mt(s.answer)}</b>${s.explanation?"\n"+mt(s.explanation):""}</p></details>`}</li>`).join("")}</ol></div></details>`:""}
        <div class="q-foot"><div class="tags">${(m.knowledge_points||[]).map(k=>`<span class="chip">${esc(k)}</span>`).join("")}</div>
          <div class="m-actions">
            ${m.image_id?`<button class="btn small" data-act="img">看原图</button>`:""}
            <button class="btn small red" data-act="gen" ${g||busy||!hasAI()?"disabled":""}>${g?"生成中…":(sims.length?"再出类题":"生成类题")}</button>
            <button class="btn small" data-act="master">${m.mastered?"取消掌握":"已掌握"}</button>
            <button class="btn small" data-act="del">删除</button>
          </div></div>
      </div>`;
  };
  /* 同一道大题还剩两个以上小问时合成一张卡片：头上是共用题干和配图，下面一问一块；只剩一问时按普通卡片显示（带着题干） */
  const cards=groupUnits(list).map(u=>{
    const m=u[0];
    if(u.length===1)return `<article class="panel mcard${m.mastered?" done":""}" data-id="${m.id}">${partBody(m,false)}</article>`;
    const figOwner=u.find(x=>x.figure||x.figure_box)||m;const {fh,btn}=figBlock(figOwner);
    return `<article class="panel mgroup">
      <div class="g-head" data-id="${figOwner.id}">
        <div class="q-meta"><span class="chip">${esc(m.subject)}</span><span class="chip">${u.length} 个小问</span><span class="hint" style="margin-left:auto">${esc(fmtDate(m.created_at))} · ${esc(m.source||"")}</span></div>
        ${qWithFig(m.stem?stemHtml(m.group_no,m.stem):"",fh,btn)}
      </div>
      ${u.map(x=>`<div class="mcard mpart${x.mastered?" done":""}" data-id="${x.id}">${partBody(x,true)}</div>`).join("")}
    </article>`;
  }).join("");

  const focusId=document.activeElement&&document.activeElement.id;
  const caret=focusId==="fq"?$("#fq").selectionStart:null;
  body.innerHTML=filtersHtml+bulkHtml+(list.length?`<div class="mlist">${cards}</div>`:`<div class="panel empty"><p>没有符合条件的错题。</p></div>`);
  if(focusId&&$("#"+focusId)){const el=$("#"+focusId);el.focus();if(caret!=null)try{el.setSelectionRange(caret,caret)}catch(e){}}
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
        const add=(Array.isArray(it.similar)?it.similar:[]).filter(s=>s&&s.question).slice(0,k).map(s=>({question:String(s.question),answer:String(s.answer??""),explanation:String(s.explanation??""),figure:cleanFigure(s.figure),created_at:Date.now()}));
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
  const body=items.map((m,i)=>{
    const n=i+1;
    const ans=`<div class="a"><span class="k">正确答案</span>${p(m.correct_answer)}${m.explanation?`<span class="k">解析</span>${p(m.explanation)}`:""}</div>`;
    if(o.ans==="end")ansEnd.push(`<div class="ae"><h3>${n}.</h3>${ans}${o.sim?(m.similar||[]).map((s,j)=>`<div class="a"><span class="k">类题 ${n}.${j+1}</span>${p(s.answer+(s.explanation?"　"+s.explanation:""))}</div>`).join(""):""}</div>`);
    const sims=o.sim&&(m.similar||[]).length?`<div class="sims"><div class="k">类题</div>${m.similar.map((s,j)=>`<div class="sim"><b>${n}.${j+1}</b>${qWithFig(p(s.question),figureSvg(s.figure))}<div class="blank"></div>${o.ans==="inline"?`<div class="sa">答案：${mt(s.answer,"mathml")}${s.explanation?"　"+mt(s.explanation,"mathml"):""}</div>`:""}</div>`).join("")}</div>`:"";
    return `<section class="item"><h2><span class="no">${n}</span>${esc(m.subject)}${(m.knowledge_points||[]).length?`<small>${esc(m.knowledge_points.join("、"))}</small>`:""}</h2>
      ${m.source||m.student?`<div class="src">${m.student?esc(m.student)+" · ":""}${esc(m.source||"")}${m.no?` · 第 ${esc(m.no)} 题`:""}${m.error_type?` · 错因：${esc(m.error_type)}`:""}</div>`:""}
      ${(()=>{const fig=figOf(imgs[m.image_id],m.img_ar,m.figure_box,m.figure);
        if(!m.stem)return qWithFig(p(m.question),fig);
        const first=!i||items[i-1].group_id!==m.group_id;
        return (first?`<div class="stem"><span class="k">${m.group_no&&!/^大题/.test(m.group_no)?"第 "+esc(m.group_no)+" 题":"大题"}（各小问共用）</span>${qWithFig(p(m.stem),fig)}</div>`:"")+p(m.question)})()}${o.img&&imgs[m.image_id]?annoHtml(imgs[m.image_id],[{i:0,no:m.no||"",verdict:m.verdict||"wrong",box:m.box,error_box:m.error_box}],"作业原图").replace(/<button type="button" class="hl/g,'<span class="hl').replace(/<\/span><\/button>/g,"</span></span>"):""}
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
