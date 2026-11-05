/* 批改作业：提示词、批改流程、几何配图、原图标注与截取 */
"use strict";
/* ---------------- grading ---------------- */
function gradePrompt(pageDims,text,opts,focus){
  const lines=[];
  lines.push("你是一位经验丰富、认真细致的老师，正在批改学生的作业。");
  if(pageDims.length)lines.push(`附件是学生作业的 ${pageDims.length} 张图片，按顺序依次是：${pageDims.map(d=>`第 ${d.n} 张（宽 ${d.w} 像素、高 ${d.h} 像素）`).join("，")}。`);
  if(opts.merge&&pageDims.length>1)lines.push("这几张图片是连在一起的同一份作业：一道大题可能跨了好几页，后面页上的小问会用到前面页的已知条件和图，请把几页连起来读题。跨页的大题照常按小问逐一给出，每一问的 page 填这一问所在的那一页。");
  if(focus&&pageDims.length>1)lines.push(`【这次只批改第 ${focus} 张图片上的题目和小问】其他图片同时在批改，附上它们只是为了让你看到完整的题干、已知条件和图；其他图片上的题和小问一律不要输出。如果第 ${focus} 张图片上只有题干、没有要作答的题，就返回 {"questions":[]}。`);
  if(text)lines.push("学生提交的文字内容如下：\n<<<\n"+text.slice(0,60000)+"\n>>>");
  lines.push("科目："+(opts.subject||"请自行判断")+"。年级："+(opts.grade||"未指定")+"。");
  if(opts.key)lines.push("老师提供的参考答案或批改要求（以此为准）：\n<<<\n"+opts.key.slice(0,20000)+"\n>>>");
  lines.push(`任务：
1. 逐题识别题目和学生的作答，照原样转写；看不清的地方写“[看不清]”。题号沿用作业上的题号。
2. 自己独立把每道题做一遍，再判断学生的作答：correct=完全正确，partial=部分正确，wrong=错误，blank=未作答。不要因为学生写了答案就默认它对。
3. 做错（含部分正确、未作答）的题给出正确答案和简明解析：只写关键步骤，点明错在哪一步、为什么错，一般不超过 150 字。答对的题 correct_answer 只写最终答案，explanation 填 ""。整份结果要尽量精简，题目多时更要简短，免得输出太长被截断。
4. 主观题（作文、简答）按要点判断，partial 时说明缺什么。
${MATH_RULE}
${LEVEL_RULE(opts.grade)}

只输出一个 JSON 对象，不要其他文字，格式：
{"subject":"数学","title":"一句话概括这份作业，如：七年级有理数混合运算练习","summary":"整体评语 1-2 句，指出主要问题",
 "questions":[{"no":"1","page":1,"box":[40,120,980,260],"error_box":[620,180,760,240],"question":"完整题目","student_answer":"学生的答案","verdict":"wrong","correct_answer":"正确答案","explanation":"解析与错因","knowledge_points":["有理数乘方"],"error_type":"计算错误","hint":"先检查 $(-3)^2$ 的符号","group":"","stem":""}]}
page 填题目所在图片的编号（上面给出的编号；纯文字题填 0）。
一道大题下面分了 (1)(2)、①② 这样的小问时：每个小问单独作为一题输出，no 写完整的小问编号（如“51(1)②”）；question 只写这一小问本身；group 填大题题号（如“51”，作业上没有题号就写“大题1”“大题2”区分）；stem 原样转写大题开头各小问共用的已知条件和说明（不含任何小问），同一道大题每个小问的 stem 都完全一样。小问里又给了新条件（如“（2）如图2，当D在BC延长线上…”）就写进这一小问的 question。独立的普通题目 group 和 stem 都填 ""。
${BOX_RULES}
error_type 从以下选一个：概念不清、计算错误、审题错误、方法错误、书写规范、知识遗漏、未作答；答对的题填 ""。
knowledge_points 写 1-3 个具体知识点。
hint 给做错（含部分正确、未作答）的题写一句启发提示：点出该回头检查哪一步、该用什么定理或思路，引导学生自己改对；绝不能写出答案、关键结果或完整步骤。答对的题 hint 填 ""。
如果内容不是作业或认不出任何题目，返回 {"questions":[],"summary":"说明原因"}。`);
  return lines.join("\n\n");
}

/* 回复被截断时，接着批的要求 */
const contPrompt=done=>`\n\n【接着批】这一页的结果太长，上一次输出到一半被截断了。已经完整批改的题：${done}。请接着把这一页剩下的题批完：从紧跟在这些题后面的那一题开始，按作业上的顺序往下，已经批过的题不要再输出。输出格式和上面完全一样（summary 可以留空）。如果这一页已经没有剩下的题，返回 {"questions":[]}。`;
/* 批一页（同一份作业的其他页一起附上做参考，只批 focus 这一页）。回复被截断就接着批，最多续 3 次。班级作业的 AI 批改用它。
   pages: [{blob,n}]；没有图片时 pages 为空，只批 text。返回 {questions, meta, partial} */
async function gradeFocusPage({pages,focus,text,opts,prov,signal}){
  for(const p of pages)if(!p.w){const d=await prepImage(p.blob);p.w=d.w;p.h=d.h}
  const key=q=>String(q.no??"").trim()||String(q.question||"").slice(0,30);
  const ask=async extra=>{
    const prompt=gradePrompt(pages.map(p=>({n:p.n,w:p.w,h:p.h})),text,opts,pages.length>1?focus:0)+(extra||"");
    try{return {res:await aiStream(prompt,{signal,provider:prov,images:pages.length?pages.map(p=>p.blob):undefined}),cut:false}}
    catch(e){
      const saved=e&&e.code==="invalid_json"&&e.raw?extractArrayObjects(e.raw,"questions").filter(q=>q&&q.question):[];
      if(saved.length)return {res:{questions:saved},cut:true,err:e};
      throw e;
    }
  };
  let r=await ask("");
  const meta={subject:r.res.subject||"",title:r.res.title||"",summary:r.res.summary||""};
  let items=(Array.isArray(r.res.questions)?r.res.questions:[]).filter(q=>q&&q.question);
  for(let round=1;r.cut&&round<=3;round++){
    try{r=await ask(contPrompt(items.map(key).join("、")))}catch(e){if(e&&e.code==="cancelled")throw e;r={res:{questions:[]},cut:true,err:e};break}
    const seen=new Set(items.map(key));
    const more=(Array.isArray(r.res.questions)?r.res.questions:[]).filter(q=>q&&q.question&&!seen.has(key(q)));
    items=items.concat(more);if(!more.length)break;
  }
  if(r.cut)reportError("grade",`班级作业第 ${focus||1} 页接着批后结果仍不完整，已保留 ${items.length} 题`,r.err);
  if(focus)items.forEach(q=>{q.page=focus});
  return {questions:items,meta,partial:r.cut};
}

async function runGrade(retry){
  if(state.grading)return;
  const prov=$("#gradeProv").value;if(!provById(prov)){setStatus("还没有可用的 AI 接口。请先到「设置」里添加一个。",true);return}
  let pages,text,opts,merging=false,ctx=null;
  if(retry&&state.result&&state.result.failed&&state.result.failed.length){
    // 只重批上次失败的页，结果合并进当前批改
    merging=true;pages=state.result.failed;text=state.result.failedText||"";opts=state.result.opts||{};ctx=state.result.ctxPages||null;
  }else{
    pages=[];state.files.forEach(f=>f.pages.forEach(p=>pages.push({blob:p.blob,preview:p.preview,name:f.name})));
    text=[$("#pasteText").value.trim(),...state.files.filter(f=>f.kind==="text").map(f=>`【${f.name}】\n${f.text}`)].filter(Boolean).join("\n\n");
    if(state.files.some(f=>f.busy)){setStatus("文件还在处理中，请稍等。");return}
    if(!pages.length&&!text){setStatus("先上传作业，或粘贴题目文字。",true);return}
    opts={subject:$("#subject").value,grade:$("#grade").value,key:$("#answerKey").value.trim(),merge:pages.length>1&&$("#mergePages").checked};
    pages.forEach((p,i)=>{p.n=i+1});
  }
  if(pages.length&&!provById(prov).vision){setStatus(`「${provById(prov).name}」不支持图片。请换一个识图模型，或改为粘贴文字题目。`,true);return}

  // 每页一个任务，几页同时批；粘贴的文字跟第一个任务一起。
  // 勾了“合起来批改”：仍然每页一个任务同时批，但每个任务都附上同一组（最多 8 页）的所有页，只批自己那一页上的小问，
  // 这样后面页的小问能看到前面页的题干，又不用一个任务从头做到尾
  if(opts.merge&&!ctx)ctx=pages;
  const ctxOf=p=>{if(!opts.merge)return [p];const i=ctx.findIndex(x=>x.n===p.n);const s=Math.floor(Math.max(0,i)/8)*8;return ctx.slice(s,s+8)};
  const jobs=pages.length?pages.map((p,i)=>({pages:ctxOf(p),focus:p.n,text:i===0?text:"",preview:p.preview,label:`第 ${p.n} 页`,status:"queued",items:[],think:0}))
    :[{pages:[],text,preview:null,label:"文字作业",status:"queued",items:[],think:0}];
  const conc=Math.max(1,Math.min(8,(me&&me.prefs&&me.prefs.concurrency)||3));
  const L={jobs,conc,t0:Date.now()};
  state.grading=true;state.gradeCtl=new AbortController();const signal=state.gradeCtl.signal;
  $("#gradeBtn").disabled=true;$("#stopBtn").hidden=false;setStatus("");
  startLive(L);
  let meta={},idx=0;
  const applyRes=(j,res)=>{
    if(!res||typeof res!=="object")return;
    if(!meta.subject&&res.subject)meta.subject=String(res.subject);
    if(!meta.title&&res.title)meta.title=String(res.title);
    if(res.summary&&!meta.summary)meta.summary=String(res.summary);
    j.items=(Array.isArray(res.questions)?res.questions:[]).filter(q=>q&&q.question);
    if(j.focus)j.items.forEach(q=>{q.page=j.focus});
  };
  /* 问一次 AI。回复被截断（最大输出长度到了）时不算失败：把已经完整写出来的题收下，标记 cut，交给下面接着批 */
  const askOnce=async(j,extra,prev)=>{
    const prompt=gradePrompt(j.pages.map(p=>({n:p.n,w:p.w,h:p.h})),j.text,opts,j.pages.length>1?j.focus:0)+(extra||"");
    j.status="thinking";let last=0;
    try{
      const res=await aiStream(prompt,{signal,provider:prov,images:j.pages.length?j.pages.map(p=>p.blob):undefined,
        onText:({text:t,think})=>{
          j.think=think;
          if(t){j.status="writing";const now=Date.now();if(now-last>250){last=now;j.items=prev.concat(extractArrayObjects(t,"questions"))}}
        }});
      return {res,cut:false};
    }catch(e){
      const saved=e&&e.code==="invalid_json"&&e.raw?extractArrayObjects(e.raw,"questions").filter(q=>q&&q.question):[];
      if(saved.length)return {res:{questions:saved},cut:true,err:e};
      throw e;
    }
  };
  const qKey=q=>String(q.no??"").trim()||String(q.question||"").slice(0,30);
  const runJob=async j=>{
    j.status="sending";paintLive(L);
    try{
      for(const p of j.pages){const d=await prepImage(p.blob);p.w=d.w;p.h=d.h}
      let r=await askOnce(j,"",[]);
      applyRes(j,r.res);
      // 被截断了就另开一次接着批：告诉 AI 哪些题已经批完，从下一题接着写，最多再开 3 次
      const label=j.label;
      for(let round=1;r.cut&&round<=3;round++){
        j.label=`${label}（接着批第 ${round} 次）`;paintLive(L);
        const done=j.items.map(qKey).join("、");
        try{
          r=await askOnce(j,contPrompt(done),j.items);
        }catch(e){if(e&&e.code==="cancelled")throw e;r={res:{questions:[]},cut:true,err:e};break}
        const seen=new Set(j.items.map(qKey));
        const more=(Array.isArray(r.res.questions)?r.res.questions:[]).filter(q=>q&&q.question&&!seen.has(qKey(q)));
        if(j.focus)more.forEach(q=>{q.page=j.focus});
        j.items=j.items.concat(more);
        if(!more.length)break;
      }
      j.label=label;
      if(r.cut){j.partial=true;reportError("grade",`${label} 接着批后结果仍不完整，已保留 ${j.items.length} 题`,r.err)}
      j.status="done";
    }catch(e){
      if(e&&e.code==="cancelled"){j.status="queued";throw e}
      j.status="error";j.err=errText(e,"grade");
    }
    paintLive(L);
  };
  const worker=async()=>{while(idx<jobs.length&&!signal.aborted){const j=jobs[idx++];await runJob(j)}};
  try{
    await Promise.all(Array.from({length:Math.min(conc,jobs.length)},()=>worker().catch(e=>{if(!(e&&e.code==="cancelled"))throw e})));
    if(signal.aborted)throw {code:"cancelled"};
    clearInterval(liveTimer);
    const dimOf=n=>{const p=pages.find(x=>x.n===n);return p?[p.w,p.h]:[0,0]};
    const all=[];jobs.forEach(j=>j.items.forEach(q=>all.push(q)));
    const questions=all.map(q=>({
      no:String(q.no??"").trim()||"?",page:Number(q.page)||0,question:String(q.question),
      box:normBox(q.box,...dimOf(Number(q.page)||0)),error_box:VERDICT[q.verdict]&&q.verdict!=="correct"?normBox(q.error_box,...dimOf(Number(q.page)||0)):null,
      figure_box:null,figure:null,
      student_answer:String(q.student_answer??""),correct_answer:String(q.correct_answer??""),
      verdict:VERDICT[q.verdict]?q.verdict:"wrong",explanation:String(q.explanation??""),
      knowledge_points:strArr(q.knowledge_points),error_type:String(q.error_type??""),
      group:String(q.group??"").trim().slice(0,40),stem:String(q.stem??"").trim().slice(0,6000),hint:String(q.hint??"").trim().slice(0,600)}));
    /* 几页同时批时，同一道大题的小问来自不同任务，AI 起的大题号可能不一样：按题干开头对齐成同一道大题 */
    const stemKey=t=>String(t||"").replace(/[\s$\\{}，。、,.；;：:（）()]/g,"").slice(0,24);
    const canon={};
    [...(merging?state.result.questions:[]),...questions].forEach(q=>{const k=q.stem&&stemKey(q.stem);if(!k)return;const c=canon[k]||(canon[k]={group:q.group||"大题1",stem:q.stem});q.group=c.group;q.stem=c.stem});
    const failedJobs=jobs.filter(j=>j.status==="error");
    let result;
    if(merging){
      result=state.result;
      questions.forEach(q=>result.questions.push(q));
      result.questions.sort((a,b)=>a.page-b.page);
      pages.forEach(p=>{if(!result.pages.some(x=>x.n===p.n))result.pages.push({n:p.n,preview:p.preview,ar:p.w&&p.h?Math.round(p.w/p.h*10000)/10000:null})});
      result.pages.sort((a,b)=>a.n-b.n);
    }else{
      result={subject:opts.subject||meta.subject||"其他",grade:opts.grade,title:meta.title||"作业批改",summary:"",opts,
        questions,pages:pages.map(p=>({n:p.n,preview:p.preview,ar:p.w&&p.h?Math.round(p.w/p.h*10000)/10000:null})),created_at:Date.now(),imageIds:{}};
    }
    result.failed=failedJobs.map(j=>j.pages.find(p=>p.n===j.focus)).filter(Boolean);
    if(opts.merge)result.ctxPages=ctx;
    result.failedText=failedJobs.map(j=>j.text).filter(Boolean).join("\n\n");
    result.failNote=failedJobs.length?failedJobs.map(j=>`${j.label}：${j.err}`).join("；"):"";
    // 评语：按错因汇总
    const qs=result.questions,wrongAll=qs.filter(q=>q.verdict!=="correct");
    const et={};wrongAll.forEach(q=>{if(q.error_type)et[q.error_type]=(et[q.error_type]||0)+1});
    const top=Object.entries(et).sort((a,b)=>b[1]-a[1]).slice(0,3).map(([k,n])=>`${k} ${n} 题`).join("、");
    result.summary=!qs.length?"":wrongAll.length?`共 ${countText(qs,qUnit)}，做错 ${countText(wrongAll,qUnit)}${top?`，主要是${top}`:""}。${meta.summary&&!merging?"\n"+meta.summary:""}`:`共 ${countText(qs,qUnit)}，全部正确。`;
    state.result=result;state.grading=false;
    if(!qs.length){renderResults();setStatus(result.failNote||meta.summary||"没有识别到题目，请换一张更清晰的照片。",true);return}
    let added=0;
    const addedQs=[];
    for(const q of questions.filter(q=>q.verdict!=="correct")){if(await addToBook(q,result,true)){added++;addedQs.push(q)}}
    renderResults();
    const partialNote=jobs.filter(j=>j.partial).map(j=>j.label).join("、");
    setStatus([result.failNote?`有 ${failedJobs.length} 页没批成（${result.failNote}）。可以点结果上方的“重批失败的页”。`:"",
      partialNote?`${partialNote}的结果太长被截断了，已保留读出来的题，最后几题可能没有。题目多的话，可以在「设置」里给这个接口填大一点的“最大输出长度”（如 16000）。`:""].filter(Boolean).join(" "),!!(result.failNote||partialNote));
    const sec=Math.round((Date.now()-L.t0)/1000);
    if(added)toast(`批完了，用时 ${sec} 秒。已把 ${countText(addedQs,qUnit).replace(" 题"," 道错题")}收进错题本`,"去看看",()=>go("book"));
    else if(!wrongAll.length)toast(`全对！用时 ${sec} 秒`);
    if(!merging){state.files=[];renderThumbs();$("#pasteText").value=""}
    drawFiguresAfter(result,questions);
  }catch(e){
    clearInterval(liveTimer);state.grading=false;
    setStatus(errText(e,"grade"),e&&e.code!=="cancelled");
    renderResults();
  }finally{
    clearInterval(liveTimer);state.grading=false;$("#gradeBtn").disabled=false;$("#stopBtn").hidden=true;
  }
}
/* 批改完再给做错的几何题画图，不拖慢批改 */
async function drawFiguresAfter(result,questions){
  const sameGroup=(a,b)=>a.group&&a.group===b.group&&a.stem===b.stem;
  const todo=questions.filter((q,i)=>q.verdict!=="correct"&&!q.figure&&isGeoText(fullQ(q))&&!questions.slice(0,i).some(o=>o.verdict!=="correct"&&sameGroup(o,q)));
  if(!todo.length)return;
  const prov=provFor("gen")||provFor("grade");if(!provById(prov))return;
  todo.forEach(q=>q._figPending=true);if(state.result===result)renderResults();
  let i=0;
  const work=async()=>{
    while(i<todo.length){
      const q=todo[i++];
      try{
        const res=await aiStream(`请按题干为下面这道题画一张配图。\n题目：${fullQ(q)}\n用 figure 描述图形；题目不需要图就把 figure 填 null。\n${FIG_SPEC}\n只输出 JSON：{"figure":{...}}`,{provider:prov});
        const fg=cleanFigure(res&&res.figure);
        if(fg)for(const o of questions.filter(o=>o===q||(o.verdict!=="correct"&&!o.figure&&sameGroup(o,q)))){o.figure=fg;if(o._mid){try{await Store.update(o._mid,{figure:fg})}catch(e){}}}
      }catch(e){}
      q._figPending=false;if(state.result===result&&!state.grading)renderResults();
    }
  };
  await Promise.all([work(),work(),work()]);
}
async function addToBook(q,result,silent){
  if(q._mid)return false;
  let image_id=null;
  if(q.page>0){
    if(result.imageIds[q.page]===undefined){
      const pg=result.pages.find(p=>p.n===q.page);
      result.imageIds[q.page]=pg&&pg.preview?await Store.saveImage(pg.preview):null;
    }
    image_id=result.imageIds[q.page]||null;
  }
  const pg=result.pages.find(p=>p.n===q.page);
  const m={id:newId("m"),subject:result.subject,grade:result.grade||"",source:result.title,no:q.no,
    question:q.question,student_answer:q.student_answer,correct_answer:q.correct_answer,explanation:q.explanation,
    verdict:q.verdict,knowledge_points:q.knowledge_points,error_type:q.error_type||(q.verdict==="blank"?"未作答":""),
    image_id,box:image_id?q.box||null:null,error_box:image_id?q.error_box||null:null,img_ar:image_id&&pg?pg.ar||null:null,figure_box:image_id?q.figure_box||null:null,figure:q.figure||null,created_at:Date.now(),mastered:false,similar:[],
    group_id:q.group?`g${result.created_at}-${q.group}`:"",group_no:q.group||"",stem:q.stem||"",hint:q.hint||""};
  try{await Store.add(m);q._mid=m.id;return true}
  catch(e){if(!silent)toast(e&&e.message?e.message:"没能保存这道错题，请重试");return false}
}

function showProgress(sub){
  $("#results").innerHTML=`<div class="panel progress"><div class="pen-anim" aria-hidden="true">红笔</div><h2 id="progTitle">正在批改…</h2>
  <p class="hint">${esc(sub||"AI 会先自己把每道题做一遍，再逐题判对错。通常需要 20–90 秒。")}</p><div class="stream" id="progStream"></div></div>`;
  clearInterval(window.__progT);const t0=Date.now();
  window.__progT=setInterval(()=>{const el=$("#progStream");if(!el||!state.grading){clearInterval(window.__progT);return}el.textContent="已用时 "+Math.round((Date.now()-t0)/1000)+" 秒"},1000);
}
function updateProgress(t,s){if(t!=null&&$("#progTitle"))$("#progTitle").textContent=t;if(s!=null&&$("#progStream"))$("#progStream").textContent=s}

const EXAMPLE={example:true,subject:"数学",title:"七年级 · 有理数与方程小测",summary:"基础运算和方程掌握得不错。主要问题是乘方的符号和应用题审题：(−3)² 结果为正，周长要先除以 2 才是长加宽。",
  questions:[
    {no:"1",verdict:"correct",question:"解方程：2x + 5 = 17",student_answer:"x = 6",correct_answer:"x = 6",explanation:"",knowledge_points:["一元一次方程"],error_type:""},
    {no:"2",verdict:"wrong",question:"计算：(−3)² − 2 × (−4)",student_answer:"1",correct_answer:"17",explanation:"(−3)² = 9（负数的偶次方是正数），−2 × (−4) = +8，所以 9 + 8 = 17。\n错因：把 (−3)² 算成了 −9。",knowledge_points:["有理数乘方","符号法则"],error_type:"计算错误"},
    {no:"3",verdict:"correct",question:"因式分解：x² − 5x + 6",student_answer:"(x − 2)(x − 3)",correct_answer:"(x − 2)(x − 3)",explanation:"",knowledge_points:["十字相乘法"],error_type:""},
    {no:"4",verdict:"wrong",question:"一个长方形的长比宽多 3 cm，周长是 26 cm，求它的面积。",student_answer:"设宽为 x，x + x + 3 = 26，x = 11.5，面积 = 11.5 × 14.5 = 166.75 cm²",correct_answer:"40 cm²",explanation:"周长 = 2 ×（长 + 宽），所以 2(x + x + 3) = 26，x = 5，长 8 cm，面积 5 × 8 = 40 cm²。\n错因：把周长直接当成了长与宽的和。",knowledge_points:["一元一次方程应用","长方形周长"],error_type:"审题错误"}
  ]};

/* 在原图上画批改记号：对的题打 ✓，错的题把出错位置框出来高亮 */
function annoHtml(src,marks,alt){
  const pct=v=>(v*100).toFixed(2)+"%";
  const parts=[];
  for(const m of marks){
    const v=m.verdict;
    if(v==="correct"){
      if(!m.box)continue;
      parts.push(`<span class="okm" data-mi="${m.i}" style="left:${pct(m.box[2])};top:${pct(m.box[1])}" aria-hidden="true">✓</span>`);
      continue;
    }
    const hb=m.error_box||m.box;if(!hb)continue;
    if(m.error_box&&m.box)parts.push(`<span class="qarea" style="left:${pct(m.box[0])};top:${pct(m.box[1])};width:${pct(m.box[2]-m.box[0])};height:${pct(m.box[3]-m.box[1])}"></span>`);
    const cls=v==="partial"?"part":"";const low=hb[1]<0.05?" low":"";
    const label=`第 ${m.no} 题 ${v==="partial"?"半对":v==="blank"?"未作答":"✗"}`;
    parts.push(`<button type="button" class="hl ${cls}${low}" data-mi="${m.i}" data-jump="${m.i}" aria-label="${esc(label)}，查看这道题" style="left:${pct(hb[0])};top:${pct(hb[1])};width:${pct(hb[2]-hb[0])};height:${pct(hb[3]-hb[1])}"><span class="tag">${esc(label)}</span></button>`);
  }
  return `<div class="anno"><img src="${src}" alt="${esc(alt||"作业原图")}">${parts.join("")}</div>`;
}
function flashMark(scope,i){
  const els=$$(`.anno [data-mi="${i}"]`,scope);if(!els.length)return false;
  els[0].scrollIntoView({behavior:"smooth",block:"center"});
  els.forEach(e=>{e.classList.remove("flash");void e.offsetWidth;e.classList.add("flash")});
  return true;
}
/* ---------------- 几何配图 ----------------
   两种来源：1) 从作业原图里截出题目自带的图（figure_box）；
            2) AI 用坐标描述图形（figure），这里画成 SVG。类题和没有原图的题用这种。 */
const FIG_SPEC=`figure 用坐标描述图形，格式：
{"points":{"A":[0,4],"B":[0,0],"C":[4,0]},"segments":[["A","B"],["B","C"],["A","C","dash"]],"polygons":[{"points":["A","B","C"],"shade":true}],"circles":[{"center":"O","r":2}],"right_angles":[["A","B","C"]],"arcs":[]}
画图步骤：先读懂题意，确定每个点的坐标，保证题目给出的所有关系都成立（正方形四边相等且互相垂直、点在某条边上、中点、平行、垂直、对称等）；题目没给具体数值时，自己取一组让图形清楚、不重叠的数值；点不要挤在一起：在满足题意的前提下，任意两个有名字的点之间的距离至少是整张图宽度的 1/8（例如圆画大一些、交点和垂足不要贴着端点或圆心）；“连接AG”这类辅助线要画出来；求阴影面积的题要把阴影部分用 polygons 标出来。
规则：坐标系 y 轴向上；字母必须和题目里的一致，一个都不能少；虚线在线段末尾加 "dash"；阴影部分用 polygons 的 shade:true；直角标记 right_angles 写 [边上一点, 直角顶点, 另一边上一点]；不需要的字段可以省略。`;
const isGeoText=t=>/如图|图中|△|∠|⊙|三角形|正方形|长方形|矩形|菱形|平行四边形|梯形|多边形|圆心|半径|直径|弦|切线|线段|射线|垂直|平行|中点|对称|全等|相似|阴影|坐标系|抛物线|函数图象|[A-Z]{2}[⊥∥=]/.test(String(t||""));
function cleanFigure(f){
  if(!f||typeof f!=="object"||!f.points||typeof f.points!=="object")return null;
  const okName=n=>/^[A-Za-z0-9_'′₀-₉]{1,4}$/.test(n);
  const points={};let n=0;
  for(const [k,v] of Object.entries(f.points)){
    if(n>=40||!okName(k)||!Array.isArray(v))continue;
    const x=Number(v[0]),y=Number(v[1]);if(!Number.isFinite(x)||!Number.isFinite(y)||Math.abs(x)>1e4||Math.abs(y)>1e4)continue;
    points[k]=[x,y];n++;
  }
  if(n<2)return null;
  const has=k=>Object.prototype.hasOwnProperty.call(points,k);
  const segs=(Array.isArray(f.segments)?f.segments:[]).filter(s=>Array.isArray(s)&&has(s[0])&&has(s[1])).slice(0,80).map(s=>[s[0],s[1],s[2]==="dash"?"dash":""]);
  const polys=(Array.isArray(f.polygons)?f.polygons:[]).filter(p=>p&&Array.isArray(p.points)&&p.points.length>=3&&p.points.every(has)).slice(0,10).map(p=>({points:p.points.slice(0,20),shade:!!p.shade}));
  const circles=(Array.isArray(f.circles)?f.circles:[]).filter(c=>c&&has(c.center)&&Number(c.r)>0&&Number(c.r)<1e4).slice(0,6).map(c=>({center:c.center,r:Number(c.r)}));
  const rights=(Array.isArray(f.right_angles)?f.right_angles:[]).filter(r=>Array.isArray(r)&&r.length===3&&r.every(has)).slice(0,10);
  return {points,segments:segs,polygons:polys,circles,right_angles:rights};
}
function figureSvg(f,cap){
  f=cleanFigure(f);if(!f)return "";
  const P=f.points;const names=Object.keys(P);
  let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
  const grow=(x,y)=>{x0=Math.min(x0,x);y0=Math.min(y0,y);x1=Math.max(x1,x);y1=Math.max(y1,y)};
  names.forEach(k=>grow(...P[k]));
  f.circles.forEach(c=>{const [cx,cy]=P[c.center];grow(cx-c.r,cy-c.r);grow(cx+c.r,cy+c.r)});
  const W=260,H=210,pad=30;
  const sw=Math.max(x1-x0,1e-6),sh=Math.max(y1-y0,1e-6);
  const s=Math.min((W-2*pad)/sw,(H-2*pad)/sh);
  const ox=(W-sw*s)/2,oy=(H-sh*s)/2;
  const X=x=>+(ox+(x-x0)*s).toFixed(1),Y=y=>+(H-oy-(y-y0)*s).toFixed(1);
  const cx=names.reduce((a,k)=>a+P[k][0],0)/names.length,cy=names.reduce((a,k)=>a+P[k][1],0)/names.length;
  const out=[];
  f.polygons.forEach(p=>out.push(`<polygon points="${p.points.map(k=>X(P[k][0])+","+Y(P[k][1])).join(" ")}" class="${p.shade?"shade":"poly"}"/>`));
  f.circles.forEach(c=>out.push(`<circle cx="${X(P[c.center][0])}" cy="${Y(P[c.center][1])}" r="${(c.r*s).toFixed(1)}" class="ln"/>`));
  f.segments.forEach(([a,b,d])=>out.push(`<line x1="${X(P[a][0])}" y1="${Y(P[a][1])}" x2="${X(P[b][0])}" y2="${Y(P[b][1])}" class="ln${d?" dash":""}"/>`));
  f.right_angles.forEach(([a,v,b])=>{
    const vx=X(P[v][0]),vy=Y(P[v][1]);
    const u=(k)=>{const dx=X(P[k][0])-vx,dy=Y(P[k][1])-vy,l=Math.hypot(dx,dy)||1;return [dx/l*9,dy/l*9]};
    const [ax,ay]=u(a),[bx,by]=u(b);
    out.push(`<polyline points="${(vx+ax).toFixed(1)},${(vy+ay).toFixed(1)} ${(vx+ax+bx).toFixed(1)},${(vy+ay+by).toFixed(1)} ${(vx+bx).toFixed(1)},${(vy+by).toFixed(1)}" class="ra"/>`);
  });
  /* 字母放在经过这个点的线段之间最空的方向上 */
  const dirsAt=k=>{
    const ds=[];const [kx,ky]=P[k];
    const add=(ox,oy)=>{const dx=ox-kx,dy=oy-ky;if(Math.hypot(dx,dy)>1e-9)ds.push(Math.atan2(dy,dx))};
    f.segments.forEach(([a,b])=>{
      if(a===k)add(...P[b]);else if(b===k)add(...P[a]);
      else{const [ax,ay]=P[a],[bx,by]=P[b];const cr=(bx-ax)*(ky-ay)-(by-ay)*(kx-ax);const len=Math.hypot(bx-ax,by-ay);
        if(len>0&&Math.abs(cr)/len<1e-6*Math.max(1,len)){const t=((kx-ax)*(bx-ax)+(ky-ay)*(by-ay))/(len*len);if(t>0&&t<1){add(ax,ay);add(bx,by)}}}
    });
    f.polygons.forEach(p=>{const i=p.points.indexOf(k);if(i>=0){const n=p.points.length;add(...P[p.points[(i+1)%n]]);add(...P[p.points[(i+n-1)%n]])}});
    return ds;
  };
  const angGap=(a,b)=>{let d=Math.abs(a-b)%(2*Math.PI);return d>Math.PI?2*Math.PI-d:d};
  const S={};names.forEach(k=>{S[k]=[X(P[k][0]),Y(P[k][1])];out.push(`<circle cx="${S[k][0]}" cy="${S[k][1]}" r="2.2" class="pt"/>`)});
  const segScr=f.segments.map(([a,b])=>[...S[a],...S[b]]);
  const segDist=(x,y,[ax,ay,bx,by])=>{const dx=bx-ax,dy=by-ay,l2=dx*dx+dy*dy;const t=l2?Math.max(0,Math.min(1,((x-ax)*dx+(y-ay)*dy)/l2)):0;return Math.hypot(x-ax-t*dx,y-ay-t*dy)};
  /* 点挨得近时字母容易叠在一起：先放最挤的点；每个字母避开别的点、已放好的字母、不经过它的线段和画面边缘，实在挤就往外挪一点 */
  const placed=[];
  const crowd=k=>names.filter(o=>o!==k&&Math.hypot(S[o][0]-S[k][0],S[o][1]-S[k][1])<30).length;
  names.filter(k=>!k.startsWith("_")).sort((a,b)=>crowd(b)-crowd(a)).forEach(k=>{
    const [px,py]=S[k];const ds=dirsAt(k);const away=Math.atan2(P[k][1]-cy,P[k][0]-cx);
    const hw=4.5*k.length+2,hh=7;
    let best=null,score=-Infinity;
    for(const r of [13,19,26])for(let i=0;i<16;i++){
      const a=-Math.PI+i*Math.PI/8;
      const lx=px+Math.cos(a)*r,ly=py-Math.sin(a)*r;
      const gap=ds.length?Math.min(...ds.map(d=>angGap(a,d))):Math.PI;
      let sc=gap+0.35*(Math.PI-angGap(a,away))/Math.PI-(r-13)*0.05;
      names.forEach(o=>{if(o===k)return;const ox=S[o][0]-lx,oy=S[o][1]-ly;
        if(Math.abs(ox)<hw+3&&Math.abs(oy)<hh+3)sc-=3;
        else if(Math.hypot(ox,oy)<r+6)sc-=1.5}); // 字母离别的点比离自己的点还近，会看错是哪个点
      placed.forEach(([qx,qy,qw])=>{if(Math.abs(qx-lx)<qw+hw+1&&Math.abs(qy-ly)<2*hh)sc-=3});
      segScr.forEach(sg=>{if(segDist(lx,ly,sg)<hh)sc-=1});
      if(lx-hw<1||lx+hw>W-1||ly-hh<1||ly+hh>H-1)sc-=2;
      if(sc>score){score=sc;best=[lx,ly]}
    }
    placed.push([best[0],best[1],hw]);
    out.push(`<text x="${best[0].toFixed(1)}" y="${(best[1]+5).toFixed(1)}" class="lb">${esc(k)}</text>`);
  });
  return `<svg class="figsvg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(cap||"题目配图")}">${out.join("")}</svg>`;
}
/* 从原图里截出题目自带的图 */
function figCropHtml(src,ar,b){
  ar=Number(ar);if(!src||!ar||!b)return "";
  const pad=0.01;
  const x0=Math.max(0,b[0]-pad),y0=Math.max(0,b[1]-pad*ar),x1=Math.min(1,b[2]+pad),y1=Math.min(1,b[3]+pad*ar);
  const bw=x1-x0,bh=y1-y0;if(bw<=0||bh<=0)return "";
  const pct=v=>(v*100).toFixed(3)+"%";
  return `<span class="figcrop" style="aspect-ratio:${((bw*ar)/bh).toFixed(4)}"><img src="${src}" alt="题目配图（原图截取）" loading="lazy" style="width:${pct(1/bw)};height:${pct(1/bh)};left:${pct(-x0/bw)};top:${pct(-y0/bh)}"></span>`;
}
/* 题干 + 配图 */
function figOf(src,ar,figure_box,figure){
  return figureSvg(figure);
}
function qWithFig(textHtml,figHtml,extra){
  if(!figHtml&&!extra)return textHtml;
  return `<div class="qfig-wrap">${textHtml}<div class="qfig">${figHtml||""}${extra||""}</div></div>`;
}
/* 给已有错题补画图：有原图就让 AI 找出原图里的图，没有就按题意画 */
async function drawFigureFor(m){
  const gp=provFor("grade"),p=provById(gp);
  let blob=null,d=null;
  if(m.image_id&&p&&p.vision){
    const url=await Store.getImage(m.image_id);
    if(url){blob=await (await fetch(url)).blob();d=await prepImage(blob)}
  }
  const prompt=`请按题干为下面这道题画一张配图${blob?"。附件是这道题所在的作业图片，上面如果有原图，可以参照它的形状和字母位置":""}。
题目：${fullQ(m)}
用 figure 描述图形；题目不需要图就把 figure 填 null。
${FIG_SPEC}
只输出 JSON：{"figure":{...}}`;
  const o={provider:blob?gp:(provFor("gen")||gp)};if(blob)o.images=[blob];
  const res=await aiJson(prompt,o);
  const patch={};
  const fg=cleanFigure(res&&res.figure);if(fg)patch.figure=fg;
  if(!patch.figure)throw {message:"AI 认为这道题不需要配图，或没能画出来。可以再点一次重试。"};
  await Store.update(m.id,patch);
  // 同一道大题的其他小问共用这张图
  if(m.group_id)for(const o of Store.mistakes.filter(o=>o.group_id===m.group_id&&o.id!==m.id)){try{await Store.update(o.id,patch)}catch(e){}}
  return patch;
}
/* 错题卡片上的原图截取：只截出这道题所在的区域，并把出错的地方标红 */
function cropHtml(src,m){
  const ar=Number(m.img_ar);const base=m.box||m.error_box;
  if(!src||!ar||!base)return "";
  const pad=0.015;
  let [x0,y0,x1,y1]=base;
  if(m.error_box){x0=Math.min(x0,m.error_box[0]);y0=Math.min(y0,m.error_box[1]);x1=Math.max(x1,m.error_box[2]);y1=Math.max(y1,m.error_box[3])}
  x0=Math.max(0,x0-pad);y0=Math.max(0,y0-pad*ar);x1=Math.min(1,x1+pad);y1=Math.min(1,y1+pad*ar);
  const bw=x1-x0,bh=y1-y0;if(bw<=0||bh<=0)return "";
  const ratio=(bw*ar)/bh;
  const pct=v=>(v*100).toFixed(3)+"%";
  const hb=m.verdict!=="correct"?(m.error_box||null):null;
  const hl=hb?`<span class="hl${m.verdict==="partial"?" part":""}" style="left:${pct((hb[0]-x0)/bw)};top:${pct((hb[1]-y0)/bh)};width:${pct((hb[2]-hb[0])/bw)};height:${pct((hb[3]-hb[1])/bh)};cursor:default"></span>`:"";
  return `<button type="button" class="crop anno" data-act="img" aria-label="查看完整原图" style="aspect-ratio:${ratio.toFixed(4)};width:min(100%,${Math.round(170*ratio)}px)">
    <img src="${src}" alt="这道题在作业上的样子" loading="lazy" style="position:absolute;max-width:none;width:${pct(1/bw)};height:${pct(1/bh)};left:${pct(-x0/bw)};top:${pct(-y0/bh)}">${hl}</button>`;
}
function renderResults(){
  const box=$("#results");
  const r=state.result||EXAMPLE;
  const qs=r.questions||[];
  const ok=qs.filter(q=>q.verdict==="correct").length;
  const head=`<div class="sheet-head"><div style="min-width:0">
      <div class="eyebrow">${r.example?'<span class="ex">示例</span>':""}${esc(r.subject||"")} · 共 ${countText(qs,qUnit)} · 错 ${countText(qs.filter(q=>q.verdict!=="correct"),qUnit)}</div>
      <h2>${esc(r.title)}</h2>${r.summary?`<p class="summary">${mt(r.summary)}</p>`:""}</div>
      ${qs.length?`<div class="stamp${r.example?"":" stamp-in"}" aria-label="得分 ${ok} / ${qs.length}"><span class="n">${ok}</span><span class="d">/${qs.length}</span></div>`:""}</div>`;
  const items=qs.map((q,i)=>{
    const v=vinfo(q.verdict);
    let act="";
    if(!r.example){
      if(q._mid)act=`<span class="added">✓ 已收进错题本 <button class="linkbtn" data-unadd="${i}">移出</button></span>`;
      else act=`<button class="btn small" data-add="${i}">加入错题本</button>`;
    }
    const prev=qs[i-1];
    const stemLi=q.stem&&!(prev&&prev.group===q.group&&prev.stem===q.stem)?`<li class="q-stem-li">${stemHtml(q.group,q.stem)}</li>`:"";
    return `${stemLi}<li class="q ${v.cls}" id="q-${i}"><div class="mark" aria-hidden="true">${v.mark}</div><div class="q-body">
      <div class="q-meta"><span class="q-no">第 ${esc(q.no)} 题</span><span class="chip ${v.cls}">${v.label}</span>${q.error_type?`<span class="chip">${esc(q.error_type)}</span>`:""}</div>
      ${(()=>{const pg=(r.pages||[]).find(p=>p.n===q.page);const figShown=q.stem&&qs.slice(0,i).some(o=>o.group===q.group&&o.stem===q.stem&&(o.figure||o.figure_box));
        return qWithFig(`<p class="q-text">${mt(q.question)}</p>`,figShown?"":figOf(pg&&pg.preview,pg&&pg.ar,q.figure_box,q.figure),q._figPending&&!q.figure?`<span class="fig-wait">正在画图…</span>`:"")})()}
      <dl class="ans"><div><dt>作答</dt><dd class="${q.verdict==="correct"?"":"wavy"}">${mt(q.student_answer||"（空）")}</dd></div>
      ${q.verdict==="correct"?"":hideAns()?`<div><dt>提示</dt><dd>${q.hint?mt(q.hint):`<span class="hint">答案已隐藏</span>`}</dd></div>`:`<div><dt>正确答案</dt><dd class="right">${mt(q.correct_answer)}</dd></div>`}</dl>
      ${q.explanation&&q.verdict!=="correct"&&!hideAns()?`<p class="expl">${mt(q.explanation)}</p>`:""}
      <div class="q-foot"><div class="tags">${(q.knowledge_points||[]).map(k=>`<span class="chip">${esc(k)}</span>`).join("")}</div>
        <div class="m-actions" style="align-items:center">${q.page>0&&(q.box||q.error_box)&&(r.pages||[]).length?`<button class="loc" data-loc="${i}">在原图中查看</button>`:""}${act}</div></div>
    </div></li>`}).join("");
  const pagesHtml=(r.pages||[]).filter(p=>p.preview).map(p=>{
    const marks=qs.map((q,i)=>({i,no:q.no,verdict:q.verdict,box:q.box,error_box:q.error_box,page:q.page})).filter(m=>m.page===p.n);
    const bad=marks.filter(m=>m.verdict!=="correct").length,good=marks.length-bad;
    return `<figure style="margin:0;display:flex;flex-direction:column;gap:6px" id="pg-${p.n}">${annoHtml(p.preview,marks,"第 "+p.n+" 页作业")}
      <figcaption class="pg-cap">第 ${p.n} 页${marks.length?` · 对 ${good} 题，错 ${bad} 题`:""}</figcaption></figure>`;
  }).join("");
  const noBoxes=pagesHtml&&!qs.some(q=>q.box||q.error_box);
  const pagesSec=pagesHtml?`<section class="pages-sec"><h3>批改后的原图<span class="hint">${noBoxes?"这个模型没有给出题目位置，只显示原图。换一个识图能力更强的模型可以标出错处。":"红框是错的地方，点一下可以跳到那道题。"}</span></h3>${pagesHtml}</section>`:"";
  const retryBar=!r.example&&r.failed&&r.failed.length?`<div class="notice" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:14px">有 ${r.failed.length} 页没批成。<button class="btn small" data-retry="1">重批失败的页</button></div>`:"";
  box.innerHTML=`<article class="panel sheet">${head}${retryBar}${pagesSec}<ol class="qs">${items}</ol></article>`+
    (r.example?`<p class="hint" style="text-align:center">这是一份示例。上传你的作业后，这里会显示真实的批改结果，做错的题会自动收进错题本。</p>`:"");
}
