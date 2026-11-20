/* 同卷公共标准：纯数据白名单、版本快照与本地核对，不发起 AI 请求。 */
(function(root){
"use strict";
const node=typeof module!=="undefined"&&module.exports;
const report=node?require('./exam-report.js'):root.ExamReport;
const text=(v,n=12000)=>typeof v==='string'?v.trim().slice(0,n):'';
const norm=v=>text(v,100).normalize('NFKC').replace(/\s+/g,'');
const no=v=>norm(v).replace(/[第题]/g,'');
const key=q=>JSON.stringify([no(q.no),norm(q.section),norm(q.group)]);
const close=(a,b)=>Math.abs(a-b)<.001;
const round=n=>Math.round(n*1000)/1000;
const family=e=>JSON.stringify([report.questionPath(e.no)[0],norm(e.section),norm(e.group)]);
const scorePending=e=>e?.max===null&&(e.score_note||'').startsWith('分值待核对：');
const path=v=>report.questionPath(v);
const contains=(a,b)=>{const p=path(a),q=path(b);return p.length<=q.length&&p.every((x,i)=>x===q[i])};
const ordinal=v=>/^\d+$/.test(v)?Number(v):['i','ii','iii','iv','v','vi','vii','viii','ix','x'].indexOf(v)+1;
function scoreGroups(raw=[]){
 if(!Array.isArray(raw)||raw.length>100)throw Error('大题评分节点格式不正确。');
 return raw.map(g=>{
  const out={no:no(g?.no),section:text(g?.section,100),group:text(g?.group,60),max:g?.max,basis:text(g?.basis,1500),mode:g?.mode,parts:[]};
  if(!/^\d+$/.test(out.no)||!Number.isFinite(out.max)||out.max<=0||out.max>10000||!out.basis||!['cumulative','independent'].includes(out.mode)||!Array.isArray(g.parts)||g.parts.length<2||g.parts.length>100)throw Error('大题评分节点缺少总分、依据或完整小问。');
  out.parts=g.parts.map(p=>({no:no(p.no),max:p.max,basis:text(p.basis,1500)}));
  if(out.parts.some(p=>path(p.no).length<2||path(p.no).length>6||report.questionPath(p.no)[0]!==out.no||!Number.isFinite(p.max)||p.max<=0||p.max>10000||!p.basis)||new Set(out.parts.map(p=>p.no)).size!==out.parts.length)throw Error('评分节点的题号、分值或依据不完整。');
  out.parts.sort((a,b)=>{const p=path(a.no),q=path(b.no);for(let i=1;i<Math.min(p.length,q.length);i++){const d=ordinal(p[i])-ordinal(q[i]);if(d)return d}return p.length-q.length});
  if(out.parts.some((p,i)=>out.parts.some((q,j)=>i!==j&&contains(p.no,q.no))))throw Error('评分节点的父级与子问重叠，不能重复计分。');
  try{report.distributeScores(out.parts.map(p=>({q:p,report:{score:{max:null}}})),out.max)}catch{throw Error('评分节点小问不连续，不能自动换算。')}
  if(out.mode==='cumulative'?(out.parts.some((p,i)=>i&&p.max<=out.parts[i-1].max)||!close(out.parts.at(-1).max,out.max)):!close(out.parts.reduce((n,p)=>n+p.max,0),out.max))throw Error('评分节点与大题总分不一致，不能自动换算。');
  return out;
 });
}
// 只有完整节点与明确整题总分相符时才换算；仅递增不足以判定为累计分。
function scores(raw,questions=raw.entries,context={}, {resolve=false,fillMissing=resolve}={}){
 const draft=JSON.parse(JSON.stringify(raw)),issues=[],pending=[],candidates=[],families=new Map();
 for(const e of draft.entries){if(report.questionPath(e.no).length<2)continue;const k=family(e);if(!families.has(k))families.set(k,[]);families.get(k).push(e)}
 const rules=report.sharedScoreRules(questions.map(q=>({no:q.no,section:q.section,group:q.group,stem:q.stem})),context);
 // 解析未标单题满分时，复用卷面明确分值；仅补空值，冲突留给老师核对。
 for(const e of draft.entries.filter(e=>path(e.no).length===1)){
  if(scorePending(e)){pending.push({no:e.no,message:'第 '+e.no+' 题分值待核对，答案解析可使用，暂不计分。'});continue}
  const scopes=questions.filter(x=>path(x.no)[0]===path(e.no)[0]);
  const matches=rules.filter(r=>r.target_no===no(e.no)&&(r.section?norm(r.section)===norm(e.section)&&scopes.filter(x=>norm(x.section)===norm(e.section)).length===1:scopes.length===1));
  if(!matches.length)continue;
  const max=matches[0].max;
  if(matches.some(r=>!close(r.max,max))||(e.max!==null&&e.max!==undefined&&!close(e.max,max))){issues.push({no:path(e.no)[0],section:e.section,group:e.group,message:'第 '+e.no+' 题：卷面与解析满分不一致，请核对。'});continue}
  if(fillMissing&&e.max==null){e.max=max;e.score_note=(matches[0].source==='paper'?'卷面明确分值':'教师明确分值')+'：'+matches[0].basis;}
 }
 const groups=scoreGroups(draft.score_groups||[]);draft.score_groups=groups;
 for(const [k,entries] of families){
  const first=entries[0],rootNo=report.questionPath(first.no)[0],meta=groups.filter(g=>family(g)===k),qs=questions.filter(q=>family(q)===k);
  const fail=message=>issues.push({no:rootNo,section:first.section,group:first.group,message:'第 '+rootNo+' 题：'+message});
  pending.push(...entries.filter(scorePending).map(e=>({no:e.no,message:'第 '+e.no+' 题分值待核对，答案解析可使用，暂不计分。'})));
  if(entries.every(scorePending))continue;
  const scopes=[...families.values()].filter(es=>report.questionPath(es[0].no)[0]===rootNo),sameSection=scopes.filter(es=>norm(es[0].section)===norm(first.section));
  const scoped=rules.filter(r=>path(r.target_no)[0]===rootNo&&(r.section?norm(r.section)===norm(first.section)&&sameSection.length===1:scopes.length===1));
  const evidence=[...meta,...scoped.filter(r=>path(r.target_no).length===1),...qs.map(q=>report.groupScore(q.group_score,q)).filter(Boolean)];
  if(!evidence.length)continue;
  const total=evidence[0].max,top=new Map();
  for(const e of entries){const n=report.questionPath(e.no)[1];if(!top.has(n))top.set(n,[]);top.get(n).push(e)}
  if(qs.some(q=>q.group_score_conflict)||evidence.some(e=>!close(e.max,total))||meta.length>1){fail('整题满分或评分节点冲突，请核对。');continue}
  const g=meta[0];
  if(g&&(entries.some(e=>g.parts.filter(p=>contains(p.no,e.no)).length!==1)||g.parts.some(p=>!entries.some(e=>contains(p.no,e.no))))){fail('累计分或小问评分节点不完整，不能自动分配。');continue}
  const nodes=g?g.parts.map((p,i)=>({no:p.no,max:g.mode==='cumulative'?round(p.max-(i?g.parts[i-1].max:0)):p.max})):[];
  const printedNodes=scoped.filter(r=>path(r.target_no).length>1&&entries.some(e=>contains(r.target_no,e.no))).map(r=>({no:r.target_no,max:r.max}));
  const rows=entries.map(e=>({q:e,report:{score:{max:e.max??null}}}));
  // 新导入时兼容模型仍把累计节点复制到叶子的返回；保存后的标准严格校验。
  if(resolve&&g?.mode==='cumulative')for(const row of rows){const p=g.parts.find(p=>contains(p.no,row.q.no));if(row.report.score.max!==null&&close(row.report.score.max,p.max)){row.report.score.max=null;row.q.steps=[];delete row.q.stepsText}}
  try{
   const assigned=report.distributeScores(rows,total,[...nodes,...printedNodes]);
   if(resolve&&g)for(const [row,max] of assigned){const e=row.q;e.max=max;const p=nodes.find(p=>contains(p.no,e.no));e.score_note=(g.mode==='cumulative'?'累计分换算':'教师小问分值')+'：'+g.parts.map(p=>p.max).join('、')+' 分；第 '+p.no+' 题合计 '+p.max+' 分。'+(path(e.no).length>path(p.no).length&&row.report.score.max===null?'本小问 '+max+' 分为按层级自动分配（参考），原解析未单列此分值。':'本小问 '+max+' 分'+(path(e.no).length>path(p.no).length?'（保留明确分值）':'')+'。');}
  }catch(error){
   fail(error.message+'，请核对各小问分值。');
   // 旧标准只给出建议，必须由老师点击后再保存，绝不静默推断。
   const ordered=[...top].sort(([a],[b])=>Number(a)-Number(b)),marks=ordered.map(([,es])=>es[0].max);
   if(!g&&ordered.length>=2&&ordered.every(([n,es],i)=>n===String(i+1)&&es.every(e=>Number.isFinite(e.max)&&close(e.max,marks[i])))&&marks.every((m,i)=>m>0&&(!i||m>marks[i-1]))&&close(marks.at(-1),total)){
    const proposal={no:rootNo,section:first.section,group:first.group,max:total,basis:evidence[0].basis,mode:'cumulative',parts:ordered.map(([n],i)=>({no:rootNo+'('+n+')',max:marks[i],basis:'老师核对的旧标准评分节点：'+marks[i]+' 分'}))};
    const fixed=scores({...draft,score_groups:[...groups,proposal]},questions,context,{resolve:true});
    if(!fixed.issues.some(x=>family(x)===k))candidates.push({no:rootNo,section:first.section,group:first.group,total,marks,score_group:proposal,entries:fixed.draft.entries.filter(e=>family(e)===k)});
   }
  }
 }
 return {draft,issues,pending,candidates};
}
function clean(raw){
 if(!raw||typeof raw!=='object')throw Error('请填写同卷标准。');
 const out={name:text(raw.name,100),subject:text(raw.subject,40),grade:text(raw.grade,40),reference:text(raw.reference,500),instructions:text(raw.instructions,6000),entries:[]};
 if(!out.name)throw Error('请填写模板名称。');
 if(!out.reference)throw Error('请说明标准来源；没有官方细则时请写教师确认的建议标准。');
 if(!Array.isArray(raw.entries)||!raw.entries.length||raw.entries.length>300)throw Error('模板需包含 1～300 个小问。');
 const seen=new Set();
 for(const r of raw.entries){
  if(!r||typeof r!=='object')throw Error('题目标准格式不正确。');
  const e={no:no(r.no),section:text(r.section,100),group:text(r.group,60),stem:text(r.stem),question:text(r.question),answer:text(r.answer),criteria:text(r.criteria),alternatives:text(r.alternatives),max:r.max===null||r.max===undefined||r.max===''?null:r.max,steps:[]};
  if(text(r.score_note,2000))e.score_note=text(r.score_note,2000);
  if(!e.no||e.no==='?'||seen.has(key(e)))throw Error('请补全完整题号、题组，并处理重复题目。');
  if(!e.answer&&!e.criteria)throw Error('第 '+e.no+' 题请至少填写参考答案或评分要求。');
  if(e.max!==null&&(!Number.isFinite(e.max)||e.max<=0||e.max>10000))throw Error('第 '+e.no+' 题满分应大于 0，且不超过 10000。');
  if(r.steps!=null&&(!Array.isArray(r.steps)||r.steps.length>30))throw Error('步骤分格式不正确。');
  for(const s of r.steps||[]){
   if(!s||!text(s.label,500)||!Number.isFinite(s.max)||s.max<=0)throw Error('第 '+e.no+' 题步骤分应写明环节和正分值。');
   e.steps.push({label:text(s.label,500),max:s.max});
  }
  if(e.steps.length&&(e.max===null||!close(e.steps.reduce((a,s)=>a+s.max,0),e.max)))throw Error('第 '+e.no+' 题步骤分之和必须等于满分。');
  seen.add(key(e));out.entries.push(e);
 }
 if(raw.score_groups?.length){out.score_groups=scoreGroups(raw.score_groups);const checked=scores(out);if(checked.issues.length)throw Error(checked.issues.map(x=>x.message).join('；'));}
 if(JSON.stringify(out).length>500000)throw Error('模板内容过长，请精简公共标准。');
 return out;
}
function draft(questions,context={}){
 // 不从批改结果复制答案、学生作答或错因；公共内容由老师单独填写。
 return {name:context.title||'新试卷标准',subject:context.subject||'',grade:context.grade||'',reference:'教师确认的建议标准（非官方细则）',instructions:'',entries:questions.map(q=>({no:q.no,section:q.section||'',group:q.group||'',stem:'',question:'',answer:'',criteria:'',alternatives:'',max:null,steps:[]}))};
}
function match(template,questions,context={}){
 const issues=[];
 if(template.subject!==context.subject||template.grade!==context.grade)issues.push('科目或年级与模板不同');
 const expected=template.entries.map(key),actual=questions.map(key);
 if(new Set(actual).size!==actual.length)issues.push('本卷存在重复题号或题组');
 if(expected.length!==actual.length||expected.some(k=>!actual.includes(k)))issues.push('完整题号、题组或小问数量与模板不同，请先核对题目清单');
 return issues;
}
const entry=(template,q)=>template?.entries.find(e=>key(e)===key(q));
function prompt(template,questions){
 if(!template)return '';
 return '\n教师已确认的同卷公共标准（版本 '+template.version+'；只用于对应完整题号及题组；每个学生作答仍须独立读图判断）：'+JSON.stringify({reference:template.reference,instructions:template.instructions,questions:questions.map(q=>({...entry(template,q),id:q.id}))})+'\n按此公共答案、认可解法和评分要求批改。选择题和填空题先忠实读取学生作答，再对照老师确认的答案；已有明确答案时不必重新解题。填空允许数学等价写法，无法确认等价或标准与卷面条件矛盾时标为待核对，不猜测。标准未列出的等价解法也应核实其正确性，不能仅按文字是否相同判错。与卷面条件或分值冲突时返回 review 并说明疑点；无官方细则的标准属于教师确认的建议。';
}
function prepare(raw){
 if(!raw||typeof raw!=='object')return raw;
 const s=raw.report?.score;if(!s)return raw;
 const invalid=['max','earned'].some(k=>s[k]!==null&&s[k]!==undefined&&(!Number.isFinite(s[k])||s[k]<0));
 if(!invalid)return raw;
 return {...raw,report:{...raw.report,score:{...s,max:Number.isFinite(s.max)&&s.max>0?s.max:null,earned:null,valid:false,reason:'返回分值为负数或格式异常，请核对'}}};
}
function validate(q,result,{template=null,questions=[q],context={}}={}){
 const r={...result,report:JSON.parse(JSON.stringify(result.report||{}))},issues=[];
 const standard=entry(template,q);
 if(template){
  issues.push(...scores(template,questions,context).issues.filter(x=>family(x)===family(q)).map(x=>x.message));
  if(!standard)issues.push('当前题号或题组与确认的模板不匹配');
  else{
   r.template_ref={id:template.id,version:template.version,name:template.name,no:standard.no,section:standard.section,group:standard.group};
   r.template_standard=JSON.parse(JSON.stringify({reference:template.reference,...standard}));
   const s=r.report.score||{};
   if(standard.max!==null){
    if(s.max!==null&&s.max!==undefined&&!close(s.max,standard.max))issues.push('返回满分与教师确认的模板不一致');
    else if(s.max===null||s.max===undefined){
     // 仅补确认的满分；不为错题和部分正确题猜步骤得分。
     if(!/不一致|异常|归属.*待确认/.test(s.reason||''))r.report.score=report.score({max:standard.max,earned:r.verdict==='correct'?standard.max:r.verdict==='blank'?0:null,source:'teacher',scope:'question',target_no:q.no,basis:'教师确认同卷标准 v'+template.version+'：'+template.reference,steps:[]},{...r,no:q.no});
    }
   }
   if(standard.steps.length&&(r.report.score?.steps||[]).length){
    const got=r.report.score.steps;
    if(got.length!==standard.steps.length||got.some((s,i)=>!close(s.max,standard.steps[i].max)))issues.push('返回步骤满分与模板评分环节不一致');
   }
   if(scorePending(standard))r.report.score=report.score({pending:true,reason:'本小问分值待核对，暂不计分。',basis:standard.score_note},{...r,no:q.no});
   if(standard.score_note&&r.report.score){r.report.score.basis=[r.report.score.basis,standard.score_note].filter(Boolean).join('；');if(standard.score_note.includes('自动分配（参考）'))r.report.score.allocated=true;}
  }
 }
 const candidate={...q,status:'done',result:r};
 // 重新批改一题时，旧版本其他题的错误满分不能反过来污染本题结论。
 // 仅在校验副本中用当前标准核对满分，实际旧成绩和人工分值始终保留。
 const peers=questions.map(x=>{
  if(x.id===q.id)return candidate;
  const e=entry(template,x),ref=x.result?.template_ref;
  if(!e||e.max===null||!x.result||x.result.manual_score||(ref?.id===template.id&&ref.version===template.version))return x;
  const score=report.score({max:e.max,earned:x.result.verdict==='correct'?e.max:x.result.verdict==='blank'?0:null,source:'teacher',scope:'question',target_no:x.no,basis:'仅用当前公共标准校验，未修改原有成绩。'},{...x.result,no:x.no});
  return {...x,result:{...x.result,report:{...x.result.report,score}}};
 });
 const row=report.summarize(peers,context).rows.find(x=>x.q===candidate);
 const reason=r.report.score?.reason||'';
 if(/不一致|异常|归属.*待确认/.test(reason))issues.push(reason);
 if(row?.blocked&&!row.report.score.pending)issues.push(row.report.score.reason);
 const unique=[...new Set(issues)];
 r.local_check={status:unique.length?'review':'passed',issues:unique,original_verdict:r.verdict};
 if(unique.length){r.verdict='review';r.review_needed=true;r.review_reason=[r.review_reason,...unique].filter(Boolean).join('；');r.report=report.normalize(r.report,{...r,no:q.no,group:q.group});}
 return r;
}
const api={clean,draft,key,match,entry,prompt,prepare,validate,scores,scoreGroups,scorePending};
if(node)module.exports=api;else root.ExamTemplate=api;
})(typeof globalThis!=='undefined'?globalThis:this);
