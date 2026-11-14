/* 整卷报告：复用本次批改；仅有大题满分时，本地分配小问参考分。 */
(function(root){
"use strict";
const text=v=>typeof v==="string"?v.trim().slice(0,16000):"";
const esc=v=>String(v??"").replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const noKey=v=>String(v||'').normalize('NFKC').replace(/[第题\s]/g,'');
const points=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=10000?v:null;
const close=(a,b)=>Math.abs(a-b)<.001;
const round=n=>Math.round((n+Number.EPSILON)*1000)/1000;
const questionPath=no=>{
 const m=noKey(no).match(/^(\d+)((?:\((?:\d+|[ivx]+)\)|\.\d+)*)$/i);
 return m?[m[1],...[...m[2].matchAll(/\((\d+|[ivx]+)\)|\.(\d+)/gi)].map(x=>(x[1]||x[2]).toLowerCase())]:[];
};
const parentNo=no=>{const path=questionPath(no);return path.length>1?path[0]:''};
// 整卷分值保存明确题号、满分与出处，不用整卷总分倒推。
function scoreRules(raw,{source='paper',page=null}={}){
 const out=[],seen=new Set();
 for(const x of (Array.isArray(raw)?raw:[]).slice(0,1000)){
  if(!x||typeof x!=='object')continue;
  const target_no=noKey(x.target_no??x.n),max=points(x.max??x.m),basis=text(x.basis??x.b),section=text(x.section??x.s);
  const origin=['paper','teacher'].includes(x.source)?x.source:source;
  if(!/^\d+$/.test(target_no)||max===null||max<=0||!basis||!['paper','teacher'].includes(origin))continue;
  const p=x.page??page,rule={target_no,max,basis,section,source:origin,page:Number.isInteger(p)&&p>0?p:null};
  const key=JSON.stringify(rule);if(!seen.has(key)){seen.add(key);out.push(rule)}
 }
 return out;
}
function textScoreRules(value,source='teacher',page=null){
 const input=text(value).normalize('NFKC').replace(/\s+/g,''),rules=[];
 const list='\\d+(?:题)?(?:[、,，和及至到~～—–-](?:第)?\\d+(?:题)?)*';
 const each=new RegExp('(?:^|[^\\d])(?:第)?('+list+')(?:小?题)?(?:每(?:小)?题|各(?:小)?题)(\\d+(?:\\.\\d+)?)分','g');
 const add=(n,max,basis)=>rules.push({target_no:String(n),max:Number(max),basis,source,page});
 for(const m of input.matchAll(each)){
  const groups=m[1].replace(/第|题/g,'').split(/[、,，和及]/);let numbers=[];
  for(const g of groups){const range=g.split(/[至到~～—–-]/).map(Number);if(range.length===1)numbers.push(range[0]);else if(range.length===2&&range[1]>=range[0]&&range[1]-range[0]<500)numbers.push(...Array.from({length:range[1]-range[0]+1},(_,i)=>range[0]+i));}
  for(const n of new Set(numbers))if(n>0&&n<=1000)add(n,m[2],m[0].replace(/^[，,。;；(]/,''));
 }
 for(const m of input.matchAll(/第(\d+)题[,，:：]?\(?(?:本题)?(?:满分|总分|共)?(?:为|[:：])?(\d+(?:\.\d+)?)分\)?/g))add(m[1],m[2],m[0]);
 return scoreRules(rules);
}
function sharedScoreRules(questions,context={}){
 const rules=[...scoreRules(context.scoreRules),...textScoreRules(context.key,'teacher')];
 for(const p of context.pages||[])rules.push(...textScoreRules(p.scoreText,'paper',p.n));
 for(const q of questions){
  rules.push(...textScoreRules(q.stem,'paper'),...textScoreRules(q.result&&q.result.stem,'paper'));
 }
 return scoreRules(rules);
}
function groupScore(raw,q){
 const s=raw&&typeof raw==='object'?raw:{},parent=parentNo(q.no),max=points(s.max);
 if(!parent||noKey(s.target_no)!==parent||max===null||max<=0||!['paper','teacher'].includes(s.source)||!text(s.basis))return null;
 return {max,source:s.source,target_no:parent,basis:text(s.basis),parts:Number.isInteger(s.parts)&&s.parts>0&&s.parts<=100?s.parts:null};
}
// 兼容旧报告中仍保留的分值原文；只接受明确的大题标题或总分表述。
function recoverGroup(s,q){
 const parent=parentNo(q.no);if(!parent)return null;
 for(const [raw,source] of [[s.basis,['paper','teacher'].includes(s.source)?s.source:'paper'],[q.stem,'paper']]){
  const basis=text(raw).normalize('NFKC');if(!basis)continue;
  const patterns=[new RegExp('(?:^|[^\\d])(?:第\\s*)?'+parent+'\\s*(?:题|[.、])\\s*\\(\\s*(?:本题\\s*)?(?:满分|共|总分\\s*(?:为)?)?\\s*(\\d+(?:\\.\\d+)?)\\s*分\\s*\\)'),new RegExp('第\\s*'+parent+'\\s*题\\s*[,，:：]?\\s*(?:本题\\s*)?(?:总分|满分|共)\\s*(?:为|[:：])?\\s*(\\d+(?:\\.\\d+)?)\\s*分')];
  if((s.scope==='group'&&noKey(s.target_no)===parent)||(raw===q.stem&&noKey(q.group)===parent))patterns.push(/^\s*\(?\s*(?:本题|本大题|该大题)\s*(?:满分|总分|共)?\s*(\d+(?:\.\d+)?)\s*分/);
  const values=patterns.flatMap(re=>[...basis.matchAll(new RegExp(re.source,'g'))].map(m=>Number(m[1])));
  if(values.length&&values.every(n=>close(n,values[0])))return groupScore({max:values[0],source,target_no:parent,basis},q);
 }
 return null;
}
const labels={correct:'正确',wrong:'错误',partial:'部分正确',blank:'未作答',review:'待核对',unfinished:'未完成'};
function instructions(){return `为每题补充 report 对象，直接随本次批改返回，不另写整卷报告。结构：
"report":{"summary":"一句话批改结论","approach":"学生实际采用的思路，没写则留空","first_error":"第一处实质性错误及原因，正确题留空","error_evidence":"原样摘录出错的作答片段，不能编造","correction":"尽量保留原思路的修正解法；错题/证明题给出必要公式和连贯步骤，正确题只给简短验证","advice":"针对本题的一个改进建议","score":{"max":null,"earned":null,"source":"unknown","scope":"unknown","target_no":"完整题号","basis":"本小问分值原文与归属","group":null,"earned_ratio":null,"steps":[]}}
评分规则：source 只可为 paper（卷面）、teacher（教师提供）、unknown；scope 只可为 question（本小问）、group（整道大题）、unknown。明确属于当前小问的满分填 max，并原样给出 basis、target_no。只看到大题总分时，本小问 max/earned 留 null，但务必在 group 返回 {"max":12,"source":"paper","target_no":"19","basis":"第19题（本题12分）","parts":3}，parts 为明确看到的整道大题小问总数，看不全填 null；同时有小问分与大题总分时两者都保留。不要把大题总分复制给每个小问，程序会保留明确小问分，再将剩余分值自动分配，不根据整卷满分倒推。无论是否有小问满分，部分正确或错误题按实际有效步骤给 earned_ratio（0至1的本小问参考得分比例，部分正确应大于0且小于1），不能把它当作整道大题的比例；无法判断留 null。分值明确时 earned 为参考估分：正确满分、空白零分、部分正确按实际有效步骤估分。证明或解答题可返回 steps:[{"label":"评分环节","max":2,"earned":1,"reason":"给分或扣分理由"}]，各环节满分与得分必须分别等于本小问总分与估分；非官方评分细则须在 basis 注明步骤分为参考。没有可靠步骤分依据时 steps 留空，不要编出评分细则。待核对题不估得分、不下确定性错因结论。普通题分析保持精炼，复杂证明题给全必要步骤；不要重复抄写答案。公式使用 LaTeX 定界符；不确定的内容留空，避免重复 question/student_answer/explanation 的长文。`;}
function score(raw,q){
 const s=raw&&typeof raw==='object'?raw:{},max=points(s.max),earned=points(s.earned);
 const out={max,earned,source:['paper','teacher'].includes(s.source)?s.source:'unknown',scope:s.scope==='question'?'question':s.scope==='group'?'group':'unknown',target_no:text(s.target_no),basis:text(s.basis),group:groupScore(s.group,q)||groupScore(s.scope==='group'?s:null,q)||recoverGroup(s,q),earned_ratio:points(s.earned_ratio)!==null&&s.earned_ratio<=1?s.earned_ratio:null,steps:[],valid:false,reason:''};
 if(max===null||max<=0){out.max=null;out.earned=null;out.reason=s.valid===false&&text(s.reason)||'未提供可确认的本小问分值';return out}
 if(out.source==='unknown'||out.scope!=='question'||!out.basis||noKey(out.target_no)!==noKey(q.no)){
  out.max=null;out.earned=null;out.reason=out.scope==='group'?'仅识别到大题总分，不能重复计入小问':'本小问分值归属或依据待确认';return out;
 }
 if(q.verdict==='review'||q.verdict==='unfinished'){out.earned=null;out.reason=q.verdict==='review'?'判定待核对，暂不计分':'尚未完成批改，暂不计分';return out}
 if(earned===null){out.reason=s.valid===false&&text(s.reason)||'未提供参考得分';return out}
 if(earned>max||(q.verdict==='correct'&&!close(earned,max))||(q.verdict==='blank'&&earned!==0)||(['wrong','partial'].includes(q.verdict)&&earned>=max)||(q.verdict==='partial'&&earned===0)){
  out.earned=null;out.reason='得分与满分或批改结论不一致，请核对';return out;
 }
 if(s.steps!=null&&(!Array.isArray(s.steps)||s.steps.length>30)){out.earned=null;out.reason='步骤分格式或数量异常，请核对';return out}
 if(Array.isArray(s.steps)&&s.steps.length){
  const steps=s.steps.map(x=>({label:text(x&&x.label),max:points(x&&x.max),earned:points(x&&x.earned),reason:text(x&&x.reason)}));
  if(steps.some(x=>!x.label||x.max===null||x.max<=0||x.earned===null||x.earned>x.max)||!close(steps.reduce((a,x)=>a+x.max,0),max)||!close(steps.reduce((a,x)=>a+x.earned,0),earned)){
   out.earned=null;out.reason='步骤分与本题总分不一致，请核对';return out;
  }
  out.steps=steps;
 }
 out.valid=true;return out;
}
function normalize(raw,q){
 const r=raw&&typeof raw==='object'?raw:{},out={};
 for(const k of ['summary','approach','first_error','error_evidence','correction','advice'])out[k]=text(r[k]);
 out.score=score(r.score,q);return out;
}
function estimatedScore(row,max,group,basis,allocated=true){
 const old=row.report.score,v=row.verdict;
 const validRatio=old.earned_ratio!==null&&old.earned_ratio<1&&(v==='partial'?old.earned_ratio>0:old.earned_ratio>=0);
 const ratio=v==='correct'?1:v==='blank'?0:validRatio?old.earned_ratio:v==='partial'?.5:0;
 const pending=v==='review'||v==='unfinished',earned=pending?null:round(max*ratio);
 const estimate=pending?'待完成或核对后估分':v==='correct'?'正确按满分':v==='blank'?'空白按零分':validRatio?'按批改有效步骤估得 '+round(ratio*100)+'%':v==='partial'?'未记录得分比例，暂按50%粗估':'未记录有效步骤得分比例，暂按0分粗估';
 return {...score({max,earned,source:group.source,scope:'question',target_no:row.q.no,basis:basis+'；'+estimate+'，非官方评分。',group:allocated?group:null,earned_ratio:old.earned_ratio},{...row.result,no:row.q.no,verdict:v}),...(allocated?{allocated:true}:{})};
}
function applySharedScores(rows,rules){
 const sections=new Map();
 for(const row of rows){const n=questionPath(row.q.no)[0];if(!n)continue;const seen=sections.get(n)||new Set();seen.add(row.q.section||'');sections.set(n,seen)}
 for(const row of rows){
  const path=questionPath(row.q.no);if(!path.length||row.blocked)continue;
  const matches=rules.filter(r=>r.target_no===path[0]&&(r.section?r.section===(row.q.section||''):sections.get(path[0]).size===1));
  if(path.length>1){row.sharedScores=matches.map(r=>({...r,parts:null}));continue}
  if(!matches.length)continue;
  const max=matches[0].max,old=row.report.score;
  if(matches.some(r=>!close(r.max,max))||(old.max!==null&&!close(old.max,max))){row.blocked=true;row.report.score={...old,earned:null,valid:false,reason:'卷面或教师分值记录不一致，请核对'};continue}
  if(old.max===null)row.report.score=estimatedScore(row,max,matches[0],matches[0].basis,false);
 }
}
// 先分顶层小问，再分(i)/(ii)等末级小问；保留已明确的小问分。
function distributeScores(members,total){
 const root={children:new Map()};
 for(const row of members){let node=root;for(const part of questionPath(row.q.no).slice(1)){if(!node.children.has(part))node.children.set(part,{children:new Map()});node=node.children.get(part)}node.row=row}
 const leaves=node=>node.row?[node.row]:[...node.children.values()].flatMap(leaves),assigned=new Map();
 const visit=(node,max)=>{
  if(node.row){if(node.row.report.score.max!==null&&!close(node.row.report.score.max,max))throw Error('已明确小问分值与分配结果不一致');assigned.set(node.row,max);return}
  // 中间缺号说明识别可能漏问，不能把遗漏部分的分数摊给其他小问。
  const keys=[...node.children.keys()],roman=['i','ii','iii','iv','v','vi','vii','viii','ix','x'];
  const index=k=>/^\d+$/.test(k)?Number(k):roman.indexOf(k)+1;
  const indexes=keys.map(index).sort((a,b)=>a-b);
  if(indexes.some((n,i)=>n!==i+1))throw Error('小问题号不连续，请先补全小问');
  const children=[...node.children.entries()].sort(([a],[b])=>index(a)-index(b)).map(([,n])=>n);
  const sum=n=>round(leaves(n).reduce((s,r)=>s+(r.report.score.max||0),0));
  const known=children.filter(n=>leaves(n).every(r=>r.report.score.max!==null)),missing=children.filter(n=>!known.includes(n));
  const remaining=round(max-known.reduce((s,n)=>s+sum(n),0));
  if(remaining<0||missing.length&&remaining<=0||!missing.length&&!close(remaining,0))throw Error('小问分值之和与大题总分不一致');
  known.forEach(n=>visit(n,sum(n)));
  const unit=Number.isInteger(remaining)&&remaining>=missing.length?1:Number.isInteger(remaining*2)&&remaining*2>=missing.length?.5:.001;
  const units=Math.round(remaining/unit),base=Math.floor(units/missing.length),extra=units%missing.length;
  if(missing.length&&base<1)throw Error('大题剩余分值不足');
  missing.forEach((n,i)=>visit(n,round((base+(i>=missing.length-extra?1:0))*unit)));
 };
 visit(root,total);return assigned;
}
function allocateGroups(rows){
 const groups=new Map();
 for(const row of rows){const parent=parentNo(row.q.no);if(!parent)continue;const key=JSON.stringify([row.q.section||'',parent]);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(row)}
 for(const members of groups.values()){
  const evidence=members.flatMap(row=>[row.report.score.group,groupScore(row.q.group_score,row.q),...(row.sharedScores||[])].filter(Boolean));
  if(!evidence.length||members.some(row=>row.blocked))continue;
  const group=evidence[0],sizes=new Set(evidence.map(x=>x.parts).filter(x=>x!==null));
  const stop=reason=>{for(const row of members){row.report.score={...row.report.score,earned:null,valid:false,reason};row.blocked=true}};
  if(members.some(row=>row.q.group_score_conflict)||evidence.some(x=>!close(x.max,group.max))||sizes.size>1){stop('大题总分或小问数量不一致，请核对');continue}
  const topParts=new Set(members.map(row=>questionPath(row.q.no)[1])).size;
  if(members.length<2||sizes.size&&![members.length,topParts].includes([...sizes][0])){stop('请先补全并核对本大题全部小问，再自动分配');continue}
  try{
   const assigned=distributeScores(members,group.max);
   for(const [row,max] of assigned)if(row.report.score.max===null)row.report.score=estimatedScore(row,max,group,group.basis+'；自动分配（参考）：大题满分 '+group.max+' 分，保留明确小问分值，其余按小问层级均分，余数补到后面的小问。本小问 '+max+' 分');
  }catch(e){stop(e.message+'，请核对')}
 }
}
function summarize(questions,context={}){
 const rows=questions.map(q=>{const r=q.result||{},done=q.status==='done'&&!!q.result,v=done?(['correct','wrong','partial','blank','review'].includes(r.verdict)?r.verdict:'review'):'unfinished';
  return {q,result:r,verdict:v,report:normalize(r.report,{...r,no:q.no,group:q.group,stem:r.stem||q.stem,verdict:v})};});
 // 同题号重复识别尚未处理时，两个结果都不能进入成绩。
 const counts=new Map();for(const row of rows){const k=JSON.stringify([row.q.section||'',noKey(row.q.no)]);counts.set(k,(counts.get(k)||0)+1)}
 for(const row of rows){const k=JSON.stringify([row.q.section||'',noKey(row.q.no)]);if(counts.get(k)>1){row.blocked=true;row.report.score={...row.report.score,max:null,earned:null,valid:false,reason:'题号重复，确认归属后再计分'};}}
 // 同时存在大题与它的小问时，先确认是否重复识别，不把父题分与小问分相加。
 for(const parent of rows){const key=noKey(parent.q.no);if(!key||key==='?')continue;
  const children=rows.filter(x=>x!==parent&&x.q.section===parent.q.section&&(parentNo(x.q.no)===key||noKey(x.q.no).startsWith(key+'(')));
  if(children.length)for(const row of [parent,...children]){row.blocked=true;row.report.score={...row.report.score,max:null,earned:null,valid:false,reason:'大题与小问记录重叠，请先确认题目归属'};}
 }
 applySharedScores(rows,sharedScoreRules(questions,context));
 allocateGroups(rows);
 const totals=list=>{
  const scored=list.filter(x=>x.verdict!=='unfinished'&&x.verdict!=='review'&&x.report.score.valid);
  return {count:list.length,scored:scored.length,earned:round(scored.reduce((a,x)=>a+x.report.score.earned,0)),max:round(scored.reduce((a,x)=>a+x.report.score.max,0)),complete:list.length>0&&scored.length===list.length};
 };
 const groups=[];
 for(const row of rows){const name=row.q.section||'未分题型';let g=groups.find(x=>x.name===name);if(!g){g={name,rows:[]};groups.push(g)}g.rows.push(row)}
 groups.forEach(g=>Object.assign(g,totals(g.rows)));
 const stats={correct:0,wrong:0,partial:0,blank:0,review:0,unfinished:0};for(const r of rows)stats[r.verdict]++;
 const errors=new Map(),knowledge=new Map();
 for(const row of rows.filter(x=>['wrong','partial','blank'].includes(x.verdict))){
  const add=(map,key)=>{key=text(key);if(!key)return;const a=map.get(key)||[];a.push(row);map.set(key,a)};
  add(errors,row.result.error_type);for(const k of new Set(row.result.knowledge_points||[]))add(knowledge,k);
 }
 return {rows,groups,stats,...totals(rows),errors:[...errors],knowledge:[...knowledge]};
}
function html(exam,{math=esc}={}){
 const s=summarize(exam.questions,exam),{stats}=s;
 const allocated=s.rows.filter(row=>row.report.score.allocated).length;
 const coverage=exam.pages.length>0&&exam.scanned&&exam.pages.every(p=>exam.scanned.has(p.n))&&!Object.keys(exam.scanErrors||{}).length;
 s.complete=s.complete&&coverage;
 const fmt=n=>String(round(n));
 const tag=v=>`<span class="er-verdict er-${v}">${esc(labels[v])}</span>`;
 const field=(title,value,cls='')=>value?`<section class="er-field ${cls}"><h5>${esc(title)}</h5><div class="er-text">${math(value)}</div></section>`:'';
 const scoreText=row=>row.verdict==='unfinished'?'未完成':row.report.score.valid?fmt(row.report.score.earned):row.verdict==='review'||row.blocked?'待核对':'未提供';
 const fullScore=s.complete?`${fmt(s.earned)} <small>/ ${fmt(s.max)}</small>`:'<span class="er-score-unknown">暂不汇总全卷分</span>';
 const reason=s.complete?'基于本卷已识别题目的参考估分，不作为官方评分。':`已确认分值 ${s.scored}/${s.count} 题${s.scored?`：${fmt(s.earned)} / ${fmt(s.max)} 分`:"，暂无可汇总分数"}。${!coverage?"请先完成各页题号核对。":"其余题目未完成、待核对或缺少分值依据。"}`;
 const detail=row=>{
  const {q,result:r,report:p,verdict:v}=row,sc=p.score,done=v!=='unfinished',certain=done&&v!=='review';
  const steps=sc.valid&&sc.steps.length?`<h5>步骤分（参考）</h5><div class="er-table-scroll" role="region" aria-label="第 ${esc(q.no)} 题步骤分" tabindex="0"><table><thead><tr><th>评分环节</th><th>满分</th><th>估得</th><th>给分依据</th></tr></thead><tbody>${sc.steps.map(x=>`<tr><th scope="row">${math(x.label)}</th><td>${fmt(x.max)}</td><td>${fmt(x.earned)}</td><td>${math(x.reason)}</td></tr>`).join('')}</tbody><tfoot><tr><th scope="row">合计</th><td>${fmt(sc.max)}</td><td>${fmt(sc.earned)}</td><td>参考步骤分</td></tr></tfoot></table></div>`:'';
  return `<article class="er-question" id="er-q-${esc(q.id)}"><div class="er-question-head"><h4>第 ${esc(q.no)} 题</h4>${tag(v)}<span class="er-question-score">${sc.valid?`${fmt(sc.earned)} / ${fmt(sc.max)} 分`:'分数待确认'}</span></div>
   ${field('共用条件',r.stem||q.stem)}${field('题目',r.question||q.question)}
   ${done?field('你的作答',r.student_answer||(v==='blank'?'（未作答）':'（未记录作答）')):''}
   ${certain?field('批改结论',p.summary||({correct:'本题作答正确。',wrong:'本题存在错误。',partial:'本题有部分有效步骤，结论或过程仍有缺失。',blank:'本题未作答。'}[v])):field(v==='review'?'需要核对':'尚未批改',r.review_reason||'完成本题批改后显示详细分析。','er-pending')}
   ${certain?field('作答思路',p.approach):''}
   ${certain&&v!=='correct'?(field('第一处实质性错误',p.first_error,'er-error')+field('对应作答片段',p.error_evidence,'er-evidence')):''}
   ${certain?field('参考答案',r.correct_answer):''}
   ${certain?field(v==='correct'?'验证与说明':'如何修正 / 正确解法',p.correction||r.explanation):''}
   ${certain?steps+field('分值依据',sc.basis,'er-score-basis')+(!sc.valid?`<p class="hint">${esc(sc.reason)}</p>`:'')+field('本题建议',p.advice||r.hint):''}
   ${q.error?`<p class="grading-review-note">最近一次批改未成功：${esc(q.error)}${q.result?'；当前展示保留的上次结果。':''}</p>`:''}
   ${q.bookError?`<p class="grading-review-note">错题本同步失败：${esc(q.bookError)}，请在核对题目中重试收录。</p>`:''}
   <button class="linkbtn" data-exam-action="report-edit" data-report-qid="${esc(q.id)}">核对本题与原卷</button></article>`;
 };
 const issues=s.errors.length?s.errors.sort((a,b)=>b[1].length-a[1].length).slice(0,5):s.knowledge.sort((a,b)=>b[1].length-a[1].length).slice(0,5);
 const reviewList=s.rows.filter(x=>x.verdict==='review'||x.verdict==='unfinished');
 const priorities=s.rows.filter(x=>['wrong','partial','blank'].includes(x.verdict)).slice(0,5);
 return `<section class="exam-report" aria-label="整卷批改报告"><header class="er-header"><span class="eyebrow">整卷批改报告</span><h2>${esc(exam.title||'试卷')} · 批改报告</h2><p>${esc([exam.grade,exam.subject,`${exam.pages.length} 页`,`${s.count} 个小问`].filter(Boolean).join(' · '))}</p><p class="hint">根据本次识别的题目和实际作答整理。请先核对是否漏题、漏页及题号归属；分数为 AI 参考估分。</p>${allocated?`<p class="hint">${allocated} 个小问按大题总分自动分配：保留明确的小问分值，剩余分值按小问层级均分，余数补到后面的小问。部分正确按有效步骤比例估分；未记录比例时暂按50%粗估。自动分配与估分均为参考。</p>`:''}</header>
  <section class="er-overview"><div class="er-score-card"><span>${s.complete?'全卷参考得分':'成绩汇总'}</span><strong>${fullScore}</strong><p class="hint">${esc(reason)}</p></div><div class="er-stats">${[['正确',stats.correct],['错误 / 部分正确',stats.wrong+stats.partial],['未作答',stats.blank],['待核对 / 未完成',stats.review+stats.unfinished]].map(([k,n])=>`<div><strong>${n}</strong><span>${k}</span></div>`).join('')}</div></section>
  <section class="er-section"><h3>一、逐题评分总览</h3><p>本卷已判 ${s.count-stats.review-stats.unfinished} 题${stats.review?`，其中另有 ${stats.review} 题需对照原图核对`:''}。${stats.unfinished?`还有 ${stats.unfinished} 题未完成批改。`:''}${!s.complete?'缺少可靠分值的题不按零分计算。':''}</p><div class="er-table-scroll" role="region" aria-label="逐题评分总览" tabindex="0"><table><thead><tr><th>题号</th><th>满分</th><th>估分</th><th>批改结论</th></tr></thead><tbody>${s.rows.map(row=>`<tr><th scope="row"><a href="#er-q-${esc(row.q.id)}">${esc(row.q.section?row.q.section+' · ':'')}第 ${esc(row.q.no)} 题</a></th><td>${row.report.score.max===null?(row.blocked?'待核对':'未提供'):fmt(row.report.score.max)}${row.report.score.allocated?'<div class="er-table-note">自动分配</div>':''}</td><td>${esc(scoreText(row))}</td><td>${tag(row.verdict)}${row.verdict!=='review'&&row.verdict!=='unfinished'&&row.report.summary?`<div class="er-table-note">${math(row.report.summary)}</div>`:''}</td></tr>`).join('')}</tbody><tfoot><tr><th scope="row">${s.complete?'全卷合计':'已确认分值小计'}</th><td>${s.scored?fmt(s.max):"—"}</td><td>${s.scored?fmt(s.earned):"—"}</td><td>${s.complete?'参考估分':`${s.scored}/${s.count} 题，不代表全卷成绩`}</td></tr></tfoot></table></div></section>
  <section class="er-section"><h3>二、逐题批改与修正</h3>${s.groups.map(g=>`<section class="er-group"><div class="er-group-head"><h3>${esc(g.name)}</h3><span class="hint">${g.complete?`${fmt(g.earned)} / ${fmt(g.max)} 分`:`${g.count} 题 · 已确认分值 ${g.scored} 题`}</span></div>${g.rows.map(detail).join('')}</section>`).join('')}</section>
  <section class="er-section er-diagnosis"><h3>三、本卷问题与复习建议</h3>${issues.length?`<p>以下为本卷已确认错题中记录的问题，按出现次数排列。</p><ul>${issues.sort((a,b)=>b[1].length-a[1].length).map(([k,rows])=>`<li><strong>${esc(k)}</strong> · ${rows.length} 题（${rows.map(x=>`<a href="#er-q-${esc(x.q.id)}">${esc(x.q.no)}</a>`).join('、')}）</li>`).join('')}</ul>`:s.stats.wrong+s.stats.partial+s.stats.blank?'<p>已确认错题的知识点或错因记录不足，可先查看上方逐题修正解法。</p>':'<p>当前没有可归纳的已确认错题。</p>'}
   ${priorities.length?`<h4>建议先复盘</h4><ol>${priorities.map(x=>`<li><a href="#er-q-${esc(x.q.id)}">第 ${esc(x.q.no)} 题</a>：${math(x.report.advice||x.result.hint||'对照正确解法补全步骤，再独立重做。')}</li>`).join('')}</ol>`:''}
   ${reviewList.length?`<p class="grading-review-note">先核对 / 完成：${reviewList.map(x=>`<a href="#er-q-${esc(x.q.id)}">${esc(x.q.no)}</a>`).join('、')}。这些题暂不纳入确定成绩。</p>`:''}</section>
  <footer class="er-footer"><h3>各题型成绩</h3><div class="er-section-scores">${s.groups.map(g=>`<div><span>${esc(g.name)}</span><strong>${g.complete?`${fmt(g.earned)} / ${fmt(g.max)}`:'分数待确认'}</strong></div>`).join('')}</div><p class="hint">${s.complete?`全卷参考得分：${fmt(s.earned)} / ${fmt(s.max)}。`:'完成未批题、核对疑点并确认分值后再汇总全卷成绩。'}已判错题自动收入错题本；同步失败的题需手动重试收录。</p></footer></section>`;
}
const api={instructions,score,normalize,groupScore,scoreRules,textScoreRules,sharedScoreRules,summarize,html};if(typeof module!=='undefined'&&module.exports)module.exports=api;else root.ExamReport=api;
})(typeof globalThis!=='undefined'?globalThis:this);
