/* 批改作业：提示词、批改流程、几何配图、原图标注与截取 */
"use strict";
/* ---------------- grading ---------------- */
const GRADING_READ_RULES=`【读题与核对规则】
- 先分别读清印刷题干和学生手写作答，再独立解题，最后比较。绝不能用学生的计算步骤、你算出的答案去反推或改写印刷题目。
- 逐项复看正负号、加减号、指数、分母、不等号、括号和图形字母；保留原题符号，不能把看起来更合理的式子当成原式。
- 选择或填空题中的①②③④若是待判断的结论，不是多个作答小问，整道题输出一条；每一个结论都分别验证后再决定正确结论集合和选项，不能只验证某个选项就停下。
- 几何题逐一检查题设、图形位置和每步推理，不能按示意图外观假定等长、垂直、平行；答案须满足全部已知条件。
- 直线图象选择题必须分别读取 A、B、C、D 四幅图的上升/下降方向及与 y 轴的交点正负，保留字母与图形对应关系。先推导目标图形特征，再逐项比较，不能只推导出特征就凭印象填写字母。选项未齐、字母不清或比较不一致时填 review。
- 绘图题先读要求，再检查学生实际画的点和线：坐标轴、象限、格点位置、对称方向、指定直线都要逐一对上。即使你知道正确画法，也不能据此声称学生画对了。
- 手写答案存在涂改时，只采用能清楚确认的最终作答；字母、数字或图线确实分辨不清时，verdict 填 review、review_needed 填 true，review_reason 说明具体疑点。没有把握的数学结论也填 review，不能强判对错。明确写错、画错的仍据实判错。
- blank 只用于确认整个作答区域都没有作答；题目跨页、条件缺失、识别失败都不能记为未作答。`;
function gradePrompt(pageDims,text,opts,focus){
  const lines=[];
  lines.push("你是一位经验丰富、认真细致的老师，正在批改学生的作业。");
  if(pageDims.length)lines.push(`附件图片按以下顺序发送：${pageDims.map(d=>`${d.reference?"教师题目参考图":"学生作答第"} ${d.n} 张（宽 ${d.w} 像素、高 ${d.h} 像素）`).join("，")}。教师题目参考图只用于补充题干和图，绝不作为学生作答批改。`);
  if(opts.merge&&pageDims.length>1)lines.push("这些图片是同一份作业，先连起来读题。题干、选项、配图或作答跨页时，结合前后页完整判断；共用条件放在 stem。一道普通题或小问只输出一次，归属到最终作答区域所在页；前页只有题干、选项未完或作答在后页时，前页不输出它，更不能判未作答。");
  if(focus&&pageDims.length>1)lines.push(`【这次只输出最终作答区域位于第 ${focus} 张图片的题和小问】其他图片用于补齐条件，不输出其他页的题。如果本页只有前半段题干、题目续到后页，就返回 {"questions":[]}。每条 page 必须填 ${focus}。`);
  if(text)lines.push("学生提交的文字内容如下：\n<<<\n"+text.slice(0,60000)+"\n>>>");
  if(opts.teacherText)lines.push("老师布置的作业说明（用于补充题目）：\n<<<\n"+String(opts.teacherText).slice(0,6000)+"\n>>>");
  lines.push("科目："+(opts.subject||"请自行判断")+"。年级："+(opts.grade||"未指定")+"。");
  if(opts.key)lines.push("老师提供的参考答案或批改要求（以此为准）：\n<<<\n"+opts.key.slice(0,20000)+"\n>>>");
  lines.push(`任务：
1. 逐题识别题目和学生的作答，照原样转写；看不清的地方写“[看不清]”。题号沿用作业上的题号。
2. 自己独立把每道题做一遍，再判断学生的作答：correct=完全正确，partial=部分正确，wrong=错误，blank=未作答，review=待老师核对。不要因为学生写了答案就默认它对。
3. 做错（含部分正确、未作答）的题给出正确答案和简明解析：只写关键步骤，点明错在哪一步、为什么错，一般不超过 150 字。答对的题 correct_answer 只写最终答案，explanation 填 ""。整份结果要尽量精简，题目多时更要简短，免得输出太长被截断。
4. 主观题（作文、简答）按要点判断，partial 时说明缺什么。
${GRADING_READ_RULES}
${MATH_RULE}
${LEVEL_RULE(opts.grade)}

只输出一个 JSON 对象，不要其他文字，格式：
{"subject":"数学","title":"一句话概括这份作业，如：七年级有理数混合运算练习","summary":"整体评语 1-2 句，指出主要问题",
 "questions":[{"no":"1","page":1,"box":[40,120,980,260],"error_box":[620,180,760,240],"question":"完整题目","student_answer":"学生的答案","verdict":"wrong","correct_answer":"正确答案","explanation":"解析与错因","knowledge_points":["有理数乘方"],"error_type":"计算错误","hint":"先检查 $(-3)^2$ 的符号","group":"","stem":"","review_needed":false,"review_reason":""}]}
page 填题目所在图片的编号（上面给出的编号；纯文字题填 0）。
一道大题下面有 (1)(2) 或确实要求分别作答的①②小问时，每个小问单独输出，no 写完整编号（如“51(1)②”）。判断正确结论数量题里的①②不拆成小问。question 只写这一小问；group 填大题题号；stem 原样转写各小问共用的已知条件（不含小问），同一大题保持一致。小问另给的新条件写进 question。独立普通题的 group 和 stem 填 ""。
${BOX_RULES}
若本题是一次函数/直线的图象选择题，还必须输出 graph_check：{"type":"line","expected":{"slope":"positive|negative|zero|uncertain","y_intercept":"positive|negative|zero|uncertain"},"options":[{"label":"A","slope":"positive|negative|zero|uncertain","y_intercept":"positive|negative|zero|uncertain","page":1,"box":[左,上,右,下]}]}。options 必须逐一列出 A、B、C、D；box 包括选项字母和整幅小图，采用对应整页图片的 0-1000 归一化坐标（与上面题目 box 的像素坐标不同）。没有看到的选项不能编造。correct_answer 的字母必须与这些记录一致。非此类题 graph_check 留空。
error_type 从以下选一个：概念不清、计算错误、审题错误、方法错误、书写规范、知识遗漏、未作答；答对和待核对的题填 ""。待核对题 review_needed=true，review_reason 写明待核对的符号、作答或推理；未确认的正确答案不要编造，correct_answer、explanation、hint 可留空。
knowledge_points 写 1-3 个具体知识点。
hint 给做错（含部分正确、未作答）的题写一句启发提示：点出该回头检查哪一步、该用什么定理或思路，引导学生自己改对；绝不能写出答案、关键结果或完整步骤。答对的题 hint 填 ""。
如果内容不是作业或认不出任何题目，返回 {"questions":[],"summary":"说明原因"}。`);
  return lines.join("\n\n");
}

/* 回复被截断时，接着批的要求 */
const contPrompt=done=>`\n\n【接着批】这一页的结果太长，上一次输出到一半被截断了。已经完整批改的题：${done}。请接着把这一页剩下的题批完：从紧跟在这些题后面的那一题开始，按作业上的顺序往下，已经批过的题不要再输出。输出格式和上面完全一样（summary 可以留空）。如果这一页已经没有剩下的题，返回 {"questions":[]}。`;
/* 批一页（同一份作业的其他页一起附上做参考，只批 focus 这一页）。回复被截断就接着批，最多续 3 次。班级作业的 AI 批改用它。
   pages: [{blob,n}]；没有图片时 pages 为空，只批 text。返回 {questions, meta, partial} */
async function gradeFocusPage({pages,focus,text,opts,prov,signal,references=[]}){
  const images=[...pages,...references];
  if(images.length>20)throw {code:"images",message:"本次作答和教师题目参考图超过 20 张，请拆分作业后批改。"};
  for(const p of images)if(!p.w){const d=await prepImage(p.blob);p.w=d.w;p.h=d.h}
  const key=q=>gradingNo(q.no)||String(q.question||"").slice(0,30);
  const ask=async extra=>{
    const dims=[...pages.map(p=>({n:p.n,w:p.w,h:p.h})),...references.map((p,i)=>({n:i+1,w:p.w,h:p.h,reference:true}))];
    const prompt=gradePrompt(dims,text,opts,images.length>1?focus:0)+(extra||"");
    try{return {res:await aiStream(prompt,{signal,provider:prov,images:images.length?images.map(p=>p.blob):undefined}),cut:false}}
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
  if(typeof HandwritingReview!=="undefined")for(let i=0;i<items.length;i++)items[i]=await HandwritingReview.verify({q:items[i],pages,provider:prov,signal,opts,references});
  return {questions:items.map(normalizeGradingQuestion),meta,partial:r.cut};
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
  const ctxOf=p=>opts.merge?gradingContext(ctx,p.n):[p];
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
  const qKey=q=>gradingNo(q.no)||String(q.question||"").slice(0,30);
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
      if(typeof HandwritingReview!=="undefined")for(let i=0;i<j.items.length;i++){
        if(HandwritingReview.shouldReview(j.items[i])){j.label=`${label}（复核手写符号）`;paintLive(L)}
        j.items[i]=await HandwritingReview.verify({q:j.items[i],pages:j.pages,provider:prov,signal,opts});
      }
      j.label=label;j.status="done";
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
    const normalized=all.map(q=>normalizeGradingQuestion({
      no:String(q.no??"").trim()||"?",page:Number(q.page)||0,question:String(q.question),
      box:normBox(q.box,...dimOf(Number(q.page)||0)),error_box:VERDICT[q.verdict]&&q.verdict!=="correct"?normBox(q.error_box,...dimOf(Number(q.page)||0)):null,
      figure_box:null,figure:null,
      student_answer:String(q.student_answer??""),correct_answer:String(q.correct_answer??""),
      verdict:VERDICT[q.verdict]?q.verdict:"review",explanation:String(q.explanation??""),
      knowledge_points:strArr(q.knowledge_points),error_type:String(q.error_type??""),
      group:String(q.group??"").trim().slice(0,40),stem:String(q.stem??"").trim().slice(0,6000),hint:String(q.hint??"").trim().slice(0,600),
      graph_check:q.graph_check||null,reading_review:q.reading_review||null,answer_box:q.answer_box||null,review_needed:q.review_needed,review_reason:String(q.review_reason??"").slice(0,800)}));
    const reconciled=reconcileGrading([...(merging?state.result.questions:[]),...normalized],opts),questions=reconciled.questions;
    /* 几页同时批时，同一道大题的小问来自不同任务，AI 起的大题号可能不一样：按题干开头对齐成同一道大题 */
    const stemKey=t=>gradingText(t).slice(0,6000);
    const canon={};
    questions.forEach(q=>{const k=q.stem&&stemKey(q.stem);if(!k)return;const c=canon[k]||(canon[k]={group:q.group||"大题1",stem:q.stem});q.group=c.group;q.stem=c.stem});
    const failedJobs=jobs.filter(j=>j.status==="error");
    let result;
    if(merging){
      result=state.result;
      result.questions=questions;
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
    result.qualityNotes=[...new Set([...(result.qualityNotes||[]),...reconciled.notes])];
    const qs=result.questions,wrongAll=qs.filter(isGradedWrong),pending=qs.filter(needsGradingReview);
    const et={};wrongAll.forEach(q=>{if(q.error_type)et[q.error_type]=(et[q.error_type]||0)+1});
    const top=Object.entries(et).sort((a,b)=>b[1]-a[1]).slice(0,3).map(([k,n])=>`${k} ${n} 题`).join("、");
    result.summary=!qs.length?"":`共 ${countText(qs,qUnit)}，已确认做错 ${countText(wrongAll,qUnit)}${pending.length?`，${pending.length} 个小问待核对`:""}${top?`，主要是${top}`:""}。${meta.summary&&!merging&&!pending.length?"\n"+meta.summary:""}`;
    state.result=result;state.grading=false;
    if(!qs.length){renderResults();setStatus(result.failNote||meta.summary||"没有识别到题目，请换一张更清晰的照片。",true);return}
    let added=0;
    const addedQs=[];
    for(const q of questions.filter(isGradedWrong)){if(await addToBook(q,result,true)){added++;addedQs.push(q)}}
    renderResults();
    const partialNote=jobs.filter(j=>j.partial).map(j=>j.label).join("、");
    setStatus([result.failNote?`有 ${failedJobs.length} 页没批成（${result.failNote}）。可以点结果上方的“重批失败的页”。`:"",
      partialNote?`${partialNote}的结果太长被截断了，已保留读出来的题，最后几题可能没有。题目多的话，可以在「设置」里给这个接口填大一点的“最大输出长度”（如 16000）。`:""].filter(Boolean).join(" "),!!(result.failNote||partialNote));
    const sec=Math.round((Date.now()-L.t0)/1000);
    if(added)toast(`批完了，用时 ${sec} 秒。已把 ${countText(addedQs,qUnit).replace(" 题"," 道错题")}收进错题本`,"去看看",()=>go("book"));
    else if(!wrongAll.length&&!pending.length)toast(`全对！用时 ${sec} 秒`);
    else if(pending.length)toast(`批改完成，${pending.length} 个小问待核对，尚未收入错题本`);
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
  const todo=questions.filter((q,i)=>isGradedWrong(q)&&!q.figure&&!localFigure(fullQ(q))&&isGeoText(fullQ(q))&&!questions.slice(0,i).some(o=>isGradedWrong(o)&&sameGroup(o,q)));
  if(!todo.length)return;
  const prov=provFor("gen")||provFor("grade");if(!provById(prov))return;
  todo.forEach(q=>q._figPending=true);if(state.result===result)renderResults();
  let i=0;
  const work=async()=>{
    while(i<todo.length){
      const q=todo[i++];
      try{
        const res=await aiStream(`请按题干为下面这道题画一张配图。\n题目：${fullQ(q)}\n用 figure 描述图形；题目不需要图就把 figure 填 null。\n${FIG_SPEC}\n只输出 JSON：{"figure":{...}}`,{provider:prov});
        const {figure}=checkedFigure(res&&res.figure,fullQ(q));
        if(figure){
          if(q._mid)await Store.update(q._mid,{figure});
          q.figure=figure;
        }
      }catch(e){}
      q._figPending=false;if(state.result===result&&!state.grading)renderResults();
    }
  };
  await Promise.all([work(),work(),work()]);
}
async function addToBook(q,result,silent){
  if(q._mid||needsGradingReview(q))return false;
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
    reading_review:q.reading_review||null,question:q.question,student_answer:q.student_answer,correct_answer:q.correct_answer,explanation:q.explanation,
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
    const cls=v==="partial"||v==="review"?"part":"";const low=hb[1]<0.05?" low":"";
    const label=`第 ${m.no} 题 ${v==="review"?"待核对":v==="partial"?"半对":v==="blank"?"未作答":"✗"}`;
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
{"points":{"A":[0,4],"B":[0,0],"C":[4,0]},"segments":[["A","B"],["B","C"],["A","C","dash"]],"polygons":[{"points":["A","B","C"],"shade":true}],"circles":[{"center":"O","r":2}],"right_angles":[["A","B","C"]]}
画图步骤：先读懂题意，确定每个点的坐标，保证题目给出的所有关系都成立（正方形四边相等且互相垂直、点在某条边上、中点、平行、垂直、对称等）；题目没给具体数值时，自己取一组让图形清楚、不重叠的数值；在题设允许自由选择时，取不太拥挤的图形；由条件确定的交点、垂足等即使很近也不能为排版挪动；“连接AG”这类辅助线要画出来，交点处两条线都要可见，垂足和延长线必须落在正确位置；求阴影面积的题要把阴影部分用 polygons 标出来。
规则：坐标系 y 轴向上；字母必须和题目里的一致，一个都不能少；虚线在线段末尾加 "dash"；阴影部分用 polygons 的 shade:true；直角标记 right_angles 写 [边上一点, 直角顶点, 另一边上一点]；只给题设要求或已知成立的直角加标记，待证明的关系不提前画符号。不需要的字段可以省略。
函数题可增加 axes 和 plots，例如：
{"axes":{"x_min":-3,"x_max":5,"y_min":-6,"y_max":6},"plots":[{"type":"quadratic","a":1,"b":-2,"c":-3,"label":"y=x²−2x−3"},{"type":"linear","a":1,"b":-5.1,"label":"y=x−5.1"},{"type":"reciprocal","k":-4,"label":"y=−4/x"}],"points":{"A":[-1,0],"V":[1,-4]},"note":"示意图；取 t=−5.1"}
plots 只支持 linear（y=ax+b）、quadratic（y=ax²+bx+c）、reciprocal（y=k/x），用数值系数，不要返回表达式、代码、SVG 或图片地址。axes 范围须包含关键点和交点，不必包含整条曲线；横纵坐标保持等比例。点的坐标必须与曲线及题设一致。函数图可以没有 points。
只根据题干画图，不照搬学生答案；先求出题干能确定的系数，再检查交点、共线、等边等关系。示例的系数仅说明格式，严禁照抄到不同题目。如果必须选参数作图，只能选符合全部条件的值，并在 note 写明“示意图；取…”。无法确定或条件矛盾时返回 figure:null，不猜关键关系。`;
const isGeoText=t=>/如图|图中|△|∠|⊙|三角形|正方形|长方形|矩形|菱形|平行四边形|梯形|多边形|圆心|半径|直径|弦|切线|线段|射线|垂直|平行|中点|对称|全等|相似|阴影|坐标系|抛物线|一次函数|二次函数|反比例函数|函数图[象像]|[A-Z]{2}[⊥∥=]/.test(String(t||""));
function cleanFigure(f){
  if(!f||typeof f!=="object")return null;
  const extra=typeof MathFigure!=="undefined"?MathFigure.fields(f):{};
  if(Array.isArray(f.plots)&&f.plots.length&&(!extra.plots||f.plots.length!==extra.plots.length))return null;
  const okName=n=>/^[A-Za-z0-9_'′₀-₉]{1,4}$/.test(n);
  const points={};let n=0;
  for(const [k,v] of Object.entries(f.points&&typeof f.points==="object"?f.points:{})){
    if(n>=40||!okName(k)||!Array.isArray(v))continue;
    const x=Number(v[0]),y=Number(v[1]);if(!Number.isFinite(x)||!Number.isFinite(y)||Math.abs(x)>1e4||Math.abs(y)>1e4)continue;
    points[k]=[x,y];n++;
  }
  if(n<2&&!(extra.plots&&extra.plots.length))return null;
  const has=k=>Object.prototype.hasOwnProperty.call(points,k);
  const segs=(Array.isArray(f.segments)?f.segments:[]).filter(s=>Array.isArray(s)&&has(s[0])&&has(s[1])).slice(0,80).map(s=>[s[0],s[1],s[2]==="dash"?"dash":""]);
  const polys=(Array.isArray(f.polygons)?f.polygons:[]).filter(p=>p&&Array.isArray(p.points)&&p.points.length>=3&&p.points.every(has)).slice(0,10).map(p=>({points:p.points.slice(0,20),shade:!!p.shade}));
  const circles=(Array.isArray(f.circles)?f.circles:[]).filter(c=>c&&has(c.center)&&Number(c.r)>0&&Number(c.r)<1e4).slice(0,6).map(c=>({center:c.center,r:Number(c.r)}));
  const rights=(Array.isArray(f.right_angles)?f.right_angles:[]).filter(r=>Array.isArray(r)&&r.length===3&&r.every(has)).slice(0,10);
  return {points,segments:segs,polygons:polys,circles,right_angles:rights,...extra};
}
function checkedFigure(raw,statement){
  const figure=cleanFigure(raw);
  const issue=figure&&typeof MathFigure!=="undefined"?MathFigure.geometryIssue(figure,statement):"";
  return {figure:issue?null:figure,issue};
}
function localFigure(statement){
  return typeof MathFigure!=="undefined"?MathFigure.rightAngleRotationFigure(statement):null;
}
function figureSvg(f,cap,statement){
  f=checkedFigure(f,statement).figure;if(!f)return "";
  if(f.axes&&typeof MathFigure!=="undefined")return MathFigure.svg(f,cap);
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
      segScr.forEach(sg=>{if(segDist(lx,ly,sg)<Math.hypot(hw,hh))sc-=2.5});
      if(lx-hw<1||lx+hw>W-1||ly-hh<1||ly+hh>H-1)sc-=2;
      if(sc>score){score=sc;best=[lx,ly]}
    }
    placed.push([best[0],best[1],hw]);
    out.push(`<text x="${best[0].toFixed(1)}" y="${(best[1]+5).toFixed(1)}" class="lb">${esc(k)}</text>`);
  });
  const note=String(f.note||"").slice(0,44);
  for(let i=0;i<note.length;i+=22)out.push(`<text x="${W/2}" y="${H+14+i/22*14}" style="font:11px sans-serif;text-anchor:middle;fill:currentColor">${esc(note.slice(i,i+22))}</text>`);
  return `<svg class="figsvg" viewBox="0 0 ${W} ${H+(note?38:0)}" role="img" aria-label="${esc(cap||"题目配图")}">${out.join("")}</svg>`;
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
function figOf(src,ar,figure_box,figure,statement){
  return figureSvg(localFigure(statement)||figure,undefined,statement)||figCropHtml(src,ar,figure_box);
}
function qWithFig(textHtml,figHtml,extra){
  if(!figHtml&&!extra)return textHtml;
  return `<div class="qfig-wrap">${textHtml}<div class="qfig">${figHtml||""}${extra||""}</div></div>`;
}
/* 给当前小问补画图；已有原图仅作参考，不将学生作答当作题设。 */
async function drawFigureFor(m){
  const statement=fullQ(m),local=localFigure(statement);
  if(local){
    const patch={figure:local};
    await Store.update(m.id,patch);
    return patch;
  }
  const gp=provFor("grade"),p=provById(gp);
  let blob=null;
  if(m.image_id&&p&&p.vision){
    const url=await Store.getImage(m.image_id);
    if(url)blob=await (await fetch(url)).blob();
  }
  const prompt=`请按题干为下面这道题画一张配图${blob?"。附件是这道题所在的作业图片，上面如果有原图，可以参照它的形状和字母位置":""}。
题目：${statement}
用 figure 描述图形；题目不需要图就把 figure 填 null。
${FIG_SPEC}
只输出 JSON：{"figure":{...}}`;
  const o={provider:blob?gp:(provFor("gen")||gp)};if(blob)o.images=[blob];
  const res=await aiJson(prompt,o);
  const {figure,issue}=checkedFigure(res&&res.figure,statement);
  if(!figure)throw {message:issue?`配图未通过几何校验：${issue}。请重新配图。`:"这次没有生成可用的配图，可以重新配图。"};
  const patch={figure};
  await Store.update(m.id,patch);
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
  const stats=gradingStats(qs),ok=stats.correct;
  const head=`<div class="sheet-head"><div style="min-width:0">
      <div class="eyebrow">${r.example?'<span class="ex">示例</span>':""}${esc(r.subject||"")} · 共 ${countText(qs,qUnit)} · 错 ${countText(qs.filter(isGradedWrong),qUnit)}${stats.pending?` · ${stats.pending} 个小问待核对`:""}</div>
      <h2>${esc(r.title)}</h2>${r.summary?`<p class="summary">${mt(r.summary)}</p>`:""}</div>
      ${qs.length?`<div class="stamp${r.example?"":" stamp-in"}" aria-label="已判 ${stats.graded} 个小问中 ${ok} 个正确，另有 ${stats.pending} 个待核对"><span class="n">${ok}</span><span class="d">/${stats.graded}${stats.pending?" 已判":""}</span></div>`:""}</div>`;
  const shownFigures=new Map();
  const items=qs.map((q,i)=>{
    const v=vinfo(q.verdict);
    let act="";
    if(!r.example){
      if(q._mid)act=`<span class="added">✓ 已收进错题本 <button class="linkbtn" data-unadd="${i}">移出</button></span>`;
      else if(!needsGradingReview(q))act=`<button class="btn small" data-add="${i}">加入错题本</button>`;
      act+=`<button class="btn small" data-qedit="grade:${i}">${q._editing?"取消修改":"核对并修改"}</button>`;
    }
    const prev=qs[i-1];
    const stemLi=q.stem&&!(prev&&prev.group===q.group&&prev.stem===q.stem)?`<li class="q-stem-li">${stemHtml(q.group,q.stem)}</li>`:"";
    return `${stemLi}<li class="q ${v.cls}" id="q-${i}"><div class="mark" aria-hidden="true">${v.mark}</div><div class="q-body">
      <div class="q-meta"><span class="q-no">第 ${esc(q.no)} 题</span><span class="chip ${v.cls}">${v.label}</span>${q.error_type?`<span class="chip">${esc(q.error_type)}</span>`:""}</div>
      ${needsGradingReview(q)?`<p class="grading-review-note">${esc(q.review_reason||"请对照原图核对后确认。")} 此题尚未计入已判题数，也未自动收入错题本。</p>`:""}
      ${graphChoiceHtml(q)}
      ${q.reading_review?`<p class="hint">${q.reading_review.status==="corrected"?"已局部复读手写作答，并重新批改。":q.reading_review.status==="confirmed"?"手写符号已局部复读确认。":"手写复读尚有疑点，请核对原图。"}</p>`:""}
      ${q.source_pages&&q.source_pages.length>1?`<p class="hint">合并来源：第 ${q.source_pages.map(Number).join("、")} 页</p>`:""}
      ${(()=>{const pg=(r.pages||[]).find(p=>p.n===q.page);
        let fig=figOf(pg&&pg.preview,pg&&pg.ar,q.figure_box,q.figure,fullQ(q));
        if(fig&&q.group&&q.stem){
          const key=JSON.stringify([q.group,q.stem]),seen=shownFigures.get(key)||new Set();
          if(seen.has(fig))fig="";else{seen.add(fig);shownFigures.set(key,seen)}
        }
        return qWithFig(`<p class="q-text">${mt(q.question)}</p>`,fig,q._figPending?`<span class="fig-wait">正在画图…</span>`:"")})()}
      <dl class="ans"><div><dt>作答</dt><dd class="${q.verdict==="correct"?"":"wavy"}">${mt(q.student_answer||"（空）")}</dd></div>
      ${q.verdict==="correct"||needsGradingReview(q)?"":hideAns()?`<div><dt>提示</dt><dd>${q.hint?mt(q.hint):`<span class="hint">答案已隐藏</span>`}</dd></div>`:`<div><dt>正确答案</dt><dd class="right">${mt(q.correct_answer)}</dd></div>`}</dl>
      ${q.explanation&&isGradedWrong(q)&&!hideAns()?`<p class="expl">${mt(q.explanation)}</p>`:""}
      ${q._editing?gradingEditorHtml(q,`grade:${i}`):""}
      <div class="q-foot"><div class="tags">${(q.knowledge_points||[]).map(k=>`<span class="chip">${esc(k)}</span>`).join("")}</div>
        <div class="m-actions" style="align-items:center">${q.page>0&&(q.box||q.error_box)&&(r.pages||[]).length?`<button class="loc" data-loc="${i}">在原图中查看</button>`:""}${act}</div></div>
    </div></li>`}).join("");
  const pagesHtml=(r.pages||[]).filter(p=>p.preview).map(p=>{
    const marks=qs.map((q,i)=>({i,no:q.no,verdict:q.verdict,box:q.box,error_box:q.error_box,page:q.page})).filter(m=>m.page===p.n);
    const bad=marks.filter(isGradedWrong).length,good=marks.filter(m=>m.verdict==="correct").length,waiting=marks.filter(needsGradingReview).length;
    return `<figure style="margin:0;display:flex;flex-direction:column;gap:6px" id="pg-${p.n}">${annoHtml(p.preview,marks,"第 "+p.n+" 页作业")}
      <figcaption class="pg-cap">第 ${p.n} 页${marks.length?` · 对 ${good} 题，错 ${bad} 题${waiting?`，待核对 ${waiting} 题`:""}`:""}</figcaption></figure>`;
  }).join("");
  const noBoxes=pagesHtml&&!qs.some(q=>q.box||q.error_box);
  const pagesSec=pagesHtml?`<section class="pages-sec"><h3>批改后的原图<span class="hint">${noBoxes?"这个模型没有给出题目位置，只显示原图。换一个识图能力更强的模型可以标出错处。":"红框是错的地方，点一下可以跳到那道题。"}</span></h3>${pagesHtml}</section>`:"";
  const retryBar=!r.example&&r.failed&&r.failed.length?`<div class="notice" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:14px">有 ${r.failed.length} 页没批成。<button class="btn small" data-retry="1">重批失败的页</button></div>`:"";
  const quality=(r.qualityNotes||[]).length?`<div class="notice">${r.qualityNotes.map(esc).join("<br>")}</div>`:"";
  box.innerHTML=`<article class="panel sheet">${head}${retryBar}${quality}${pagesSec}<ol class="qs">${items}</ol></article>`+
    (r.example?`<p class="hint" style="text-align:center">这是一份示例。上传你的作业后，这里会显示真实的批改结果，做错的题会自动收进错题本。</p>`:"");
}

/* 老师可以修正识别文字和判定；只有明确保存后的结论才用于统计与错题收录。 */
function gradingEditorHtml(q,key){
  const fields=[["stem","共用题干",q.stem],["question","题目",q.question],["student_answer","学生作答",q.student_answer],["correct_answer","正确答案",q.correct_answer],["explanation","解析",q.explanation],["hint","给学生的提示",q.hint]];
  const reading=q.reading_review?`<details><summary>查看手写复读记录</summary><p>首次识别：${esc(q.reading_review.first_answer)}<br>独立复读：${esc(q.reading_review.second_answer)}</p></details>`:"";
  const evidence=q.review_candidates?`<details><summary>查看重拍页的不同识别结果</summary>${q.review_candidates.map(c=>`<p>第 ${Number(c.page)} 页：${esc(c.question)}<br>作答：${esc(c.student_answer)}<br>初判：${esc(vinfo(c.verdict).label)}；答案：${esc(c.correct_answer)}</p>`).join("")}</details>`:"";
  return `<div class="grading-editor" data-grading-editor="${esc(key)}">${reading}${evidence}${fields.map(([name,label,value])=>`<label class="field"><span>${label}</span><textarea name="${name}" rows="2">${esc(value||"")}</textarea></label>`).join("")}
    <label class="field"><span>核对结论</span><select name="verdict">${["review","correct","partial","wrong","blank"].map(v=>`<option value="${v}" ${v===q.verdict?"selected":""}>${vinfo(v).label}</option>`).join("")}</select></label>
    <p class="hint">请对照原图确认。${key.startsWith("grade:")?"确认为错题后会收入错题本，改为正确会移出本次已收录的记录。":"确认后会更新这份作业统计；请重新生成全班总结。"}</p>
    <button class="btn primary small" data-qsave="${esc(key)}">保存并采用</button></div>`;
}
function gradingEditTarget(key){
  const parts=String(key).split(":");
  if(parts[0]==="grade"){const result=state.result;return result&&{result,q:result.questions[Number(parts[1])],kind:"grade"}}
  if(parts[0]==="hw"&&hw.detail){const row=hw.detail.rows.find(r=>r.submission&&r.submission.id===parts[1]);const result=row&&row.submission.result;return result&&{result,q:result.questions[Number(parts[2])],kind:"hw",submission:row.submission}}
  return null;
}
document.addEventListener("click",async ev=>{
  const edit=ev.target.closest("[data-qedit]"),save=ev.target.closest("[data-qsave]");if(!edit&&!save)return;
  const target=gradingEditTarget((edit||save).dataset[edit?"qedit":"qsave"]);if(!target||!target.q)return;
  const {q,result,kind}=target;
  if(edit){q._editing=!q._editing;kind==="grade"?renderResults():renderHw();return}
  const form=save.closest("[data-grading-editor]"),patch={};
  for(const name of ["stem","question","student_answer","correct_answer","explanation","hint","verdict"])patch[name]=form.querySelector(`[name="${name}"]`).value.trim();
  if(!patch.question){toast("请先填写核对后的题目");return}
  if(isGradedWrong(patch)&&!patch.correct_answer){toast("请填写确认过的正确答案，或保持待核对");return}
  patch.review_needed=patch.verdict==="review";patch.review_reason=patch.review_needed?(q.review_reason||"等待老师核对"):"";
  if(patch.verdict==="correct"||patch.verdict==="review")patch.error_type="";
  save.disabled=true;
  try{
    if(kind==="hw"){
      const updated={...result,questions:result.questions.map(x=>x===q?{...x,...patch,_editing:false}:x)};
      const s=gradingStats(updated.questions);updated.score={correct:s.correct,total:s.graded,pending:s.pending,recognized:s.total};
      updated.summary=`共 ${s.total} 个小问，已判 ${s.graded} 个，正确 ${s.correct} 个，错误 ${s.wrong} 个${s.pending?`，待核对 ${s.pending} 个`:""}。`;
      await api("PUT",`/api/submissions/${target.submission.id}/result`,{result:updated});
      target.submission.result=updated;hw.detail.assignment.summary=null;hw.detail.assignment.published=false;renderHw();
    }else{
      if(q._mid){if(isGradedWrong(patch))await Store.update(q._mid,patch);else{await Store.remove(q._mid);delete q._mid}}
      Object.assign(q,patch,{_editing:false,reviewed:true});
      if(isGradedWrong(q)&&!q._mid)await addToBook(q,result,false);
      const s=gradingStats(result.questions);result.summary=`共 ${s.total} 个小问，已判 ${s.graded} 个，正确 ${s.correct} 个，错误 ${s.wrong} 个${s.pending?`，待核对 ${s.pending} 个`:""}。`;
      renderResults();
    }
    toast("已保存核对结果");
  }catch(e){save.disabled=false;toast(errText(e,"grade"))}
});
