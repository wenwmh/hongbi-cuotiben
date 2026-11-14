/* 试卷批改：先识别并确认题目，再逐题选择思考强度、批改和导出。 */
"use strict";
const exam={id:newId("ex"),owner:null,title:"",sources:[],pages:[],questions:[],scoreRules:[],scoreErrors:{},scanned:new Set(),scanErrors:{},scanRuns:[],gradeRuns:[],gradeConcurrency:null,gradeProviderIds:null,busy:false,controller:null,
  view:"editor",edit:null,markMode:null,boxMode:null,subject:"数学",grade:"初二",key:"",message:"",imageIds:{},created_at:Date.now()};
let examProviderPickerOpen=false,examStatusError="";
let examRenderPending=null;
// 并行结果即时保存，同一帧内的界面更新只重绘一次；隐藏页也定时刷新。
function examRenderSoon(){
  if(examRenderPending)return;
  const pending={};examRenderPending=pending;
  const flush=()=>{if(examRenderPending===pending){examCancelRender();renderExam()}};
  if(typeof requestAnimationFrame==="function")pending.frame=requestAnimationFrame(flush);
  pending.timer=setTimeout(flush,100);
}
function examCancelRender(){
  if(!examRenderPending)return;
  if(examRenderPending.frame!==undefined&&typeof cancelAnimationFrame==="function")cancelAnimationFrame(examRenderPending.frame);
  clearTimeout(examRenderPending.timer);examRenderPending=null;
}
const examFind=id=>exam.questions.find(q=>q.id===id);
const examLevels=["关闭","低","中","高","极高"];
function examStatus(message,bad=false){
  exam.message=message;examStatusError=bad?message:"";
  $("#examApp")?.querySelectorAll?.("[data-exam-status]").forEach(e=>{e.textContent=message;e.classList.toggle("err",bad)});
}
function examStatusHtml(id=""){return `<p ${id?`id="${id}"`:""} data-exam-status class="status${examStatusError&&exam.message===examStatusError?" err":""}" role="status">${esc(exam.message)}</p>`}
function examBusy(v){exam.busy=v;renderExam()}
function examScoreButton(){return `<button class="btn" data-exam-action="scores" ${exam.busy||!exam.pages.length?'disabled':''}>补充分值</button>`}
function examSaveScoreRules(record){
  if(!record.success)return;
  const fresh=ExamReport.scoreRules(record.scoreRules),targets=new Set(fresh.map(r=>JSON.stringify([r.target_no,r.section])));
  exam.scoreRules=ExamReport.scoreRules([...(exam.scoreRules||[]).filter(r=>r.page!==record.page||r.source!=='paper'||!targets.has(JSON.stringify([r.target_no,r.section]))),...fresh]);
}
function examProviderIds(value){return Array.isArray(value)?[...new Set(value.filter(id=>typeof id==="string"&&id))]:null}
function examGradeProviders(){
  const ids=examProviderIds(exam.gradeProviderIds)??[provFor("grade")];
  return ids.map(id=>{const p=provById(id);return p&&p.vision!==false?{...p,id}:null}).filter(Boolean);
}
function examProviderCanAdjust(p){return !!(p&&p.think_kind&&p.think_kind!=="none")}
function examCanAdjust(){return examGradeProviders().some(examProviderCanAdjust)}
function examGradeProvidersHtml(){
  const selected=examGradeProviders(),ids=new Set(selected.map(p=>p.id)),available=providers.filter(p=>p.vision);
  return `<details class="exam-grade-providers" ${examProviderPickerOpen?"open":""}><summary>批改接口：${selected.length?esc(selected.map(p=>p.name||p.model||p.id).join("、")):"请至少选择一个识图接口"}</summary><div class="exam-toolbar">${available.length?available.map(p=>`<label class="chk"><input type="checkbox" data-exam-provider="${esc(p.id)}" ${ids.has(p.id)?"checked":""} ${exam.busy?"disabled":""}> ${esc(p.name)} · ${esc(p.model)}${examProviderCanAdjust(p)?"":"（不支持调强度）"}</label>`).join(""):'<p class="hint">请先在设置中添加支持图片的接口。</p>'}<button class="btn small" data-exam-action="providers-default" ${exam.busy?"disabled":""}>跟随当前模型</button></div><p class="hint">勾选多个接口后自动分担，总并发由“同时批改”控制。某个接口限流只降低该接口的并发。可调与不可调接口混用时，不可调接口只接关闭思考的题；同一题的手写复核继续用原接口。</p></details>`;
}
function examCanAdopt(q,protectManual=true){const s=ExamCore.effortSuggestion(q);return s.level!==null&&q.effort!==s.level&&!q.result&&q.status!=="done"&&q.status!=="running"&&(!protectManual||q.effort_manual===false)}
function examEffortSuggestionHtml(q){
  const s=ExamCore.effortSuggestion(q);
  return `<p class="hint">${s.level===null?`暂无强度建议 · ${esc(s.reason||"本次未提供建议，可手动选择强度。")}`:`建议强度：<strong>${esc(examLevels[s.level])}</strong> · ${esc(s.reason)} <button class="btn small" data-exam-act="suggest-effort" ${exam.busy||!examCanAdjust()||!examCanAdopt(q,false)?"disabled":""}>采用建议</button>`}</p>`;
}
function examEffortSuggestionsHtml(){
  if(!exam.questions.length)return "";
  const counts=[0,0,0,0,0];let missing=0;
  for(const q of exam.questions){const s=ExamCore.effortSuggestion(q);if(s.level===null)missing++;else counts[s.level]++}
  const summary=counts.map((n,i)=>n?`${examLevels[i]} ${n} 题`:"").filter(Boolean);if(missing)summary.push(`暂无建议 ${missing} 题`);
  return `<div class="exam-toolbar"><span class="hint">强度建议：${esc(summary.join(" · "))}</span><button class="btn small" data-exam-action="suggest-effort" ${exam.busy||!examCanAdjust()||!exam.questions.some(q=>examCanAdopt(q))?"disabled":""}>一键采用建议</button></div><p class="hint">建议按可见题型粗估，仍需核对。一键采用只调整未批改、未手动设置的题；已手调的题可逐题采用建议。</p>`;
}
function examPreview(p){
  const marks=exam.questions.map(q=>{const g=ExamCore.markFor(q,p);if(!g)return "";const paths=g.lines.map(a=>`<polyline points="${a.map(z=>z.join(",")).join(" ")}"/>`).join("");return `<g stroke="${g.color}" stroke-width="${g.width}" fill="none" stroke-linecap="round" stroke-linejoin="round">${paths}</g>`}).join("");
  const boxes=exam.boxMode?exam.questions.filter(q=>q.id===exam.boxMode).flatMap(q=>q.regions.filter(r=>r.page===p.n)).map(r=>`<rect x="${r.box[0]*p.w}" y="${r.box[1]*p.h}" width="${(r.box[2]-r.box[0])*p.w}" height="${(r.box[3]-r.box[1])*p.h}" fill="none" stroke="#2887d9" stroke-width="${Math.max(2,p.w*.003)}"/>`).join(""):"";
  return `<figure class="exam-page"><div class="exam-paper" data-exam-page="${p.n}"><img src="${esc(p.url)}" alt="第 ${p.n} 页试卷"><svg viewBox="0 0 ${p.w} ${p.h}" aria-hidden="true">${marks}${boxes}</svg></div><figcaption>第 ${p.n} 页${exam.scanErrors[p.n]?` · <span class="err">识别失败</span>`:""}${!exam.scanned.has(p.n)?` <button class="linkbtn" data-exam-action="confirm-page" data-exam-page-confirm="${p.n}">已手动核对本页题目</button>`:""}</figcaption></figure>`;
}
function examQuestionHtml(q,i,duplicates){
  const r=q.result,v=r?vinfo(r.verdict):null;
  const regionText=q.regions.length?q.regions.map(x=>`第 ${x.page} 页`).join("、"):"尚未框选区域";
  const options=examLevels.map((n,k)=>`<option value="${k}" ${q.effort===k?"selected":""}>${n}</option>`).join("");
  const others=exam.questions.filter(x=>x.id!==q.id).map(x=>`<option value="${esc(x.id)}">${esc(x.section?x.section+" · ":"")}第 ${esc(x.no)} 题</option>`).join("");
  return `<article class="exam-question" data-eqid="${esc(q.id)}"><div class="exam-qhead"><label class="chk"><input type="checkbox" data-exam-select ${q.selected?"checked":""} aria-label="选择第 ${esc(q.no)} 题"> <strong>第 ${esc(q.no)} 题</strong></label><span class="chip ${v?v.cls:""}">${v?esc(v.label):q.status==="error"?"批改失败":q.status==="running"?"正在批改":"未批改"}</span><span class="hint">${esc(regionText)}</span></div>
    ${q.scan_warning?`<p class="grading-review-note">${esc(q.scan_warning)}</p>`:""}${duplicates.includes(q.id)?'<p class="grading-review-note">题号重复，请检查是否跨页续题；确认是同一题可用下方的合并功能。</p>':""}${q.error?`<p class="status err">${esc(q.error)}</p>${ExamGrade.retryLimit(q)?`<p class="hint">下次手动重试将单独批改本题，申请最多 ${ExamGrade.retryLimit(q).toLocaleString()} tokens；仍受所用接口上限约束，不自动重试。</p>`:""}`:""}${q.bookError?`<p class="status err">错题本同步失败：${esc(q.bookError)} <button class="linkbtn" data-exam-act="sync">重试收录</button></p>`:""}
    <div class="exam-qfields"><label>题号 <input data-exam-field="no" value="${esc(q.no)}" maxlength="60"></label><label>题组 <input data-exam-field="section" value="${esc(q.section||"")}" placeholder="如选择题"></label><label>思考强度 <select data-exam-field="effort" ${examCanAdjust()?"":"disabled"}>${options}</select></label></div>
    ${examEffortSuggestionHtml(q)}
    ${q.stem?`<p class="hint">共用条件：${mt(q.stem)}</p>`:""}<p>${mt((r&&r.question)||q.question||"请核对原图或填写题目")}</p>
    ${r?graphChoiceHtml(r):""}
    ${r&&r.reading_review?`<p class="hint">${r.reading_review.status==="corrected"?"手写作答已局部复读并重新批改。":r.reading_review.status==="confirmed"?"手写符号已局部复读确认。":"手写复读尚有疑点，请核对。"}</p>`:""}
    ${r?`<p>作答：${mt(r.student_answer||"（空）")}</p>${r.verdict==="review"?`<p class="grading-review-note">${esc(r.review_reason)}</p>`:r.verdict!=="correct"?`<p>参考答案：${mt(r.correct_answer||"（未填写）")}</p>${r.explanation?`<p>${mt(r.explanation)}</p>`:""}`:""}`:""}
    ${exam.edit===q.id?`<div class="grading-editor"><p class="hint">修改后将清除原估分和专项分析；重新批改可生成新报告。</p>${[["stem","共用条件"],["question","题目"],["student_answer","学生作答"],["correct_answer","正确答案"],["explanation","解析"],["hint","提示"]].map(([k,l])=>`<label class="field"><span>${l}</span><textarea data-edit="${k}" rows="2">${esc((r&&r[k])||q[k]||"")}</textarea></label>`).join("")}<label class="field"><span>结论</span><select data-edit="verdict">${["review","correct","partial","wrong","blank"].map(x=>`<option value="${x}" ${(!r&&x==="review")||(r&&r.verdict===x)?"selected":""}>${vinfo(x).label}</option>`).join("")}</select></label><div class="m-actions"><button type="button" class="btn primary small" data-exam-act="save">保存核对结果</button><button type="button" class="btn small" data-exam-act="cancel-edit">取消</button></div></div>`:""}
    <div class="m-actions exam-actions"><button class="btn small" data-exam-act="edit">核对并修改</button><button class="btn small" data-exam-act="region">${exam.boxMode===q.id?"取消框选":"框选题目区域"}</button><button class="btn small" data-exam-act="marker" ${!r?"disabled":""}>${exam.markMode===q.id?"取消放置":"调整勾叉位置"}</button><button class="btn small" data-exam-act="one" ${!q.regions.length||exam.busy?"disabled":""}>${r?"重新批改":"批改此题"}</button><button class="btn small" data-exam-act="remove" ${exam.busy?"disabled":""}>删除</button></div>
    ${others?`<details class="exam-merge"><summary>跨页同题合并</summary><p class="hint">确认两条确为同一小问后，将另一条合并到本题。</p><select data-exam-merge aria-label="选择要合并的题目">${others}</select> <button class="btn small" data-exam-act="merge" ${exam.busy?"disabled":""}>合并</button></details>`:""}</article>`;
}
function renderExam(){
  examCancelRender();
  const root=$("#examApp");if(!root)return;
  const picker=root.querySelector?.(".exam-grade-providers");if(picker)examProviderPickerOpen=picker.open;
  const s=ExamCore.stats(exam.questions),duplicates=ExamCore.duplicateNumbers(exam.questions);
  const scanFailures=Object.keys(exam.scanErrors).length;
  const hasReport=exam.questions.some(q=>q.status==="done"&&q.result),reportView=exam.view==="report"&&hasReport;
  root.innerHTML=`<div class="exam-wrap"><header class="exam-intro"><div><span class="eyebrow">试卷批改</span><h1>${reportView?"看清整卷得分与问题":"把批改记号留在原卷上"}</h1><p class="hint">${reportView?"先看评分总览，再逐题回顾作答、错误与修正解法。":"先检查识别出的题目和区域，再逐题设置思考强度。批改后可核对、调整标记，导出 PDF。"}</p></div></header>
    ${hasReport?`<nav class="exam-view-switch" aria-label="试卷结果视图"><button class="btn ${reportView?"primary":""}" data-exam-action="view-report" aria-pressed="${reportView}">批改报告</button><button class="btn ${!reportView?"primary":""}" data-exam-action="view-editor" aria-pressed="${!reportView}">核对题目与原卷</button><button class="btn" data-exam-action="export" ${exam.busy?"disabled":""}>导出原卷批改 PDF</button>${examScoreButton()}<button class="btn" data-exam-action="stop" ${exam.controller?"":"hidden"}>停止</button></nav>`:""}
    <p class="hint" ${reportView?"hidden":""}>本卷及进度自动保存在当前浏览器；收入错题本的题目会同步到账号。</p><div class="panel exam-setup" ${reportView?"hidden":""}><div class="exam-setup-head"><div><h2>1. 上传试卷</h2><p class="hint">支持图片、HEIC 和 PDF；按选择顺序排列。单份最多 30 页。</p></div><label class="btn ${exam.busy?"":"primary"}">选择试卷<input id="examFiles" class="sr-only" type="file" multiple accept="image/*,.heic,.heif,.pdf,application/pdf" ${exam.busy?"disabled":""}></label></div>
    ${exam.pages.length?`<div class="exam-files">${exam.sources.map(s=>`<span class="chip">${esc(s.name)}</span>`).join("")}<span>${exam.pages.length} 页</span> <button class="linkbtn" data-exam-action="reset" ${exam.busy?"disabled":""}>重新上传</button></div>`:""}
    <div class="exam-setup-grid"><label class="field"><span>科目</span><input id="examSubject" value="${esc(exam.subject)}" placeholder="例如：数学"></label><label class="field"><span>年级</span><select id="examGrade">${["","小学低年级","小学高年级","初一","初二","初三","高一","高二","高三","大学"].map(g=>`<option ${g===exam.grade?"selected":""} value="${g}">${g||"不指定"}</option>`).join("")}</select></label><label class="field"><span>参考答案或批改要求（可选）</span><textarea id="examKey" rows="2" placeholder="可填参考答案及分值，例如：第19、20题每题8分">${esc(exam.key)}</textarea></label></div>
    <div class="exam-toolbar"><button class="btn primary" data-exam-action="scan" ${!exam.pages.length||exam.busy||!hasAI()?"disabled":""}>${exam.scanned.size?"继续识别未完成页":"识别题号和区域"}</button>${scanFailures?`<button class="btn" data-exam-action="retry-scan" ${exam.busy?"disabled":""}>重试失败页（${scanFailures}）</button>`:""}${examScoreButton()}<button class="btn" data-exam-action="stop" ${exam.controller?"":"hidden"}>停止</button><span class="hint">题号识别模型：${esc((provById(provFor("grade"))||{}).name||"请先配置 AI")}</span></div>${examStatusHtml("examStatus")}<p class="hint">识别题号时同时记录整卷分值并给出强度建议；新题仍默认低强度，可逐题或一键采用建议。</p>${examScanUsageHtml()}</div>
    ${reportView?`<p class="hint">若缺少满分可点“补充分值”，只读取卷面分值、保留已有批改；图片识别按实际用量计费。也可切回原卷，在参考要求中填写明确分值。</p>${examStatusHtml()}${ExamReport.html(exam,{math:mt})}`:""}
    ${exam.pages.length&&!reportView?`<div class="exam-layout"><section class="panel exam-sheet"><div class="exam-section-head"><div><h2>试卷预览</h2><p class="hint">${exam.boxMode?"在相应页面拖出题目及作答区域；可在多页分别框选。":exam.markMode?"在试卷上点击，放置这道题的批改记号。":"核对区域与勾叉位置；点击题目上的对应按钮即可调整。"}</p></div></div><div class="exam-pages">${exam.pages.map(examPreview).join("")}</div></section>
    <section class="panel exam-list"><div class="exam-section-head"><div><h2>2. 核对题目并批改</h2><p class="hint">已识别 ${exam.questions.length} 题 · 已判 ${s.graded} · 待核对 ${s.pending} · 未完成 ${s.unfinished}</p></div><button class="btn small" data-exam-action="add" ${exam.busy?"disabled":""}>补题</button></div>
    <div class="exam-toolbar"><label class="chk"><input type="checkbox" data-exam-all ${exam.questions.length&&exam.questions.every(q=>q.selected)?"checked":""}> 全选</label><select id="examBatchEffort" aria-label="批量思考强度" ${examCanAdjust()?"":"disabled"}>${examLevels.map((n,i)=>`<option value="${i}">${n}</option>`).join("")}</select><button class="btn small" data-exam-action="batch-effort" ${exam.busy||!examCanAdjust()?"disabled":""}>应用到选中题</button>${examGradeConcurrencyHtml()}<button class="btn primary small" data-exam-action="grade" ${exam.busy||!exam.questions.length||scanFailures||exam.scanned.size<exam.pages.length?"disabled":""}>${examGradeRunProviders?"正在批改…":"开始批改未完成题"}</button><button class="btn small" data-exam-action="stop" ${examGradeRunProviders?"":"hidden"}>停止批改</button></div>
    ${examStatusHtml("examGradeStatus")}
    ${examGradeProvidersHtml()}${examEffortSuggestionsHtml()}${examCanAdjust()?'<p class="hint">同页、同强度的小问合批；多组同时批改，可在“同时批改”中选择 1～26 组；多接口自动分担，遇限流仅降低相应接口并发。跨页题保留完整条件，高与极高强度独立成组，所选强度保持不变。</p>':'<p class="hint">当前接口未标明可调思考强度，将使用接口默认设置。</p>'}${examGradePlanHtml()}${examGradeUsageHtml()}
    ${exam.questions.length?exam.questions.map((q,i)=>examQuestionHtml(q,i,duplicates)).join(""):'<div class="empty"><p>识别完成后，题目会显示在这里。也可以手动补题。</p></div>'}
    <div class="exam-export"><h2>3. 导出批改试卷</h2><p class="hint">✓ 正确，× 错误或未作答，△ 部分正确，? 待核对。各小问旁标注“得分 / 满分”，* 表示满分自动分配；首页显示参考总分或已确认小计。未完成题不会画标记；已判错题自动收入错题本。</p><button class="btn primary" data-exam-action="export" ${exam.busy||!exam.questions.some(q=>q.status==="done")?"disabled":""}>导出带批改标记的 PDF</button></div></section></div>`:""}</div>`;
  if(exam.busy)root.querySelectorAll("button,input,select,textarea").forEach(e=>{if(e.dataset.examAction!=="stop")e.disabled=true});
  examPersistSoon();
}
async function examLoadFiles(files){
  if(!files.length)return;examBusy(true);examStatus("正在读取试卷…");
  const newSources=[],newPages=[];
  try{
    for(const f of files){
      const source={id:newId("examSource"),name:f.name||"试卷",file:f,kind:""};newSources.push(source);
      if(/\.pdf$/i.test(f.name)||f.type==="application/pdf"){
        source.kind="pdf";await ensurePdf();
        const pdf=await window.pdfjsLib.getDocument({data:await f.arrayBuffer(),cMapUrl:"/vendor/pdfjs/cmaps/",cMapPacked:true,standardFontDataUrl:"/vendor/pdfjs/standard_fonts/"}).promise;
        if(exam.pages.length+newPages.length+pdf.numPages>30)throw Error("试卷超过 30 页，请拆成多份上传。没有导入本次文件。");
        for(let i=1;i<=pdf.numPages;i++){
          const page=await pdf.getPage(i),base=page.getViewport({scale:1}),vp=page.getViewport({scale:Math.min(3,2200/Math.max(base.width,base.height))});
          const c=document.createElement("canvas");c.width=Math.round(vp.width);c.height=Math.round(vp.height);const x=c.getContext("2d");x.fillStyle="#fff";x.fillRect(0,0,c.width,c.height);await page.render({canvasContext:x,viewport:vp}).promise;
          const blob=await toBlob(c,"image/jpeg",.94);if(!blob)throw Error("无法生成页面预览。");
          let scoreText='';try{scoreText=(await page.getTextContent()).items.map(t=>t.str||'').join(' ').slice(0,50000)}catch(e){}
          newPages.push({n:exam.pages.length+newPages.length+1,source:source.id,sourcePage:i-1,blob,url:URL.createObjectURL(blob),w:c.width,h:c.height,transform:base.transform,viewWidth:base.width,viewHeight:base.height,scoreText});
        }
      }else if(f.type.startsWith("image/")||isHeic(f)){
        if(exam.pages.length+newPages.length>=30)throw Error("试卷超过 30 页，请拆成多份上传。没有导入本次文件。");
        source.kind="image";const input=isHeic(f)?await heicToJpeg(f):f,bmp=await decodeImage(input),c=drawScaled(bmp,4000),blob=await toBlob(c,"image/jpeg",.95);if(!blob)throw Error("无法读取图片。");
        newPages.push({n:exam.pages.length+newPages.length+1,source:source.id,sourcePage:0,blob,url:URL.createObjectURL(blob),w:c.width,h:c.height});
      }else throw Error("请上传图片或 PDF："+(f.name||"未知文件"));
    }
    exam.sources.push(...newSources);exam.pages.push(...newPages);exam.title=exam.title||newSources[0].name.replace(/\.[^.]+$/,"");exam.message=`已添加 ${newPages.length} 页，请按顺序检查。`;
  }catch(e){newPages.forEach(p=>URL.revokeObjectURL(p.url));exam.message=e.message||"试卷读取失败，请重试。";toast(exam.message)}finally{examBusy(false)}
}
async function examScan(retryOnly){
  if(exam.busy||!exam.pages.length)return;
  const pending=exam.pages.filter(p=>retryOnly?!!exam.scanErrors[p.n]:!exam.scanned.has(p.n));
  if(!pending.length){examStatus("所有页面已识别。要补充漏题，可以点“补题”。");return}
  const controller=new AbortController(),started=Date.now();exam.controller=controller;exam.busy=true;renderExam();
  let progress={done:0,total:pending.length,active:[],concurrency:examScanConcurrency()};
  const paint=()=>examStatus(`定位题号 ${progress.done}/${progress.total} 页${progress.active.length?`，正在识别第 ${progress.active.join("、")} 页`:""} · 并发 ${progress.concurrency} · 已用 ${Math.round((Date.now()-started)/1000)} 秒`);
  const timer=setInterval(paint,1000);
  const original=exam.questions.slice(),completed=[];
  const clone=q=>({...q,regions:q.regions.map(r=>({...r})),option_regions:(q.option_regions||[]).map(r=>({...r}))});
  const saveRecord=r=>{
    completed.push(r);
    examSaveScoreRules(r);
    if(r.success){exam.scanned.add(r.page);delete exam.scanErrors[r.page]}else if(!r.cancelled)exam.scanErrors[r.page]=r.error;
    // 每页完成即保存；乱序返回时从原计划重建，避免续题先到而漏合并。
    const all=[...original,...completed.filter(x=>x.success).flatMap(x=>x.questions)].map(clone);
    exam.questions=ExamCore.mergeScans([],all.sort((a,b)=>(a.regions[0]?.page||0)-(b.regions[0]?.page||0)));
    examPersistSoon();
  };
  try{
    await ExamScan.run({pages:exam.pages,targets:pending,provider:provFor("grade"),signal:controller.signal,ask:aiStream,id:()=>newId("eq"),opts:{subject:exam.subject,grade:exam.grade},concurrency:examScanConcurrency(),retry:!!retryOnly,
      onProgress:p=>{progress=p;paint()},onRecord:saveRecord,onRequest:r=>{exam.scanRuns.push({...r});examPersistSoon()}});
    exam.message=controller.signal.aborted?"已停止，已识别的题目保留，可继续剩余页。":Object.keys(exam.scanErrors).length?"部分页面未识别完整，请仅重试失败页或手动补题。":"定位完成。请检查题号、区域和跨页关联；新题默认低强度，可查看理由后采用强度建议。";
  }catch(e){exam.message=e.message||"题号识别中断，请重试未完成页。"}
  finally{clearInterval(timer);exam.controller=null;exam.busy=false;renderExam()}
}
// 兼容旧草稿：有文字层时本地读取；扫描卷只补读分值，不触碰题目与批改结果。
async function examReadScoreText(){
  for(const source of exam.sources){
    const pages=exam.pages.filter(p=>p.source===source.id&&p.scoreText===undefined);
    if(source.kind!=='pdf'||!pages.length)continue;
    let pdf;try{
      await ensurePdf();pdf=await window.pdfjsLib.getDocument({data:await source.file.arrayBuffer(),cMapUrl:'/vendor/pdfjs/cmaps/',cMapPacked:true,standardFontDataUrl:'/vendor/pdfjs/standard_fonts/'}).promise;
      for(const p of pages){const page=await pdf.getPage(p.sourcePage+1);p.scoreText=(await page.getTextContent()).items.map(t=>t.str||'').join(' ').slice(0,50000)}
    }catch(e){}finally{if(pdf)await pdf.destroy().catch(()=>{})}
  }
}
async function examSupplementScores(){
  if(exam.busy||!exam.pages.length)return;
  const controller=new AbortController(),started=Date.now();exam.controller=controller;exam.busy=true;renderExam();
  let timer;
  try{
    examStatus('正在检查本卷分值记录…');await examReadScoreText();
    const summary=ExamReport.summarize(exam.questions,exam);
    if(summary.rows.length&&summary.rows.every(r=>r.report.score.max!==null&&!r.blocked)){
      exam.message='已有分值已应用到整卷，批改结果已保留，可以重新导出 PDF。';return;
    }
    if(!hasAI()){exam.message='请在参考要求中填写各题满分，或配置识图接口后补读卷面分值。';return}
    const failed=Object.keys(exam.scoreErrors||{}),targets=failed.length?exam.pages.filter(p=>failed.includes(String(p.n))):exam.pages;
    targets.forEach(p=>exam.scoreErrors[p.n]='尚未完成分值读取');
    let progress={done:0,total:targets.length,active:[]};
    const paint=()=>examStatus(`补充分值 ${progress.done}/${progress.total} 页${progress.active.length?`，正在读取第 ${progress.active.join('、')} 页`:''} · 已用 ${Math.round((Date.now()-started)/1000)} 秒；保留已有批改`);
    timer=setInterval(paint,1000);
    await ExamScan.run({pages:exam.pages,targets,provider:provFor('grade'),signal:controller.signal,ask:aiStream,scoresOnly:true,concurrency:examScanConcurrency(),
      onProgress:p=>{progress=p;paint()},onRequest:r=>{exam.scanRuns.push({...r});examPersistSoon()},onRecord:r=>{
        if(r.success){examSaveScoreRules(r);delete exam.scoreErrors[r.page]}else if(!r.cancelled)exam.scoreErrors[r.page]=r.error;
        examPersistSoon();
      }});
    const after=ExamReport.summarize(exam.questions,exam),missing=after.rows.filter(r=>r.report.score.max===null||r.blocked).length;
    exam.message=controller.signal.aborted?'已停止补充分值，已读到的分值和原批改均已保留。':Object.keys(exam.scoreErrors).length?`第 ${Object.keys(exam.scoreErrors).join('、')} 页分值未读完整，再点“补充分值”仅重试这些页。`:missing?`分值已共享；仍有 ${missing} 个小问分值待核对，请检查题号、缺少的小问或参考要求。`:'分值已补齐并应用到整卷，原批改结果已保留，请重新导出 PDF。';
  }catch(e){exam.message=e.message||'分值读取中断，已有批改和分值保留。'}
  finally{clearInterval(timer);exam.controller=null;exam.busy=false;renderExam();examPersistSoon()}
}
function examScanConcurrency(){return Math.max(1,Math.min(4,Math.floor(Number(me?.prefs?.concurrency)||3)))}
function examScanUsageHtml(){
  const runs=exam.scanRuns||[];if(!runs.length)return "";
  const known=runs.filter(r=>r.usage&&r.usage.total!==null),total=known.reduce((n,r)=>n+r.usage.total,0);
  return `<details class="exam-scan-usage"><summary>本卷题号与分值识别用量 · ${runs.length} 次请求${known.length?` · 已返回 ${total.toLocaleString()} tokens`:" · 暂无用量数据"}</summary><p class="hint">定位使用小图并关闭思考；按需补前页或清晰图，每次补充请求单独计入用量。按账号设置最多 4 页并发，遇限流自动降低后续并发。下方为服务商返回的实际用量；未返回时不按零计算。“补充分值”只读当前页清晰图并关闭思考，保留已有批改，图片识别按实际用量计费。批改用量不含在这里。</p><ul>${runs.map(r=>`<li>第 ${r.page} 页${r.retry?"（重试）":""}${r.phase==="context"?"（补充核对）":r.phase==="scores"?"（只读分值）":""}${r.contextPages?` · 图片页 ${r.contextPages.join("、")} · 长边上限 ${r.imageMaxDim}px`:""}${r.rateLimited?" · 已限流降速":""} · ${r.seconds} 秒 · ${r.success?"成功":r.cancelled?"已停止":"未完成"} · ${r.usage?`输入 ${r.usage.input??"未返回"}，输出 ${r.usage.output??"未返回"}${r.usage.reasoning===null?"":"，其中思考 "+r.usage.reasoning}`:"服务商未返回用量"}</li>`).join("")}</ul></details>`;
}
async function examCrop(p,box){
  const src=await decodeImage(p.blob),sx=Math.floor(box[0]*p.w),sy=Math.floor(box[1]*p.h),w=Math.max(1,Math.ceil((box[2]-box[0])*p.w)),h=Math.max(1,Math.ceil((box[3]-box[1])*p.h));
  const c=document.createElement("canvas");c.width=w;c.height=h;const x=c.getContext("2d");x.fillStyle="#fff";x.fillRect(0,0,w,h);x.drawImage(src,sx,sy,w,h,0,0,w,h);const b=await toBlob(c,"image/jpeg",.94);if(!b)throw Error("无法截取题目区域。");return b;
}
function examGradeConcurrency(){
  const n=exam.gradeConcurrency;
  return ExamGrade.concurrency(Number.isInteger(n)&&n>=1&&n<=26?n:me?.prefs?.concurrency);
}
function examGradeConcurrencyHtml(){
  const selected=Number.isInteger(exam.gradeConcurrency)&&exam.gradeConcurrency>=1&&exam.gradeConcurrency<=26?exam.gradeConcurrency:null;
  return `<label>同时批改 <select id="examGradeConcurrency" aria-label="同时批改组数" ${exam.busy?"disabled":""}><option value="" ${selected===null?"selected":""}>跟随账号（${ExamGrade.concurrency(me?.prefs?.concurrency)} 组）</option>${Array.from({length:26},(_,i)=>i+1).map(n=>`<option value="${n}" ${selected===n?"selected":""}>${n} 组</option>`).join("")}</select></label>`;
}
function examGradePlanHtml(){
  if(exam.busy)return "";
  const todo=exam.questions.filter(q=>q.status!=="done");if(!todo.length)return "";
  try{const jobs=ExamGrade.plan(todo,exam.pages,exam.questions);return `<p class="hint">待批 ${todo.length} 个小问，预计 ${jobs.length} 组基础批改，最多同时 ${Math.min(jobs.length,examGradeConcurrency())} 组；手写复核另计。失败题需手动重试。</p>`}catch(e){return `<p class="hint">核对题号与区域后显示合批计划。</p>`}
}
function examGradeUsageHtml(){
  const runs=exam.gradeRuns||[];if(!runs.length)return "";
  const known=runs.filter(r=>r.usage&&r.usage.total!==null),total=known.reduce((n,r)=>n+r.usage.total,0);
  const labels={batch:"合批",single:"单题批改",handwriting:"手写复读",regrade:"复读后重批"};
  return `<details class="exam-grade-usage"><summary>本卷批改用量 · ${runs.length} 次请求${known.length?` · 已返回 ${total.toLocaleString()} tokens`:" · 暂无用量数据"}</summary><p class="hint">包含基础批改、手写复读及重批，不含题号定位。多接口按设置共同分担，遇限流仅降低相应接口并发，失败不自动换接口重发。合批用量按整组记录，不平均冒充每题的实际费用；未返回用量不按零计算。</p><ul>${runs.map(r=>`<li>${esc(labels[r.kind]||"批改")} · ${esc(r.providerName||(provById(r.provider)||{}).name||"接口未记录")} · 第 ${esc(r.questions.join("、"))} 题 · ${esc(examLevels[r.effort]||"")}${r.rateLimited?" · 接口限流":""} · ${r.seconds} 秒 · ${r.cancelled?"已停止":r.success?"已返回":"未完成"} · ${r.usage?`输入 ${r.usage.input??"未返回"}，输出 ${r.usage.output??"未返回"}${r.usage.reasoning===null?"":"，其中思考 "+r.usage.reasoning}`:"服务商未返回用量"}</li>`).join("")}</ul></details>`;
}
let examGradePool=null,examGradeTransport=null,examGradeRunProviders=null;
async function examAsk(prompt,options,questions,kind){
  const pool=examGradePool;
  if(examGradeTransport)options={...options,transport:examGradeTransport};
  const selected=examGradeRunProviders||examGradeProviders(),adjustable=selected.some(examProviderCanAdjust);
  const execute=provider=>{
    const actual=provider||options.provider,p=provById(actual)||{};
    let requestOptions={...options,provider:actual};
    if(Number.isInteger(p.max_tokens)&&p.max_tokens>=128)requestOptions.maxTokens=Math.min(options.maxTokens,p.max_tokens);
    options.onProvider?.(actual);
    const concurrency=pool?.limit||1;
    return ExamGrade.request({prompt,options:requestOptions,questions,kind,ask:aiStream,onRecord:r=>{if(!r.success&&ExamGrade.outputLimited(r.error))for(const q of questions)q.output_retry_limit=Math.min(32768,Math.max(16384,(r.outputLimit||ExamGrade.outputLimit(q.effort))*2));exam.gradeRuns.push({...r,providerName:p.name||p.model||actual,concurrency});examPersistSoon()}});
  };
  return pool?pool.request(execute,{provider:options.fixedProvider?options.provider:null,accepts:id=>options.fixedProvider||!adjustable||options.effort===0||examProviderCanAdjust(selected.find(p=>p.id===id))}):execute();
}
function examGradePrompt(job,cropPages=[]){
  return ExamGrade.prompt(job,{subject:exam.subject,grade:exam.grade,key:exam.key,scoreRules:examScoresFor(job.questions),readRules:GRADING_READ_RULES,levelRules:LEVEL_RULE(exam.grade),mathRules:MATH_RULE,cropPages});
}
function examScoresFor(questions){
  const parent=q=>(String(q.no).normalize('NFKC').replace(/[第题\s]/g,'').match(/^\d+/)||[])[0];
  const sections=new Map(),targets=new Map();
  const add=(index,q)=>{const n=parent(q);if(!n)return;const set=index.get(n)||new Set();set.add(q.section||'');index.set(n,set)};
  for(const q of exam.questions)add(sections,q);
  for(const q of questions)add(targets,q);
  // 每次从当前要求与批改结果重建，避免更改分值或题组后复用过期记录。
  return ExamReport.sharedScoreRules(exam.questions,exam).filter(r=>{
    const target=targets.get(r.target_no);return target&&(r.section?target.has(r.section):sections.get(r.target_no)?.size===1);
  });
}
async function examFinishGrade(q,raw,signal,provider=provFor("grade")){
  const initial=ExamCore.applyResult(q,raw);
  const merge=(a,b)=>[Math.min(a[0],b[0]),Math.min(a[1],b[1]),Math.max(a[2],b[2]),Math.max(a[3],b[3])];
  for(const r of graphOptionRegions(initial)){
    if(!exam.pages.some(p=>p.n===r.page))continue;
    const old=q.regions.find(x=>x.page===r.page);
    if(old)old.box=merge(old.box,r.box);else q.regions.push({page:r.page,box:r.box});
  }
  q.regions.sort((a,b)=>a.page-b.page);
  initial.provider_id=provider;
  if(typeof HandwritingReview==="undefined")return initial;
  const ctx=ExamCore.contextPages(q,exam.pages,exam.questions),last=q.regions[q.regions.length-1];
  const checked=await HandwritingReview.verify({q:{...initial,no:q.no,page:last.page,box:last.box},pages:ctx,provider,signal,opts:{subject:exam.subject,grade:exam.grade,key:[exam.key,'整卷分值记录（仅分值依据）：'+JSON.stringify(examScoresFor([q]))].filter(Boolean).join('\n'),reportRules:ExamReport.instructions()},effort:q.effort,
    ask:(prompt,o)=>examAsk(prompt,{...o,fixedProvider:true,maxTokens:o.purpose==="handwriting"?2048:Math.max(ExamGrade.outputLimit(q.effort),ExamGrade.retryLimit(q))},[q],o.purpose)});
  if(checked.answer_box)last.box=merge(last.box,checked.answer_box);
  const result=ExamCore.applyResult(q,checked);result.reading_review=checked.reading_review||null;result.provider_id=provider;return result;
}
async function examGradeBatch(job,signal){
  const images=job.pages.map(p=>p.blob),cropPages=[];
  // 多题共享整页；单题仍附局部放大图，便于独立重试与难题辨认。
  if(job.questions.length===1)for(const r of job.questions[0].regions){images.push(await examCrop(exam.pages.find(p=>p.n===r.page),r.box));cropPages.push(r.page)}
  let provider=provFor("grade");
  const raw=await examAsk(examGradePrompt(job,cropPages),{provider,images,effort:job.effort,maxTokens:job.outputLimit||ExamGrade.outputLimit(job.effort,job.questions.length),signal,onProvider:id=>{provider=id}},job.questions,job.questions.length>1?"batch":"single");
  return ExamGrade.results(job,raw).map(entry=>({...entry,provider}));
}
async function examSyncBook(q){
  if(!Store.loaded)await Store.init();
  const existing=Store.mistakes.find(m=>m.exam_id===exam.id&&m.exam_question_id===q.id);
  if(existing)q.bookId=existing.id;
  else if(q.bookId&&!Store.mistakes.some(m=>m.id===q.bookId)){q.bookId=null;q.bookImage=null}
  const r=q.result;if(!r)return;
  if(!ExamCore.canCollect(q)){
    if(q.bookId){await Store.remove(q.bookId);q.bookId=null;q.bookImage=null}return;
  }
  const primary=q.regions[q.regions.length-1],page=primary&&exam.pages.find(p=>p.n===primary.page);
  if(!page)throw Error("错题缺少关联原卷页面，请先框选。");
  const signature=JSON.stringify(q.regions);
  if(!q.bookImage||q.bookImage.signature!==signature){
    const image=await examMistakeImage(q),id=(await api("POST","/api/images",{data:image.data})).id;
    if(!id)throw Error("原图保存失败，错题尚未收录，请重试。");q.bookImage={id,signature,ar:image.ar};
  }
  const item={reading_review:r.reading_review||null,exam_id:exam.id,exam_question_id:q.id,subject:exam.subject,grade:exam.grade,source:exam.title,no:q.no,question:r.question||q.question,student_answer:r.student_answer,correct_answer:r.correct_answer,explanation:(r.report&&r.report.correction)||r.explanation,verdict:r.verdict,knowledge_points:r.knowledge_points,error_type:r.error_type,image_id:q.bookImage.id,box:[0,0,1,1],img_ar:q.bookImage.ar||null,group_id:q.group?`exam-${exam.created_at}-${q.group}`:"",group_no:q.group||"",stem:r.stem||q.stem,hint:(r.report&&r.report.advice)||r.hint};
  if(q.bookId)await Store.update(q.bookId,item);else{const saved=await Store.add(item);q.bookId=saved.id}
}
async function examRun(questions){
  if(exam.busy)return;
  if(!questions.length){examStatus("没有需要批改的题目。");return}
  let jobs;try{jobs=ExamGrade.plan(questions,exam.pages,exam.questions)}catch(e){examStatus(e.message||"请先核对题目区域。",true);return}
  const selected=examGradeProviders();if(!selected.length){examStatus("请在“批改接口”中至少勾选一个可用的识图接口。",true);return}
  const controller=new AbortController(),started=Date.now(),concurrency=examGradeConcurrency();
  exam.busy=true;exam.controller=controller;exam.view="editor";
  let done=0,finished=0,index=0,pool,transport,timer;const active=new Map();
  const paint=()=>examStatus(`批改 ${done}/${questions.length} 个小问 · 已完成 ${finished}/${jobs.length} 组${active.size?`，正在第 ${[...active.values()].join("、")} 组`:""} · 并发上限 ${pool?.limit||concurrency}${pool&&pool.providers.some(p=>p.limit<concurrency)?"（遇限流已降低相应接口并发）":""}${selected.length>1?` · ${pool?pool.providers.map(p=>`${selected.find(s=>s.id===p.id)?.name||p.id} ${p.active}/${p.limit}`).join(" · "):""}`:""} · 已用 ${Math.round((Date.now()-started)/1000)} 秒`);
  const fail=(q,message)=>{q.status=q.result?"done":"error";q.error=message};
  // AI 并行，错题入库依次提交，避免并发初始化覆盖刚保存的本地列表。
  let bookQueue=Promise.resolve();
  const syncBook=q=>{const task=bookQueue.then(()=>examSyncBook(q));bookQueue=task.catch(()=>{});return task};
  const worker=async()=>{
    while(index<jobs.length&&!controller.signal.aborted){
      const n=index++,job=jobs[n];active.set(job,n+1);
      job.questions.forEach(q=>{if(job.outputLimit)q.output_retry_limit=job.outputLimit;q.status="running";q.error=""});examRenderSoon();paint();
      try{
        const results=await examGradeBatch(job,controller.signal);
        for(const entry of results){
          if(controller.signal.aborted)break;
          const q=entry.q;
          if(entry.error){fail(q,entry.error);done++;examPersistSoon();examRenderSoon();paint();continue}
          try{
            const result=await examFinishGrade(q,entry.raw,controller.signal,entry.provider);
            if(controller.signal.aborted)break;
            q.result=result;q.status="done";delete q.output_retry_limit;examPersistSoon();examRenderSoon();paint();
            try{await syncBook(q);q.bookError=""}catch(e){q.bookError=e.message||"错题未能保存"}
          }catch(e){if(controller.signal.aborted)break;fail(q,e.message||"批改失败，请仅重试此题。")}
          done++;examPersistSoon();examRenderSoon();paint();
        }
      }catch(e){if(!controller.signal.aborted)for(const q of job.questions){fail(q,e.message||"本组批改失败，请手动重试未完成题。");done++}}
      finally{
        for(const q of job.questions)if(q.status==="running")q.status=q.result?"done":"queued";
        active.delete(job);finished++;examPersistSoon();examRenderSoon();paint();
      }
    }
  };
  try{
    examGradeRunProviders=selected;examStatus("正在启动批改…");renderExam();
    pool=ExamGrade.createPool({limit:concurrency,providers:selected,signal:controller.signal,onChange:paint});examGradePool=pool;
    if(Math.min(concurrency,jobs.length)>6){
      examStatus("正在建立并行批改连接…");
      transport=await aiOpenChannel({limit:concurrency,signal:controller.signal,multiProvider:selected.length>1});examGradeTransport=transport;
    }
    timer=setInterval(paint,1000);
    // 每个工作线程依次处理一组，基础批改和手写复核共享同一请求池。
    const settled=await Promise.allSettled(Array.from({length:Math.min(concurrency,jobs.length)},worker));
    const fatal=settled.find(r=>r.status==='rejected');if(fatal)throw fatal.reason;
    const failed=questions.filter(q=>q.error).length;
    examStatus(controller.signal.aborted?"已停止，已完成的结果保留，可继续未完成题。":failed?`${failed} 个小问未批成，其他结果已保留；请仅重试失败题。`:"批改完成，请对照原卷核对结果和标记位置。",!!failed&&!controller.signal.aborted);
  }catch(e){examStatus(controller.signal.aborted?"已停止，已完成的结果保留，可继续未完成题。":e.message||"批改中断，已完成的结果保留。",!controller.signal.aborted)}
  finally{
    clearInterval(timer);pool?.close();if(examGradePool===pool)examGradePool=null;
    transport?.close();if(examGradeTransport===transport)examGradeTransport=null;
    examGradeRunProviders=null;
    exam.busy=false;exam.controller=null;if(exam.questions.some(q=>q.status==="done"&&q.result))exam.view="report";renderExam();examPersistSoon();
  }
}
async function examExport(){
  if(exam.busy)return;
  if(ExamCore.stats(exam.questions).unfinished&&!confirm("还有题目未完成，导出的原卷上这些题不会有批改记号。继续导出吗？"))return;
  examBusy(true);examStatus("正在生成 PDF…");
  try{if(!window.PDFLib)await loadScript("/vendor/pdf-lib/dist/pdf-lib.min.js");const bytes=await ExamPDF.build(exam,window.PDFLib,ExamCore,n=>examStatus(`正在生成第 ${n} 页…`));downloadFile((exam.title||"试卷")+"_批改.pdf",new Blob([bytes],{type:"application/pdf"}));exam.message="PDF 已生成，含批改标记、小问得分与满分，以及参考总分或已确认小计。"}catch(e){exam.message="PDF 导出失败："+(e.message||"请重试");toast(exam.message)}finally{examBusy(false)}
}
function examReset(){
  for(const p of exam.pages)URL.revokeObjectURL(p.url);
  Object.assign(exam,{view:"editor",title:"",sources:[],pages:[],questions:[],scoreRules:[],scoreErrors:{},scanned:new Set(),scanErrors:{},scanRuns:[],gradeRuns:[],gradeConcurrency:null,gradeProviderIds:null,edit:null,markMode:null,boxMode:null,message:"",imageIds:{},id:newId("ex"),created_at:Date.now()});clearTimeout(examSaveTimer);examPersist().catch(()=>{});renderExam();
}
$("#examApp").addEventListener("change",async ev=>{
  const t=ev.target;if(exam.busy)return;if(t.id==="examFiles"){await examLoadFiles([...t.files]);return}
  if(t.id==="examSubject"){exam.subject=t.value.trim();examPersistSoon();return}if(t.id==="examGrade"){exam.grade=t.value;examPersistSoon();return}if(t.id==="examKey"){exam.key=t.value;examPersistSoon();renderExam();return}
  if(t.id==="examGradeConcurrency"){
    const n=Number(t.value);exam.gradeConcurrency=t.value!==""&&Number.isInteger(n)&&n>=1&&n<=26?n:null;renderExam();return;
  }
  if(t.dataset?.examProvider){
    const ids=new Set(examGradeProviders().map(p=>p.id));if(t.checked)ids.add(t.dataset.examProvider);else ids.delete(t.dataset.examProvider);exam.gradeProviderIds=[...ids];renderExam();return;
  }
  if(t.hasAttribute("data-exam-all")){exam.questions.forEach(q=>q.selected=t.checked);renderExam();return}
  const card=t.closest("[data-eqid]"),q=card&&examFind(card.dataset.eqid);if(!q)return;
  if(t.hasAttribute("data-exam-select")){q.selected=t.checked;return}
  const field=t.dataset.examField;if(field){if(field==="effort"){q.effort=ExamCore.effort(Number(t.value));q.effort_manual=true}else{q[field]=t.value.trim();ExamCore.clearEffortSuggestion(q)}if(field==="no"&&q.result){await examInvalidate(q,"题号已修改，请重新批改或核对并保存。")}renderExam()}
});
$("#examApp").addEventListener("click",ev=>examClick(ev).catch(e=>{examStatus(e.message||"操作失败，请重试。",true);toast(exam.message)}));
async function examClick(ev){
  const top=ev.target.closest("[data-exam-action]");
  if(top){
    const a=top.dataset.examAction;if(exam.busy&&a!=="stop")return;
    if(a==="providers-default"){exam.gradeProviderIds=null;renderExam();return}
    if(a==="view-report"||a==="view-editor"){exam.view=a==="view-report"?"report":"editor";renderExam();return}
    if(a==="report-edit"){const q=examFind(top.dataset.reportQid);if(q){exam.view="editor";exam.edit=q.id;renderExam();const card=[...$("#examApp").querySelectorAll("[data-eqid]")].find(el=>el.dataset.eqid===q.id);if(card)card.scrollIntoView({behavior:"smooth",block:"center"})}return}
    if(a==="confirm-page"){const n=Number(top.dataset.examPageConfirm);exam.scanned.add(n);delete exam.scanErrors[n];exam.message=`第 ${n} 页已手动确认，请检查是否漏题。`;renderExam();return}
    if(a==="scan"){await examScan(false);return}if(a==="retry-scan"){await examScan(true);return}if(a==="scores"){await examSupplementScores();return}
    if(a==="stop"){if(exam.controller){examStatus("正在停止，已完成的结果会保留…");exam.controller.abort()}return}
    if(a==="reset"){if(!exam.questions.length||confirm("重新上传会清除本次试卷的识别和批改结果。继续吗？"))examReset();return}
    if(a==="add"){const q={id:newId("eq"),no:"?",section:"",group:"",stem:"",question:"",regions:[],scan_warning:"请填写题号并在原图框选题目区域。",effort:effortLevel(),effort_manual:true,status:"queued",result:null};exam.questions.push(q);exam.edit=q.id;renderExam();return}
    if(a==="batch-effort"){const n=Number($("#examBatchEffort").value),qs=exam.questions.filter(q=>q.selected);if(!qs.length){toast("请先选择题目");return}qs.forEach(q=>{q.effort=ExamCore.effort(n);q.effort_manual=true});renderExam();return}
    if(a==="suggest-effort"){if(!examCanAdjust())return;const n=ExamCore.applyEffortSuggestions(exam.questions);exam.message=n?`已对 ${n} 题采用建议强度；手动设置和已批结果保留。`:"没有可自动调整的题目；手动设置的题可逐题采用建议。";renderExam();return}
    if(a==="grade"){
      if(exam.questions.some(q=>!q.no.trim()||q.no.trim()==="?")){examStatus("请先补充未识别的题号。",true);toast(exam.message);return}
      const missing=exam.questions.filter(q=>q.status!=="done"&&!q.regions.length);if(missing.length){examStatus(`还有 ${missing.length} 题没有框选区域。`,true);toast(exam.message);return}
      const d=ExamCore.duplicateNumbers(exam.questions);if(d.length&&!confirm("存在重复题号，请确认不是同一小问被重复识别。仍然开始批改吗？"))return;
      await examRun(exam.questions.filter(q=>q.status!=="done"));return;
    }
    if(a==="export"){await examExport();return}
  }
  const b=ev.target.closest("[data-exam-act]"),card=b&&b.closest("[data-eqid]"),q=card&&examFind(card.dataset.eqid);if(!q)return;
  const act=b.dataset.examAct;if(exam.busy)return;
  if(act==="suggest-effort"){if(examCanAdjust()){ExamCore.applyEffortSuggestions([q],{protectManual:false});renderExam()}return}
  if(act==="sync"){examBusy(true);try{await examSyncBook(q);q.bookError=""}catch(e){q.bookError=e.message||"保存失败"}finally{examBusy(false)}return;}
  if(act==="edit"){exam.edit=exam.edit===q.id?null:q.id;renderExam();return}
  if(act==="cancel-edit"){exam.edit=null;renderExam();return}
  if(act==="region"){exam.boxMode=exam.boxMode===q.id?null:q.id;exam.markMode=null;renderExam();return}
  if(act==="marker"){exam.markMode=exam.markMode===q.id?null:q.id;exam.boxMode=null;renderExam();return}
  if(act==="one"){await examRun([q]);return}
  if(act==="remove"){
    if(!confirm(`删除第 ${q.no} 题${q.bookId?"并从错题本移除本次记录":""}？`))return;
    try{if(q.bookId)await Store.remove(q.bookId);exam.questions=exam.questions.filter(x=>x!==q);if(exam.edit===q.id)exam.edit=null;if(exam.boxMode===q.id)exam.boxMode=null;if(exam.markMode===q.id)exam.markMode=null;renderExam()}catch(e){toast(e.message||"删除失败")};return;
  }
  if(act==="merge"){
    const other=examFind(card.querySelector("[data-exam-merge]").value);if(!other)return;
    if(q.result||other.result){toast("请在批改前合并；已经批改的题请先核对处理。 ");return}
    if(q.regions.some(r=>other.regions.some(x=>x.page===r.page))){toast("同一页的区域不能自动合并，请重新框选。");return}
    q.regions.push(...other.regions);q.regions.sort((x,y)=>x.page-y.page);q.stem=q.stem||other.stem;q.question=[q.question,other.question].filter(Boolean).join("\n");ExamCore.mergeEffortSuggestion(q,other);q.scan_warning="已手动合并，请确认题干和区域。";exam.questions=exam.questions.filter(x=>x!==other);renderExam();return;
  }
  if(act==="save"){
    const patch={};for(const el of card.querySelectorAll("[data-edit]"))patch[el.dataset.edit]=el.value.trim();
    if(!patch.question){toast("请填写题目");return}if(["wrong","partial","blank"].includes(patch.verdict)&&!patch.correct_answer){toast("请填写正确答案，或保留待核对");return}
    if(patch.verdict==="blank"&&patch.student_answer&&!/^(?:[（(]?(?:空|空白|未作答|无作答)[）)]?)$/.test(patch.student_answer)){toast("作答不为空，请选择其他结论或待核对");return}
    if(q.question!==patch.question||q.stem!==patch.stem)ExamCore.clearEffortSuggestion(q);q.question=patch.question;q.stem=patch.stem;
    if(!q.result)q.result={knowledge_points:[],error_type:""};
    if(Object.entries(patch).some(([k,v])=>(q.result[k]||"")!==v)){q.result.report=null;q.result.reading_review=null;}
    Object.assign(q.result,patch,{review_reason:patch.verdict==="review"?"等待老师核对。":""});q.status="done";q.error="";q.bookError="";
    examBusy(true);try{await examSyncBook(q)}catch(e){q.bookError=e.message||"错题收录失败";toast(q.bookError)}
    finally{exam.edit=null;examBusy(false)}return;
  }
}
let examPointer=null;
$("#examApp").addEventListener("pointerdown",ev=>{
  const paper=ev.target.closest("[data-exam-page]");if(!paper||(!exam.boxMode&&!exam.markMode)||exam.busy)return;
  ev.preventDefault();const rect=paper.getBoundingClientRect();const xy=e=>({x:Math.max(0,Math.min(1,(e.clientX-rect.left)/rect.width)),y:Math.max(0,Math.min(1,(e.clientY-rect.top)/rect.height))});
  examPointer={paper,page:Number(paper.dataset.examPage),start:xy(ev),rect};paper.setPointerCapture(ev.pointerId);
});
$("#examApp").addEventListener("pointerup",async ev=>{
  if(!examPointer)return;const {page,start,rect}=examPointer;examPointer=null;
  const end={x:Math.max(0,Math.min(1,(ev.clientX-rect.left)/rect.width)),y:Math.max(0,Math.min(1,(ev.clientY-rect.top)/rect.height))};
  if(exam.markMode){const q=examFind(exam.markMode);if(q)q.marker={page,x:end.x,y:end.y};exam.markMode=null;renderExam();return}
  const q=examFind(exam.boxMode);if(!q)return;
  const box=[Math.min(start.x,end.x),Math.min(start.y,end.y),Math.max(start.x,end.x),Math.max(start.y,end.y)];
  if(box[2]-box[0]<.01||box[3]-box[1]<.01){toast("请按住鼠标或手指拖出题目区域");return}
  q.regions=q.regions.filter(r=>r.page!==page);q.regions.push({page,box});q.regions.sort((a,b)=>a.page-b.page);ExamCore.clearEffortSuggestion(q);q.scan_warning="已手动调整区域，请确认完整包含题目和作答。";delete q.marker;if(q.result)await examInvalidate(q,"区域已更改，请重新批改或核对并保存。");renderExam();
});
$("#examApp").addEventListener("pointercancel",()=>{examPointer=null});

/* 跨页错题把所有框选片段连在同一张原图中，避免只收入最后一页。 */
async function examMistakeImage(q){
  const pieces=[];
  for(const r of q.regions){const p=exam.pages.find(x=>x.n===r.page);if(!p)throw Error("错题页面缺失");const blob=await examCrop(p,r.box),image=await decodeImage(blob);pieces.push({image,page:r.page,w:image.width||image.naturalWidth,h:image.height||image.naturalHeight})}
  const baseWidth=Math.min(1800,Math.max(...pieces.map(x=>x.w))),gap=44;
  const total=pieces.reduce((h,p)=>h+p.h*baseWidth/p.w+gap,0),scale=Math.min(1,14000/total);
  const c=document.createElement("canvas");c.width=Math.max(1,Math.round(baseWidth*scale));c.height=Math.max(1,Math.round(total*scale));const x=c.getContext("2d");x.fillStyle="#fff";x.fillRect(0,0,c.width,c.height);let y=0;
  for(const p of pieces){const h=p.h*baseWidth/p.w*scale;x.fillStyle="#555";x.font=`${Math.max(12,22*scale)}px sans-serif`;x.fillText(`第 ${p.page} 页 · 第 ${q.no} 题`,12*scale,y+28*scale);y+=gap*scale;x.drawImage(p.image,0,y,c.width,h);y+=h}
  return {data:c.toDataURL("image/jpeg",.94),ar:c.width/c.height};
}

/* 原卷与进度仅保存在当前浏览器的当前账号下；错题通过 Store 同步到服务器。 */
let examDraftDb=null,examSaveTimer=null;
function examDatabase(){
  if(!examDraftDb)examDraftDb=new Promise((resolve,reject)=>{
    if(!window.indexedDB){reject(Error("当前浏览器不支持保存试卷进度"));return}
    const req=window.indexedDB.open("hongbi-exam",1);req.onupgradeneeded=()=>req.result.createObjectStore("drafts");req.onerror=()=>reject(req.error);req.onsuccess=()=>resolve(req.result);
  });return examDraftDb;
}
function examPersistSoon(){
  if(!exam.owner||!exam.pages.length)return;clearTimeout(examSaveTimer);
  examSaveTimer=setTimeout(()=>examPersist().catch(()=>examStatus("浏览器未能保存本卷进度，请在关闭页面前导出 PDF。",true)),300);
}
async function examPersist(){
  if(!exam.owner)return;const db=await examDatabase();
  const data={id:exam.id,view:exam.view,title:exam.title,sources:exam.sources,pages:exam.pages.map(({url,...p})=>p),questions:exam.questions,scoreRules:exam.scoreRules,scoreErrors:exam.scoreErrors,scanned:[...exam.scanned],scanErrors:exam.scanErrors,scanRuns:exam.scanRuns,gradeRuns:exam.gradeRuns,gradeConcurrency:exam.gradeConcurrency,gradeProviderIds:exam.gradeProviderIds,subject:exam.subject,grade:exam.grade,key:exam.key,created_at:exam.created_at};
  await new Promise((resolve,reject)=>{const tx=db.transaction("drafts","readwrite");tx.objectStore("drafts").put(data,exam.owner);tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error||Error("保存中断"))});
}
async function examRestore(owner){
  clearTimeout(examSaveTimer);
  for(const p of exam.pages)URL.revokeObjectURL(p.url);
  Object.assign(exam,{id:newId("ex"),view:"editor",owner,title:"",sources:[],pages:[],questions:[],scoreRules:[],scoreErrors:{},scanned:new Set(),scanErrors:{},scanRuns:[],gradeRuns:[],gradeConcurrency:null,gradeProviderIds:null,busy:false,controller:null,edit:null,boxMode:null,markMode:null,message:"",imageIds:{},created_at:Date.now()});
  try{
    const db=await examDatabase(),saved=await new Promise((resolve,reject)=>{const r=db.transaction("drafts").objectStore("drafts").get(owner);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)});
    if(!saved||!Array.isArray(saved.pages))return;
    Object.assign(exam,saved,{scoreRules:ExamReport.scoreRules(saved.scoreRules),scoreErrors:saved.scoreErrors||{},view:saved.view==="report"?"report":"editor",gradeProviderIds:examProviderIds(saved.gradeProviderIds),gradeConcurrency:Number.isInteger(saved.gradeConcurrency)&&saved.gradeConcurrency>=1&&saved.gradeConcurrency<=26?saved.gradeConcurrency:null,owner,scanned:new Set(saved.scanned||[]),busy:false,controller:null,edit:null,markMode:null,boxMode:null});
    exam.pages=exam.pages.map(p=>({...p,url:URL.createObjectURL(p.blob)}));exam.questions.forEach(q=>{if(q.status==="running")q.status=q.result?"done":"queued"});exam.message="已恢复当前浏览器中上次的试卷进度。";
  }catch(e){exam.message="当前浏览器无法保存试卷进度，关闭页面前请导出结果。"}
}
window.addEventListener("beforeunload",ev=>{if(exam.busy){ev.preventDefault();ev.returnValue=""}});

async function examInvalidate(q,message){
  q.result=null;q.status="queued";q.error=message;
  try{await examSyncBook({...q,result:{verdict:"review"}});q.bookId=null;q.bookImage=null}catch(e){q.bookError="旧记录移除失败，请在重新批改后重试同步。"}
}
