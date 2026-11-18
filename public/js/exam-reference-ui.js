/* 教师上传解析文件：本地读文件，独立调用现有接口整理，成功后自动存入同卷标准。 */
"use strict";
const examReferenceUi={owner:null,id:null,names:[],message:'',issues:[],runs:[],job:null,controller:null,imported:null,previous:null};
function examReferenceReset(){examReferenceUi.controller?.abort();Object.assign(examReferenceUi,{owner:exam.owner,id:exam.id,names:[],message:'',issues:[],runs:[],job:null,controller:null,imported:null,previous:null})}
function examReferencePending(){return examReferenceUi.owner===exam.owner&&examReferenceUi.id===exam.id&&examTemplateUi.draft&&examTemplateUi.draft===examReferenceUi.imported}
function examReferenceUndo(){
 if(!examReferencePending())return;
 examTemplateUi.draft=examReferenceUi.previous?.draft||null;exam.trial=examReferenceUi.previous?.trial||{enabled:true,confirmed:null};examReferenceUi.imported=null;examReferenceUi.previous=null;examReferenceUi.message='已撤销本次整理，原有标准保留。';
}
// 与当前账号的试卷草稿一起保存在浏览器，刷新不重复整理已完成的资料。
function examReferenceSnapshot(){
 const u=examReferenceUi;if(u.owner!==exam.owner||u.id!==exam.id)return null;
 const pending=!!examReferencePending();if(!u.names.length&&!u.job&&!pending)return null;
 return {version:1,owner:u.owner,id:u.id,names:u.names,message:u.message,issues:u.issues,runs:u.runs,
  draft:pending?u.imported:null,previous:pending?u.previous:null,focus:pending?examTemplateUi.focus:null,
  job:u.job?{signature:u.job.signature,sources:u.job.sources,completed:[...u.job.completed],names:u.job.names}:null};
}
async function examReferenceRestore(saved){
 examReferenceReset();const u=examReferenceUi;
 if(!saved||saved.version!==1||saved.owner!==exam.owner||saved.id!==exam.id)return;
 u.names=Array.isArray(saved.names)?saved.names:[];u.issues=Array.isArray(saved.issues)?saved.issues:[];u.runs=Array.isArray(saved.runs)?saved.runs:[];u.message=typeof saved.message==='string'?saved.message:'';
 if(saved.job&&Array.isArray(saved.job.sources)&&Array.isArray(saved.job.completed)){
  const j=saved.job;
  if(j.signature===examReferenceSignature()){
   u.job={signature:j.signature,sources:j.sources,jobs:ExamReference.plan(j.sources),completed:new Map(j.completed),names:Array.isArray(j.names)?j.names:u.names};
   u.message='已恢复答案解析整理进度，点“继续整理未完成部分”即可；已完成部分不会重新请求。';
  }else u.message='题号、科目或年级已变化，请重新上传解析并核对。';
 }
 if(saved.draft&&Array.isArray(saved.draft.entries)){
  u.imported=saved.draft;u.previous=saved.previous||{draft:null,trial:{enabled:true,confirmed:null}};
  examTemplateUi.draft=u.imported;examTemplateUi.focus=Number(saved.focus)||0;
  u.message='已恢复尚未确认的答案解析，请核对并保存；无需重新上传或重新整理。';
 }
 if(u.job||u.imported)examTemplateUi.open=true;
 if(u.imported&&!u.job)await examReferenceAutoApply();
}
async function examReferenceAutoApply(){
 if(!examReferencePending())return false;
 const owner=exam.owner,id=exam.id;
 try{return await examTemplateSave({automatic:true});}
 catch(e){if(exam.owner===owner&&exam.id===id){examReferenceUi.message='解析已保留，暂未应用：'+e.message+' 处理后点“保存修改”重试，无需重新整理。';examTemplateUi.message=examReferenceUi.message;}return false;}
}
function examReferencePreviewHtml(){
 const pending=examReferencePending(),template=pending?examTemplateUi.draft:examReferenceUi.names.length?examTemplateEditable():null;if(!template)return '';const scoreCheck=ExamTemplate.scores(template,exam.questions,exam,{fillMissing:true}),entries=scoreCheck.draft.entries,skipped=entries.filter(e=>!e.answer?.trim()&&!e.criteria?.trim()).length;
 return `<details class="exam-reference-preview" open><summary>答案总览（${entries.length} 题${pending?' · 待保存':skipped?` · 已应用 ${entries.length-skipped} 题，跳过 ${skipped} 题`:' · 已用于本卷'}）</summary><div class="exam-reference-table"><table><thead><tr><th>题号</th><th>参考答案</th><th>满分</th><th></th></tr></thead><tbody>${entries.map((e,i)=>`<tr><td>${esc(e.no)}${e.section?`<small>${esc(e.section)}</small>`:''}</td><td>${e.answer?.trim()?mt(e.answer):e.criteria?.trim()?'已提取评分依据':`<span class="hint">${pending?'待补充':'待补充（已跳过）'}</span>`}</td><td>${examTemplateScoreIssue(scoreCheck,e)?'待核对'+(e.max!==null?'（原值 '+e.max+'）':''):e.max??'待核对'}${e.score_note?`<small>${esc(e.score_note)}</small>`:''}</td><td><button class="linkbtn" data-template-action="${pending?'entry':'question'}" data-template-qid="${pending?i:esc(exam.questions.find(q=>ExamTemplate.key(q)===ExamTemplate.key(e))?.id||'')}">修改</button></td></tr>`).join('')}</tbody></table></div></details>`;
}
function examReferenceHtml(){
 const u=examReferenceUi;if(u.owner!==exam.owner||u.id!==exam.id)examReferenceReset();
 return `<div class="exam-reference-upload"><div class="m-actions"><label class="btn primary small ${exam.busy||!exam.questions.length?'is-disabled':''}">上传答案解析<input id="examReferenceFiles" class="sr-only" type="file" multiple accept="image/*,.heic,.heif,.pdf,application/pdf,.docx,.txt,.md" ${exam.busy||!exam.questions.length?'disabled':''}></label>${u.job&&!exam.busy?'<button class="btn small" data-reference-action="continue">继续整理未完成部分</button>':''}${examReferencePending()&&!exam.busy?'<button class="linkbtn" data-reference-action="undo">撤销本次整理</button>':''}</div><p class="hint">${exam.questions.length?'上传一份 PDF、Word（.docx）或多张答案图片，自动按题号整理，成功后自动保存并用于本卷。':'先识别学生试卷题号，再上传对应答案解析。'} PDF 和图片合计最多 30 页。含复杂公式的 Word 建议另存为 PDF。</p><p class="hint">使用当前 AI 接口整理一次，按实际用量计费；保存后，同卷可重复使用。</p>${u.names.length?`<p class="hint">文件：${esc(u.names.join('、'))}</p>`:''}${u.message?`<p class="status" role="status">${esc(u.message)}</p>`:''}${u.issues.length?`<details><summary>需要核对的内容（${u.issues.length}）</summary><ul>${u.issues.map(x=>`<li>${esc(x)}</li>`).join('')}</ul></details>`:''}${examReferencePending()?`<p class="hint">请在下方补充缺失内容，或点“保存修改”重试保存；无需重新上传解析。</p>`:''}${examReferencePreviewHtml()}${u.runs.length?`<details><summary>解析整理用量 · ${u.runs.length} 次请求</summary><ul>${u.runs.map(r=>`<li>第 ${r.part} 部分 · ${r.success?'已返回':r.cancelled?'已停止':'未完成'} · ${r.seconds} 秒 · ${r.usage?`输入 ${r.usage.input??'未返回'}，输出 ${r.usage.output??'未返回'} tokens`:'接口未返回用量'}</li>`).join('')}</ul></details>`:''}</div>`;
}
function examReferenceCheck(signal){if(signal?.aborted)throw Object.assign(Error('已停止'),{code:'cancelled'})}
function examReferenceSignature(){return JSON.stringify([exam.subject,exam.grade,exam.questions.map(q=>[q.id,ExamTemplate.key(q)])])}
function examReferenceText(value,label){
 const text=String(value||'').trim();if(!text)throw Error(label+' 中没有读到文字，请上传 PDF 或图片。');if(text.length>120000)throw Error(label+' 文字过长，请拆分文件。');
 const out=[];for(let i=0;i<text.length;){let end=Math.min(text.length,i+26000);if(end<text.length){const line=text.lastIndexOf('\n',end);if(line>i+18000)end=line}out.push({label:label+'（文字 '+(out.length+1)+'）',text:text.slice(i,end)});i=end}
 return out;
}
async function examReferenceRead(files,signal,onProgress){
 if(files.length>30||files.reduce((n,f)=>n+f.size,0)>80e6)throw Error('解析文件最多 30 个，总大小不超过 80 MB。');
 const sources=[];let images=0;
 const image=async(blob,label)=>{if(++images>30)throw Error('解析 PDF 和图片合计最多 30 页，请拆分文件。');sources.push({blob,label})};
 for(const f of files){
  examReferenceCheck(signal);const name=(f.name||'答案图片'),lower=name.toLowerCase();onProgress('正在读取 '+name+'…');
  if(lower.endsWith('.pdf')||f.type==='application/pdf'){
   await ensurePdf();const pdf=await window.pdfjsLib.getDocument({data:await f.arrayBuffer(),cMapUrl:'/vendor/pdfjs/cmaps/',cMapPacked:true,standardFontDataUrl:'/vendor/pdfjs/standard_fonts/'}).promise;
   try{
    if(images+pdf.numPages>30)throw Error('解析 PDF 和图片合计最多 30 页，不会只读取前面部分。');
    for(let n=1;n<=pdf.numPages;n++){
     examReferenceCheck(signal);onProgress('正在读取 '+name+' · '+n+'/'+pdf.numPages+' 页');const page=await pdf.getPage(n),base=page.getViewport({scale:1}),vp=page.getViewport({scale:Math.min(2.5,2200/Math.max(base.width,base.height))});
     const c=document.createElement('canvas');c.width=Math.ceil(vp.width);c.height=Math.ceil(vp.height);const x=c.getContext('2d');x.fillStyle='#fff';x.fillRect(0,0,c.width,c.height);await page.render({canvasContext:x,viewport:vp}).promise;
     const blob=await toBlob(c,'image/jpeg',.94);if(!blob)throw Error('无法读取第 '+n+' 页');await image(blob,name+' · 第 '+n+' 页');page.cleanup?.();
    }
   }finally{await pdf.destroy()}
  }else if(lower.endsWith('.docx')){
   await ensureMammoth();const embedded=[];
   const r=await window.mammoth.convertToHtml({arrayBuffer:await f.arrayBuffer()},{convertImage:window.mammoth.images.imgElement(async img=>{
    const data=await img.read('base64'),bytes=Uint8Array.from(atob(data),c=>c.charCodeAt(0)),blob=new Blob([bytes],{type:img.contentType});embedded.push(blob);return {src:'data:'+img.contentType+';base64,'+data,alt:'参考插图'+embedded.length};
   })});
   if((r.messages||[]).some(x=>/oMath|equation|v:shape|pict/i.test(x.message||'')))throw Error(name+' 含有无法完整读取的公式或对象，请另存为 PDF 后上传。');
   const html=String(r.value||'').replace(/<img\b[^>]*alt="([^"]*)"[^>]*>/gi,'[$1]').replace(/<\/(?:p|li|tr|h[1-6])>/gi,'$&\n'),doc=new DOMParser().parseFromString(html,'text/html');
   const value=doc.body.textContent.trim();if(value)sources.push(...examReferenceText(value,name));
   for(let i=0;i<embedded.length;i++){examReferenceCheck(signal);const bitmap=await decodeImage(embedded[i]),blob=await toBlob(drawScaled(bitmap,2200),'image/jpeg',.94);if(!blob)throw Error('无法读取 Word 插图，请另存为 PDF。');await image(blob,name+' · 参考插图'+(i+1))}
   if(!value&&!embedded.length)throw Error(name+' 没有可读取的内容。');
  }else if(isHeic(f)||f.type?.startsWith('image/')||/\.(?:png|jpe?g|webp|gif)$/.test(lower)){
   await image(isHeic(f)?await heicToJpeg(f):f,name);
  }else if(/\.(?:txt|md)$/.test(lower)||f.type?.startsWith('text/'))sources.push(...examReferenceText(await f.text(),name));
  else throw Error(lower.endsWith('.doc')?'旧版 Word .doc 请另存为 .docx 或 PDF。':'不支持这个解析文件，请用 PDF、图片或 .docx。');
 }
 examReferenceCheck(signal);return sources.map((s,i)=>({...s,index:i+1}));
}
async function examReferenceImport(files,resume=false){
 if(exam.busy)return;const u=examReferenceUi;if(u.owner!==exam.owner||u.id!==exam.id)examReferenceReset();
 if(!exam.questions.length){u.message='请先识别学生试卷题号。';renderExam();return}
 const provider=provFor('grade'),p=provById(provider);if(!p){u.message='请先配置可用的 AI 接口。';renderExam();return}
 const owner=exam.owner,id=exam.id,signature=examReferenceSignature(),controller=new AbortController(),current=()=>exam.owner===owner&&exam.id===id;
 if(resume&&(!u.job||u.job.signature!==signature)){u.job=null;u.message='题号、科目或年级已变化，请重新上传解析后核对。';renderExam();return}
 const update=message=>{if(current()){u.message=message;renderExam()}};
 exam.busy=true;exam.controller=controller;u.controller=controller;u.open=true;examTemplateUi.open=true;renderExam();
 try{
  if(!resume){
   const sources=await examReferenceRead([...files],controller.signal,update);if(!current())return;
   if(sources.some(s=>s.blob)&&!p.vision)throw Error('当前接口不能读取图片，请选择支持识图的接口。');
   u.names=[...files].map(f=>f.name||'答案图片');u.issues=[];u.runs=[];
   u.job={signature,sources,jobs:ExamReference.plan(sources),completed:new Map(),names:u.names.slice()};
  }
  const job=u.job;
  if(job.sources.some(s=>s.blob)&&!p.vision)throw Error('当前接口不能读取图片，请选择支持识图的接口。');
  for(const part of job.jobs){
   if(job.completed.has(part.index))continue;examReferenceCheck(controller.signal);update('正在整理答案解析 '+(job.completed.size+1)+' / '+job.jobs.length+' 部分…');
   const started=Date.now();let usage={},success=false;
   try{
    const raw=await aiStream(ExamReference.prompt(part,exam.questions,exam),{provider,signal:controller.signal,images:part.sources.filter(s=>s.blob).map(s=>s.blob),effort:0,maxTokens:Math.min(32768,Number.isInteger(p.max_tokens)&&p.max_tokens>=128?p.max_tokens:32768),onUsage:value=>{if(value&&typeof value==='object')usage={...usage,...value}}});
    examReferenceCheck(controller.signal);if(!current())return;if(!raw||!Array.isArray(raw.entries))throw Error('解析整理结果不完整，请继续整理未完成部分。');
    job.completed.set(part.index,{job:part,raw});success=true;
   }finally{if(current())u.runs.push({part:part.index+1,seconds:Math.round((Date.now()-started)/100)/10,success,cancelled:controller.signal.aborted,usage:ExamScan.usage(usage)})}
  }
  examReferenceCheck(controller.signal);if(!current())return;
  const result=ExamReference.merge(exam.questions,exam,[...job.completed.values()],job.names);
  if(!examReferencePending())u.previous={draft:examTemplateUi.draft,trial:exam.trial};u.imported=result.draft;u.issues=result.issues;
  examTemplateUi.draft=result.draft;examTemplateUi.focus=result.missing.length?result.draft.entries.indexOf(result.missing[0]):0;examTemplateUi.message='答案解析已整理，正在自动保存并用于本卷。';examTemplateUi.open=true;exam.trial={...examTrial(),enabled:true};
  u.job=null;await examReferenceAutoApply();
 }catch(e){if(current())u.message=controller.signal.aborted?'已停止；已有成绩和标准保留，可继续未完成部分。':(e.message||'解析整理失败')+(u.job?' 已完成部分保留；继续时只请求未完成部分。':'')}
 finally{if(current()){
  exam.busy=false;if(exam.controller===controller)exam.controller=null;u.controller=null;renderExam();
  try{await examPersist()}catch(e){if(current()){u.message+=' 浏览器未能保存解析进度，请完成核对保存后再关闭页面。';renderExam()}}
 }}
}
$('#examApp').addEventListener('change',ev=>{if(ev.target.id==='examReferenceFiles'){const files=[...ev.target.files];ev.target.value='';if(files.length)examReferenceImport(files)}});
$('#examApp').addEventListener('click',ev=>{
 const b=ev.target.closest('[data-reference-action]');if(!b||exam.busy)return;
 if(b.dataset.referenceAction==='continue')examReferenceImport([],true);
 if(b.dataset.referenceAction==='undo'&&examReferencePending()){
  examReferenceUndo();renderExam();
 }
});
