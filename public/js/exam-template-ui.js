/* 默认使用教师提供的公共标准；上传解析自动保存，不自动学习学生修正。 */
"use strict";
const examTemplateUi={owner:null,templates:[],draft:null,selected:'',message:'',open:false,focus:null,loading:false};
function examTemplateResetUi(){Object.assign(examTemplateUi,{owner:exam.owner,templates:[],draft:null,selected:'',message:'',open:false,focus:null,loading:false})}
function examTrial(){return exam.trial||{enabled:true,confirmed:null}}
function examTrialTemplate(){return examTrial().enabled?examTrial().confirmed:null}
function examTemplateSkipped(q){return examTrial().enabled&&(examTrial().skipped||[]).some(e=>ExamTemplate.key(e)===ExamTemplate.key(q))}
function examTemplateEditable(){
 const t=examTrialTemplate(),skipped=examTrial().enabled?examTrial().skipped||[]:[],source=t||examTrial().skipped_source;
 if(!source||!t&&!skipped.length)return null;
 const order=new Map(exam.questions.map((q,i)=>[ExamTemplate.key(q),i]));
 return JSON.parse(JSON.stringify({...source,entries:[...(t?.entries||[]),...skipped].sort((a,b)=>(order.get(ExamTemplate.key(a))??Infinity)-(order.get(ExamTemplate.key(b))??Infinity))}));
}
function examTemplateReady(){
 if(typeof examReferencePending==='function'&&examReferencePending())throw Error('答案解析保存失败，请在“答案与评分标准”中点“保存修改”重试，或撤销本次整理。');
 const t=examTemplateEditable();if(!t)return;
 const issues=ExamTemplate.match(t,exam.questions,exam);
 issues.push(...ExamTemplate.scores(t,exam.questions,exam).issues.map(x=>x.message));
 if(issues.length)throw Error('同卷标准尚不能使用：'+issues.join('；')+'。也可先解除本卷模板。');
}
function examTrialKey(questions){return exam.key+(examTrial().enabled?ExamTemplate.prompt(examTrialTemplate(),questions):'')}
function examTrialPrepare(raw){return examTrial().enabled?ExamTemplate.prepare(raw):raw}
function examTrialResult(q,result){return examTrial().enabled?ExamTemplate.validate(q,result,{template:examTrialTemplate(),questions:exam.questions,context:exam}):result}
function examTrialResultHtml(q){
 const r=q.result;if(!r)return '';
 const ref=r.template_ref,check=r.local_check;
 return `${ref?`<p class="hint">批改依据：${esc(ref.name)} · v${ref.version}</p>`:''}${check?`<p class="${check.status==='review'?'grading-review-note':'hint'}">${check.status==='review'?'本地校验待核对：'+esc(check.issues.join('；')):check.status==='teacher'?'老师已核对本题；修改仅用于当前学生。':'已检查题号、分值及判分矛盾（不额外调用 AI）。'}</p>`:''}${examTrialTemplate()?'<button class="linkbtn" data-template-action="question" data-template-qid="'+esc(q.id)+'">修正本题公共标准</button>':''}`;
}
function examTemplateScoreIssue(check,e){return check.issues.find(x=>x.no===ExamReport.questionPath(e.no)[0]&&(x.section||'')===(e.section||'')&&(x.group||'')===(e.group||''))}
function examTemplateScoreHtml(source){
 if(!source)return '';
 const check=ExamTemplate.scores(source,exam.questions,exam);
 return check.issues.map(x=>`<p class="grading-review-note">${esc(x.message)} 分值核对前不能按此标准批改，已有成绩保留。</p>`).join('')+(check.pending.length?`<p class="hint">${check.pending.length} 个小问分值待核对：答案解析可保存和使用，这些小问暂不计分，不影响其他题。</p>`:'')+check.candidates.map((c,i)=>`<div class="grading-review-note"><p>第 ${esc(c.no)} 题满分 ${c.total} 分，原标准节点为 ${c.marks.join('、')} 分。若这些是累计分，可换算为：</p><ul>${c.entries.map(e=>`<li>${esc(e.no)}：${e.max} 分${ExamReport.questionPath(e.no).length>2?'（自动分配，参考）':''}</li>`).join('')}</ul><button class="btn small" data-template-action="cumulative" data-template-qid="${i}">按累计分换算（待保存）</button><p class="hint">请对照解析确认；只生成修改草稿，不调用 AI，不改已有成绩。</p></div>`).join('');
}
function examTemplateHtml(){
 if(examTemplateUi.owner!==exam.owner)examTemplateResetUi();
 const u=examTemplateUi,t=examTrial(),c=t.confirmed,d=u.draft;
 const changed=c?exam.questions.filter(q=>q.result&&(!q.result.template_ref||q.result.template_ref.id!==c.id||q.result.template_ref.version!==c.version)).length:0;
 const scope=examTemplateEditable(),mismatch=scope?ExamTemplate.match(scope,exam.questions,exam):[],skipped=exam.questions.filter(examTemplateSkipped);
 const field=(label,name,value,rows=2)=>`<label class="field"><span>${label}</span><textarea data-template-field="${name}" rows="${rows}">${esc(value||'')}</textarea></label>`;
 const index=d?Math.max(0,Math.min(d.entries.length-1,Number(u.focus)||0)):0,e=d?.entries[index];
 return `<div class="exam-template-panel"><div class="exam-template-content">${mismatch.length?`<p class="grading-review-note">${esc(mismatch.join('；'))}。请核对题目清单或解除模板后再批改。</p>`:''}${changed?`<p class="grading-review-note">${changed} 题保留原有结果，未按当前标准重批。</p>`:''}
 <p class="hint">已有解析自动保存并用于本卷；缺少答案和评分依据的题直接跳过，不新增批改请求。</p>${skipped.length?`<p class="hint">已跳过 ${skipped.length} 题（解析待补充）：${esc(skipped.map(q=>q.no).join('、'))}。补充后可继续批改，已有成绩保持原结果。</p>`:''}<div class="exam-template-picker"><button class="btn small" data-template-action="new" ${!exam.questions.length?'disabled':''}>手动填写本卷标准</button><select id="examTemplateSelect" aria-label="选择同卷模板"><option value="">选择已保存的同卷标准</option>${u.templates.map(t=>`<option value="${esc(t.id)}" ${u.selected===t.id?'selected':''}>${esc(t.name)} · v${t.version}</option>`).join('')}</select><button class="btn small" data-template-action="load" ${!u.selected?'disabled':''}>使用所选标准</button><button class="linkbtn" data-template-action="refresh" ${u.loading?'disabled':''}>${u.loading?'正在读取…':'刷新'}</button>${scope?'<button class="linkbtn" data-template-action="detach">解除本卷标准</button>':''}</div>
 ${u.message?`<p class="status" role="status">${esc(u.message)}</p>`:''}${examTemplateScoreHtml(d||scope)}
 ${d&&e?`<div class="exam-template-editor"><div class="exam-template-editor-head"><h3>${d.id?'核对公共标准':'填写公共标准'}</h3><span class="hint">已填写 ${d.entries.filter(x=>x.answer||x.criteria).length} / ${d.entries.length} 题</span></div><p class="hint">只填写公共答案与给分依据。“核对并修改”仍只改当前学生。</p><div class="exam-template-meta"><label class="field"><span>标准名称</span><input data-template-meta="name" value="${esc(d.name)}" maxlength="100"></label><details ${typeof examDisclosure==='function'?examDisclosure('template-meta'):''}><summary>标准来源与全卷要求</summary>${field('标准来源（答案页、官方细则或教师建议）','reference',d.reference)}${field('全卷评分要求','instructions',d.instructions)}</details></div>
 <div class="exam-template-nav"><label for="examTemplateEntrySelect">逐题填写</label><select id="examTemplateEntrySelect">${d.entries.map((x,i)=>`<option value="${i}" ${i===index?'selected':''}>第 ${esc(x.no)} 题${x.section?' · '+esc(x.section):''}${x.answer||x.criteria?'':' · 待填写'}</option>`).join('')}</select><div class="m-actions"><button class="btn small" data-template-action="entry" data-template-qid="${index-1}" ${index===0?'disabled':''} aria-label="上一题公共标准">上一题</button><button class="btn small" data-template-action="entry" data-template-qid="${index+1}" ${index===d.entries.length-1?'disabled':''} aria-label="下一题公共标准">下一题</button></div></div>
 <section class="exam-template-current" data-template-index="${index}"><div class="exam-template-editor-head"><h3>第 ${esc(e.no)} 题${e.group?' · 题组 '+esc(e.group):''}</h3><span class="hint">${index+1} / ${d.entries.length}</span></div><div class="exam-template-answer">${field('参考答案','answer',e.answer,3)}<label class="field"><span>本小问满分</span><input type="number" data-template-field="max" value="${e.max??''}" min="0.001" max="10000" step="any" placeholder="未知可留空"><span class="hint">不填大题总分或累计分</span>${e.score_note?`<span class="hint">${esc(e.score_note)}</span>`:''}</label></div>${field('评分要求 / 解析','criteria',e.criteria)}<details class="exam-template-extras" ${typeof examDisclosure==='function'?examDisclosure('template-extra-'+index):''}><summary>题干、其他解法与步骤分</summary>${field('公共题干（勿含学生作答）','question',e.question)}${field('共用条件','stem',e.stem)}${field('认可的其他解法','alternatives',e.alternatives)}${field('步骤分（每行“评分环节 | 分数”，合计须等于满分）','stepsText',e.stepsText??(e.steps||[]).map(s=>s.label+' | '+s.max).join('\n'),3)}</details></section>
 <div class="m-actions"><button class="btn primary small" data-template-action="apply">保存修改</button><button class="btn small" data-template-action="cancel">取消编辑</button>${d.id?'<button class="linkbtn danger" data-template-action="delete">删除此标准</button>':''}</div></div>`:''}
 <details class="exam-template-help" ${typeof examDisclosure==='function'?examDisclosure('template-help'):''}><summary>同卷标准如何使用</summary><p class="hint">每份学生卷仍独立识别和批改，拍摄位置变化时重新定位。公共标准不会自动复制学生作答；没有官方细则时，保存的是教师提供的建议标准。更新标准不改旧成绩。本地校验检查明显矛盾，不新增 AI 请求。</p></details></div></div>`;
}
async function examTemplateSave({automatic=false}={}){
 const u=examTemplateUi;if(!u.draft)return false;
 let raw=JSON.parse(JSON.stringify(u.draft));
 for(const e of raw.entries)if(e.stepsText!==undefined)e.steps=e.stepsText.trim()?e.stepsText.trim().split('\n').map(line=>{const a=line.split('|');if(a.length!==2)throw Error('步骤分每行请用“评分环节 | 分数”。');return {label:a[0].trim(),max:Number(a[1])}}):[];
 const issues=ExamTemplate.match(raw,exam.questions,exam);if(issues.length)throw Error(issues.join('；'));
 const scoreCheck=ExamTemplate.scores(raw,exam.questions,exam,{fillMissing:true});if(scoreCheck.issues.length)throw Error(scoreCheck.issues.map(x=>x.message).join('；'));raw=scoreCheck.draft;
 const usable=raw.entries.filter(e=>[e.answer,e.criteria].some(v=>typeof v==='string'&&v.trim())),skipped=raw.entries.filter(e=>!usable.includes(e));
 const score_groups=(raw.score_groups||[]).filter(g=>raw.entries.filter(e=>ExamReport.questionPath(e.no)[0]===g.no&&(e.section||'')===g.section&&(e.group||'')===g.group).every(e=>usable.includes(e)));
 const clean=usable.length?ExamTemplate.clean({...raw,score_groups,entries:usable}):null;
 const owner=exam.owner,id=exam.id,wasBusy=exam.busy,current=()=>exam.owner===owner&&exam.id===id;examBusy(true);
 try{
  let t=null;
  if(clean&&raw.id){
   const latest=(await api('GET','/api/exam/templates/'+encodeURIComponent(raw.id))).template;if(!current())return false;
   if(!latest||latest.version!==raw.version)throw Error('模板已在别处修改或删除。请刷新列表、重新载入；已有结果保留。');
   t=JSON.stringify(ExamTemplate.clean(latest))===JSON.stringify(clean)?latest:(await api('PATCH','/api/exam/templates/'+encodeURIComponent(raw.id),{...clean,version:raw.version})).template;
  }else if(clean)t=(await api('POST','/api/exam/templates',clean)).template;
  if(!current())return false;
  if(typeof examReferencePending==='function'&&examReferencePending()){
   examReferenceUi.imported=null;examReferenceUi.previous=null;examReferenceUi.message=skipped.length?`已应用 ${usable.length} 题解析，已跳过 ${skipped.length} 题（解析待补充），可直接批改其余题目。`:automatic?'答案解析已自动保存并用于本卷，可直接开始批改。':'答案解析修改已保存，可用于本卷和后续同卷。';
  }
  const scoreMessage=scoreCheck.pending.length?` ${scoreCheck.pending.length} 个小问分值待核对，暂不计分，不影响其他题。`:'';
  if(typeof examReferenceUi!=='undefined'&&examReferenceUi.names.length)examReferenceUi.message=(skipped.length?`已应用 ${usable.length} 题解析，已跳过 ${skipped.length} 题（解析待补充），可直接批改其余题目。`:automatic?'答案解析已自动保存并用于本卷，可直接开始批改。':'答案解析修改已保存，可用于本卷和后续同卷。')+scoreMessage;
  const skipped_source=skipped.length?Object.fromEntries(['name','subject','grade','reference','instructions'].map(k=>[k,raw[k]||''])):null;
  exam.trial={enabled:true,confirmed:t?JSON.parse(JSON.stringify(t)):null,skipped,skipped_source};if(t){u.templates=u.templates.filter(x=>x.id!==t.id);u.templates.unshift(t);}u.draft=null;u.selected=t?.id||'';u.message=skipped.length?`已应用 ${usable.length} 题解析，跳过 ${skipped.length} 题（解析待补充）。已有批改保持原结果。`:(automatic?'已自动用于本卷：':'已用于本卷：')+t.name+' · v'+t.version+'。已有批改保持原结果。';
  u.message+=scoreMessage;
  if(/答案解析保存失败|解析分值有疑点/.test(exam.message))examStatus('答案解析已保存，可开始批改。'+scoreMessage);
  if(skipped.length||/答案解析尚有待补充|答案解析尚未确认/.test(exam.message))examStatus(u.message);
  try{await examPersist()}catch(e){if(current())u.message+=' 浏览器未能保存本卷进度；已保存标准可从列表重新载入。';}
  return true;
 }finally{if(current()){exam.busy=wasBusy;renderExam();}}
}
async function examTemplateRefresh(){
 const owner=exam.owner,id=exam.id,u=examTemplateUi;u.loading=true;renderExam();
 try{const r=await api('GET','/api/exam/templates');if(exam.owner!==owner||exam.id!==id)return;u.templates=r.templates;u.message='已读取 '+r.templates.length+' 份公共标准。'}
 catch(e){if(exam.owner===owner&&exam.id===id)u.message=e.message||'模板读取失败，请重试。'}
 finally{if(exam.owner===owner&&exam.id===id){u.loading=false;renderExam()}}
}
async function examTemplateAction(action,qid){
 if(exam.busy)return;
 const u=examTemplateUi,c=examTrialTemplate();
 if(action==='cumulative'){
  const source=u.draft||examTemplateEditable();if(!source)return;
  const candidate=ExamTemplate.scores(source,exam.questions,exam).candidates[Number(qid)];if(!candidate)return;
  const d=JSON.parse(JSON.stringify(source)),fixed=new Map(candidate.entries.map(e=>[ExamTemplate.key(e),e]));
  d.entries=d.entries.map(e=>fixed.get(ExamTemplate.key(e))||e);d.score_groups=[...(d.score_groups||[]),candidate.score_group];
  u.draft=d;u.focus=d.entries.findIndex(e=>fixed.has(ExamTemplate.key(e)));u.open=true;u.message='已按累计分生成修正草稿，请核对后点“保存修改”。没有调用 AI；已有成绩保持原结果。';examPersistSoon();renderExam();return;
 }
 if(action==='refresh'){await examTemplateRefresh();return}
 if(action==='entry'){if(!u.draft)return;u.focus=Math.max(0,Math.min(u.draft.entries.length-1,Number(qid)||0));renderExam();return}
 if(action==='new'){if(!exam.questions.length)return;if(u.draft&&!confirm('新建会替换尚未保存的模板编辑，继续吗？'))return;u.draft=ExamTemplate.draft(exam.questions,{...exam,title:exam.sources[0]?.name||'新试卷标准'});u.focus=0;u.open=true;u.message='请填写公共答案或评分要求；未从学生批改结果复制内容。'}
 if(action==='load'){
  if(u.draft&&!confirm('载入会替换尚未保存的公共标准编辑，继续吗？'))return;
  if(!u.selected)return;
  const owner=exam.owner,id=exam.id;examBusy(true);let t;
  try{t=(await api('GET','/api/exam/templates/'+encodeURIComponent(u.selected))).template}finally{if(exam.owner===owner&&exam.id===id)exam.busy=false}
  if(exam.owner!==owner||exam.id!==id)return;
  u.draft=JSON.parse(JSON.stringify(t));u.focus=0;u.open=true;await examTemplateSave();return;
 }
 if(action==='question'){
  const q=examFind(qid),editable=examTemplateEditable();if(!editable||!q)return;
  if(u.draft&&!confirm('打开本题公共标准会替换尚未保存的模板编辑，继续吗？'))return;
  u.draft=editable;u.focus=editable.entries.findIndex(e=>ExamTemplate.key(e)===ExamTemplate.key(q));u.open=true;u.message='正在修正公共标准；没有复制该学生的作答或老师对其个人的修改。';
 }
 if(action==='cancel'){
  if(typeof examReferencePending==='function'&&examReferencePending())examReferenceUndo();
  else u.draft=null;
  u.focus=null;u.message='已取消公共标准编辑，原有标准保留。';
 }
 if(action==='detach'){exam.trial={enabled:true,confirmed:null};u.draft=null;u.message='已解除本卷模板，保留已有结果；本地校验仍开启。'}
 if(action==='apply'){
  await examTemplateSave();return;
 }
 if(action==='delete'){
  const d=u.draft;if(!d?.id||!confirm('删除这份公共模板？已批卷和当前已确认的版本快照会保留。'))return;
  const owner=exam.owner,id=exam.id;examBusy(true);
  try{await api('DELETE','/api/exam/templates/'+encodeURIComponent(d.id),{version:d.version});if(exam.owner!==owner||exam.id!==id)return;u.templates=u.templates.filter(t=>t.id!==d.id);u.draft=null;u.selected='';u.message='模板已删除，当前卷与已有结果保留。'}finally{if(exam.owner===owner&&exam.id===id)exam.busy=false}
 }
 renderExam();
 if(['apply','cancel','detach'].includes(action)){
  const owner=exam.owner,id=exam.id;
  try{await examPersist()}catch(e){if(exam.owner===owner&&exam.id===id){u.message+=' 浏览器未能保存本卷进度；已保存的公共标准可从列表重新载入。';renderExam()}}
 }
 if(action==='question')$('#examApp .exam-template-editor')?.scrollIntoView({behavior:'smooth',block:'start'});
}
$('#examApp').addEventListener('toggle',ev=>{if(ev.target.matches?.('[data-template-panel]'))examTemplateUi.open=ev.target.open},true);
$('#examApp').addEventListener('change',async ev=>{
 const t=ev.target;if(exam.busy)return;
 if(t.id==='examTemplateSelect'){examTemplateUi.selected=t.value;renderExam();return}
 if(t.id==='examTemplateEntrySelect'){examTemplateUi.focus=Number(t.value);renderExam();return}
 examTemplateCapture(t);
});
function examTemplateCapture(t){
 const d=examTemplateUi.draft;if(exam.busy||!d)return;
 if(t.dataset.templateMeta)d[t.dataset.templateMeta]=t.value;
 if(t.dataset.templateField){const card=t.closest('[data-template-index]'),target=card?d.entries[Number(card.dataset.templateIndex)]:d;target[t.dataset.templateField]=t.dataset.templateField==='max'?(t.value===''?null:Number(t.value)):t.value;if(t.dataset.templateField==='max'){delete target.score_note;d.score_groups=(d.score_groups||[]).filter(g=>!(g.no===ExamReport.questionPath(target.no)[0]&&(g.section||'')===(target.section||'')&&(g.group||'')===(target.group||'')));}}
  if(t.dataset.templateMeta||t.dataset.templateField)examPersistSoon();
}
$('#examApp').addEventListener('input',ev=>examTemplateCapture(ev.target));
$('#examApp').addEventListener('click',async ev=>{
 const b=ev.target.closest('[data-template-action]');if(!b)return;
 try{await examTemplateAction(b.dataset.templateAction,b.dataset.templateQid)}catch(e){examTemplateUi.message=e.message||'操作失败，请重试。';renderExam()}
});
