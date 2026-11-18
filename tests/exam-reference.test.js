"use strict";
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const R=require('../public/js/exam-reference.js'),T=require('../public/js/exam-template.js');
const question=no=>({id:'q'+no,no,section:'填空题',group:'',regions:[{page:1,box:[.1,.1,.9,.8]}],result:{student_answer:'PRIVATE_STUDENT',correct_answer:'PRIVATE_MODEL'},status:'done',effort:1});
const source=index=>({index,label:'教师解析第'+index+'页',blob:'teacher-page-'+index});
const row=(q,extra={})=>({id:q.id,no:q.no,answer:'1/2',criteria:'',alternatives:'',max:4,steps:[],confidence:'clear',source_pages:[1],...extra});
const context={subject:'数学',grade:'初二',title:'周练'};
const json=x=>JSON.parse(JSON.stringify(x));
const scorePaper={...context,scoreRules:[{target_no:'24',max:10,basis:'第24、25题每题10分',source:'paper'}]};
const scoreQuestions=()=>['24(1)(i)','24(1)(ii)','24(2)','24(3)'].map(no=>({...question(no),section:'解答题',group:'24'}));
const scoreGroup=(extra={})=>({no:'24',section:'解答题',group:'24',max:10,basis:'第24题满分10分',mode:'cumulative',parts:[3,6,10].map((max,i)=>({no:'24('+(i+1)+')',max,basis:'本小问段末 '+max+' 分'})),confidence:'clear',source_pages:[1],...extra});
test('累计3、6、10仅计一次，父级3分分给两个子问；来源随模板、报告与PDF保留',()=>{
 const qs=scoreQuestions(),job={sources:[source(1)]};
 const out=R.merge(qs,scorePaper,[{job,raw:{entries:qs.map((q,i)=>row(q,{max:[3,3,6,10][i],criteria:'公共评分依据'})),score_groups:[scoreGroup()]}}],['解析.pdf']);
 assert.deepEqual(out.issues,[]);assert.deepEqual(out.draft.entries.map(e=>e.max),[1.5,1.5,3,4]);assert.match(out.draft.entries[0].score_note,/自动分配/);assert.match(out.draft.entries[2].score_note,/累计分换算/);
 const t={...json(T.clean(out.draft)),id:'scores',version:2},E=require('../public/js/exam-core.js'),Report=require('../public/js/exam-report.js'),PDF=require('../public/js/exam-pdf.js');
 const done=qs.map(q=>({...q,status:'done',result:T.validate(q,E.applyResult(q,{no:q.no,verdict:'correct',report:{}}),{template:t,questions:qs,context:scorePaper})}));
 const summary=Report.summarize(done,scorePaper);assert.equal(summary.max,10);assert.equal(summary.earned,10);assert.equal(summary.complete,true);assert.deepEqual(summary.rows.map(r=>r.report.score.max),[1.5,1.5,3,4]);assert.ok(summary.rows.every(r=>/累计分换算/.test(r.report.score.basis)));
 const pdf=PDF.scoring({...scorePaper,questions:done,pages:[{n:1}],scanned:new Set([1]),scanErrors:{}});assert.equal(pdf.summary.max,10);assert.deepEqual([...pdf.rows.values()].map(PDF.scoreLabel),['1.5 / 1.5*','1.5 / 1.5*','3 / 3','4 / 4']);
 const old=qs.map((q,i)=>({...q,result:{verdict:'correct',report:{score:{max:[3,3,6,10][i],earned:[3,3,6,10][i],source:'teacher',scope:'question',target_no:q.no,basis:'旧标准'}}}})),before=json(old);
 const regraded=T.validate(old[0],E.applyResult(old[0],{no:old[0].no,verdict:'correct',report:{}}),{template:t,questions:old,context:scorePaper});assert.equal(regraded.verdict,'correct');assert.equal(regraded.report.score.max,1.5);assert.deepEqual(old,before);
 assert.match(R.prompt(job,qs,scorePaper),/累计评分节点/);assert.doesNotMatch(JSON.stringify(t),/PRIVATE_/);
});
test('独立分不误换算；缺节点、超总分、冲突和跨题组均不擅自分配',()=>{
 const qs=scoreQuestions(),job={sources:[source(1)]},merge=(group,values=[null,null,null,null],context=scorePaper)=>R.merge(qs,context,[{job,raw:{entries:qs.map((q,i)=>row(q,{max:values[i]})),...(group?{score_groups:[group]}:{})}}],['解析.pdf']);
 const independent=merge(scoreGroup({mode:'independent',parts:[3,3,4].map((max,i)=>({no:'24('+(i+1)+')',max,basis:'第'+(i+1)+'问各'+max+'分'}))}),[1,2,3,4]);assert.deepEqual(independent.draft.entries.map(e=>e.max),[1,2,3,4]);assert.deepEqual(independent.issues,[]);assert.doesNotMatch(independent.draft.entries[0].score_note,/自动分配/);
 for(const out of [merge(null,[3,3,6,10]),merge(scoreGroup({parts:scoreGroup().parts.slice(0,2)})),merge(scoreGroup({max:12})),merge(scoreGroup({source_pages:[2]}))]){assert.ok(out.issues.length);assert.ok(out.draft.entries.every(e=>e.max===null));assert.ok(out.draft.entries.every(e=>e.answer));}
 const old={...T.draft(qs,scorePaper),entries:qs.map((q,i)=>({...T.draft([q]).entries[0],answer:'答案',max:[1,2,3,4][i]}))};assert.equal(T.scores(old,qs,scorePaper).candidates.length,0);assert.deepEqual(T.scores(old,qs,scorePaper).issues,[]);
 // 同号不同题组的总分不能交叉套用；缺少第(2)问不能分完总分。
 const ambiguous=[...qs,...qs.map(q=>({...q,id:'other'+q.id,group:'另一题组'}))],ambiguousDraft=T.draft(ambiguous,scorePaper);assert.equal(T.scores(ambiguousDraft,ambiguous,scorePaper).candidates.length,0);
 const missing=old.entries.filter(e=>e.no!=='24(2)');assert.ok(T.scores({...old,entries:missing},qs,scorePaper).issues.length);
 const corrupted=json(independent.draft);corrupted.entries[2].max=6;assert.throws(()=>T.clean(corrupted),/不一致/);
});
function browser(qs=[question('1'),question('2')]){
 const nodes=new Map(),listeners={},node=s=>{if(!nodes.has(s))nodes.set(s,{innerHTML:'',textContent:'',checked:true,addEventListener(n,f){(listeners[n]||=[]).push(f)},querySelector:()=>null,querySelectorAll:()=>[],scrollIntoView(){}});return nodes.get(s)};
 const c=vm.createContext({console,window:{addEventListener(){}},document:{querySelector:node,addEventListener(){},createElement:()=>({getContext:()=>({fillRect(){}})})},URL,AbortController,Blob,setTimeout,clearTimeout,setInterval,clearInterval,ExamReference:R,ExamTemplate:T,ExamCore:require('../public/js/exam-core.js'),ExamReport:require('../public/js/exam-report.js'),ExamScan:require('../public/js/exam-scan.js'),testQuestions:qs,provFor:()=> 'existing',provById:()=>({id:'existing',vision:true}),confirm:()=>true});
 for(const file of ['core','files','exam','exam-template-ui','exam-reference-ui'])vm.runInContext(fs.readFileSync(path.join(__dirname,'../public/js',file+'.js'),'utf8'),c);
 vm.runInContext('renderExam=()=>{};examPersistSoon=()=>{};globalThis.realPersist=examPersist;examPersist=async()=>{};Object.assign(exam,{owner:"teacher",questions:testQuestions,pages:[{n:1}],subject:"数学",grade:"初二",title:"周练"});examTemplateResetUi();examReferenceReset()',c);
 return {c,run:s=>vm.runInContext(s,c),node};
}
function persistence(b){
 const records=new Map();b.c.URL={createObjectURL:()=> 'blob:qa',revokeObjectURL(){}};
 b.c.testDb={transaction(){const tx={objectStore:()=>({put(data,key){records.set(key,structuredClone(data));queueMicrotask(()=>tx.oncomplete?.())},get(key){const r={result:structuredClone(records.get(key))};queueMicrotask(()=>r.onsuccess());return r}})};return tx}};
 b.run('examDatabase=async()=>testDb;examPersist=realPersist');return records;
}
test('题型标题每题3分补齐总览和公共标准，保存刷新后报告与PDF一致且旧成绩不变',async()=>{
 const Report=require('../public/js/exam-report.js'),PDF=require('../public/js/exam-pdf.js'),E=require('../public/js/exam-core.js');
 const qs=Array.from({length:10},(_,i)=>({...question(String(i+1)),section:'选择题',group:String(i+1)})),b=browser(qs),heading='一、选择题（本大题共10个小题，每小题3分，共30分）';
 const draft={...T.draft(qs,context),entries:qs.map(q=>({...T.draft([q]).entries[0],answer:'D',max:null}))};
 b.c.standard={...draft,id:'section-score',version:1};b.c.heading=heading;b.c.aiStream=()=>assert.fail('补齐分值不调用AI');persistence(b);
 b.run('exam.key=heading;exam.trial={enabled:true,confirmed:standard};examReferenceUi.names=["解析.pdf"]');
 const before=json(b.run('exam.questions')),unchanged=json(draft),preview=b.run('examReferencePreviewHtml()');
 assert.doesNotMatch(preview,/待核对/);assert.equal((preview.match(/教师明确分值/g)||[]).length,10);assert.deepEqual(draft,unchanged);
 let saved=b.c.standard,writes=0;b.c.api=async(method,url,body)=>method==='GET'?{template:saved}:{template:saved={...body,id:saved.id,version:++writes+1}};
 await b.run('examTemplateAction("question",exam.questions[0].id)');await b.run('examTemplateSave()');
 assert.equal(writes,1);assert.deepEqual(json(b.run('exam.trial.confirmed.entries.map(e=>e.max)')),Array(10).fill(3));assert.deepEqual(json(b.run('exam.questions')),before);
 await b.run('examRestore("teacher")');assert.equal(writes,1);assert.deepEqual(json(b.run('exam.questions')),before);
 const t=json(b.run('exam.trial.confirmed')),done=qs.map(q=>({...q,result:T.validate(q,E.applyResult(q,{no:q.no,verdict:'blank',correct_answer:'D',report:{}}),{template:t,questions:qs,context:{key:heading}})}));
 const summary=Report.summarize(done,{key:heading});assert.equal(summary.max,30);assert.equal(summary.earned,0);assert.deepEqual([...PDF.scoring({questions:done,key:heading,pages:[{n:1}],scanned:new Set([1]),scanErrors:{}}).rows.values()].map(PDF.scoreLabel),Array(10).fill('0 / 3'));
});
test('题型数量、总分和归属不明时不猜分，明确冲突和待核对状态保留',()=>{
 const Report=require('../public/js/exam-report.js'),qs=Array.from({length:10},(_,i)=>({...question(String(i+1)),section:'选择题',group:String(i+1)})),heading='一、选择题（本大题共10个小题，每小题3分，共30分）';
 assert.deepEqual(Report.textScoreRules(heading,'paper',1,qs).map(r=>r.max),Array(10).fill(3));
 for(const [text,list] of [[heading,qs.slice(1)],[heading.replace('30分','31分'),qs],[heading,[...qs.slice(1),qs[1]]],[heading,qs.map(q=>({...q,section:'填空题'}))],[heading,qs.map(q=>({...q,no:q.no+'(1)'}))]])assert.deepEqual(Report.textScoreRules(text,'paper',1,list),[]);
 const d=T.draft(qs,context);d.entries[0].max=4;d.entries[1].score_note='分值待核对：原分数冲突';const before=json(d),out=T.scores(d,qs,{key:heading},{resolve:true});
 assert.equal(out.draft.entries[0].max,4);assert.equal(out.draft.entries[1].max,null);assert.equal(out.issues.length,1);assert.equal(out.pending.length,1);assert.deepEqual(d,before);
 const other={...qs[0],id:'other',group:'另一组'},ambiguous=[...qs,other],ctx={scoreRules:[{target_no:'1',max:3,basis:'第1题3分',source:'paper',section:'选择题'}]};
 assert.equal(T.scores(T.draft([qs[0]],context),ambiguous,ctx,{resolve:true}).draft.entries[0].max,null);
});
test('混合层级与罗马数字累计节点按3、6、10换算；中间步骤节点不得重复计小问分',()=>{
 const qs=['25(1)','25(2)(ⅰ)','25(2)(ⅱ)'].map(no=>({...question(no),section:'解答题',group:'25'})),job={sources:[source(1)]},context={...scorePaper,scoreRules:[{target_no:'25',max:10,basis:'第24、25题每题10分',source:'paper'}]};
 const group={...scoreGroup(),no:'25',group:'25',parts:qs.map((q,i)=>({no:q.no,max:[3,6,10][i],basis:'该小问末尾累计'+[3,6,10][i]+'分'}))};
 const out=R.merge(qs,context,[{job,raw:{entries:qs.map((q,i)=>row(q,{max:[3,6,10][i]})),score_groups:[group]}}],['解析.pdf']);
 assert.deepEqual(out.issues,[]);assert.deepEqual(out.draft.entries.map(e=>e.max),[3,3,4]);assert.ok(out.draft.entries.every(e=>!e.score_note.includes('自动分配')));assert.doesNotThrow(()=>T.clean(out.draft));
 const overlap={...group,parts:[...group.parts,{no:'25(2)',max:10,basis:'重复父节点'}]};assert.throws(()=>T.scoreGroups([overlap]),/重叠/);
 // 同一小问的7分是中间步骤，不能与该问最终10分一起作为两个满分节点。
 assert.throws(()=>T.scoreGroups([{...group,parts:[...group.parts,{no:'25(2)(ii)',max:7,basis:'中间步骤累计7分'}]}]),/不完整|重叠/);
});
test('旧版第25题分值疑点草稿可恢复保存；只冻结相关分数，成绩及PDF不偷偷均分',async()=>{
 const qs=[question('1'),...['25(1)','25(2)(ⅰ)','25(2)(ⅱ)'].map(no=>({...question(no),section:'解答题',group:'25'}))],b=browser(qs),draft=T.draft(qs,context);
 draft.entries.forEach((e,i)=>Object.assign(e,{answer:'公共答案',max:i?null:5,...(i?{score_note:'分值待核对：评分节点或资料出处不完整，未采用分值。'}:{})}));
 b.c.pendingDraft=draft;b.c.paperRules=[{target_no:'25',max:10,basis:'第25题10分',source:'paper'}];b.c.aiStream=()=>assert.fail('恢复保存不调用AI');persistence(b);
 b.run('exam.scoreRules=paperRules;examTemplateUi.draft=pendingDraft;examReferenceUi.imported=pendingDraft;examReferenceUi.names=["解析.pdf"];exam.message="答案解析保存失败，请重试"');
 const before=json(b.run('exam.questions'));let writes=0;b.c.api=async(method,url,body)=>{writes++;return {template:{...body,id:'pending-score',version:1}}};
 assert.equal(await b.run('examReferenceAutoApply()'),true);assert.equal(writes,1);assert.equal(b.run('examReferencePending()'),null);assert.match(b.run('examTemplateHtml()'),/不影响其他题/);assert.doesNotMatch(b.run('exam.message'),/保存失败/);assert.doesNotThrow(()=>b.run('examTemplateReady()'));assert.deepEqual(json(b.run('exam.questions')),before);
 await b.run('examRestore("teacher")');assert.equal(writes,1);assert.equal(b.run('exam.trial.confirmed.entries.filter(ExamTemplate.scorePending).length'),3);
 const t=json(b.run('exam.trial.confirmed')),E=require('../public/js/exam-core.js'),Report=require('../public/js/exam-report.js'),PDF=require('../public/js/exam-pdf.js'),ctx={...context,scoreRules:b.c.paperRules};
 const done=qs.map(q=>({...q,status:'done',result:T.validate(q,E.applyResult(q,{no:q.no,verdict:'correct',report:{}}),{template:t,questions:qs,context:ctx})})),s=Report.summarize(done,ctx);
 assert.equal(s.max,5);assert.equal(s.scored,1);assert.ok(done.every(q=>q.result.verdict==='correct'));assert.ok(s.rows.slice(1).every(r=>r.report.score.max===null&&r.report.score.pending));
 const pdf=PDF.scoring({...ctx,questions:done,pages:[{n:1}],scanned:new Set([1]),scanErrors:{}});assert.deepEqual([...pdf.rows.values()].slice(1).map(PDF.scoreLabel),['? / ?','? / ?','? / ?']);
 done[1].result.manual_score=Report.manualScore(done[1],3);assert.equal(Report.summarize(done,ctx).rows[1].report.score.earned,3);
});
test('旧标准本地预览修复、版本检查和保存失败回退；刷新不重发AI且旧成绩不变',async()=>{
 const b=browser(scoreQuestions()),qs=b.run('exam.questions'),old={...T.draft(qs,scorePaper),id:'old',version:1,entries:qs.map((q,i)=>({...T.draft([q]).entries[0],answer:'公共答案',max:[3,3,6,10][i]}))};
 b.c.oldStandard=old;b.c.paperRules=scorePaper.scoreRules;b.c.aiStream=()=>assert.fail('累计分修正不得请求AI');persistence(b);
 b.run('exam.scoreRules=paperRules;exam.trial={enabled:true,confirmed:oldStandard};examReferenceUi.names=["旧解析.pdf"]');
 const before=json(b.run('exam.questions'));assert.throws(()=>b.run('examTemplateReady()'),/分值|小问/);assert.match(b.run('examTemplateHtml()'),/按累计分换算（待保存）/);assert.match(b.run('examReferencePreviewHtml()'),/待核对（原值 3）/);
 await b.run('examTemplateAction("cumulative","0")');assert.deepEqual(json(b.run('examTemplateUi.draft.entries.map(e=>e.max)')),[1.5,1.5,3,4]);assert.equal(b.run('exam.trial.confirmed.version'),1);assert.deepEqual(json(b.run('exam.questions')),before);
 let fail=true,saved=old,patches=0;b.c.api=async(method,url,body)=>{if(method==='GET')return {template:saved};patches++;if(fail)throw Error('模拟保存失败');saved={...body,id:'old',version:saved.version+1};return {template:saved}};
 await assert.rejects(b.run('examTemplateSave()'),/模拟保存失败/);assert.equal(b.run('exam.trial.confirmed.version'),1);assert.ok(b.run('examTemplateUi.draft'));
 // 修改前版本不匹配时阻止写入。
 saved={...old,version:9};await assert.rejects(b.run('examTemplateSave()'),/别处修改/);assert.equal(patches,1);saved=old;fail=false;
 await b.run('examTemplateAction("apply")');assert.equal(b.run('exam.trial.confirmed.version'),2);assert.deepEqual(json(b.run('exam.questions')),before);assert.doesNotThrow(()=>b.run('examTemplateReady()'));
 assert.match(b.run('examReferencePreviewHtml()'),/自动分配（参考）/);assert.match(b.run('examReferencePreviewHtml()'),/1.5/);
 await b.run('examRestore("teacher")');assert.deepEqual(json(b.run('exam.trial.confirmed.entries.map(e=>e.max)')),[1.5,1.5,3,4]);assert.deepEqual(json(b.run('exam.questions')),before);assert.equal(patches,2);
});
test('30页解析完整分组、相邻上下文保留，提取请求只含教师资料和目标身份，不含学生答案或判定',()=>{
 const sources=Array.from({length:30},(_,i)=>source(i+1)),jobs=R.plan(sources),q=question('1');
 assert.deepEqual([...new Set(jobs.flatMap(j=>j.sources.map(s=>s.index)))],sources.map(s=>s.index));assert.ok(jobs.every(j=>j.sources.length<=7));assert.equal(jobs[1].sources[0].index,6);
 assert.throws(()=>R.plan([...sources,source(31)]),/最多 30 页/);
 const prompt=R.prompt(jobs[0],[q]);assert.doesNotMatch(prompt,/PRIVATE_STUDENT|PRIVATE_MODEL|regions|verdict/);assert.match(prompt,/不重新做题/);assert.match(prompt,/大题总分不能/);
});
test('按完整题号归属，缺失和不确定不补答案；重叠页去重，冲突清空，异常步骤分留给老师',()=>{
 const qs=['1','2','19(1)','19(2)'].map(question),job={sources:[source(1),source(2)]};
 const chunks=[{job,raw:{entries:[row(qs[0]),row(qs[1],{confidence:'uncertain'}),row(qs[2],{no:'19',answer:'大题答案'})]}},{job,raw:{entries:[row(qs[0],{answer:'$1 / 2$'}),row(qs[3],{max:6,steps:[{label:'建立关系',max:2}]})]}}];
 const result=R.merge(qs,context,chunks,['教师解析.pdf']);assert.equal(result.recognized,2);assert.deepEqual(result.missing.map(e=>e.no),['2','19(1)']);assert.equal(result.draft.entries[0].answer,'$1 / 2$');assert.deepEqual(result.draft.entries[3].steps,[]);assert.match(result.issues.join(' '),/步骤分/);assert.doesNotMatch(JSON.stringify(result.draft),/PRIVATE_/);
 const conflict=R.merge([qs[0]],context,[{job,raw:{entries:[row(qs[0])]}},{job,raw:{entries:[row(qs[0],{answer:'3/2'})]}}],['解析.pdf']);assert.equal(conflict.recognized,0);assert.match(conflict.issues.join(' '),/不一致/);assert.equal(conflict.draft.entries[0].criteria,'');
 const duplicate=R.merge([qs[0]],context,[{job,raw:{entries:[row(qs[0]),row(qs[0])]}}],['解析.pdf']);assert.equal(duplicate.recognized,0);
});
test('解析自动应用，缺答案直接跳过且刷新保留；补齐可再用，保存失败不覆盖标准和成绩',async()=>{
 const b=browser(),before=json(b.run('exam.questions')),sent=[],templates=new Map();let saved=0,attempts=0,failSave=false;
 persistence(b);b.node('#examTemplateConfirm').checked=false;
 b.c.testFiles=[{name:'周练解析.txt',type:'text/plain',size:20,text:async()=> '1. A\n2. 1/2'}];
 b.c.aiStream=async(p,o)=>{sent.push({p,o});o.onUsage({prompt_tokens:12,completion_tokens:10,total_tokens:22});return {entries:b.run('exam.questions').map(q=>row(q,{answer:q.no==='1'?'A':'1/2'}))}};
 b.c.api=async(method,url,body)=>{attempts++;if(failSave)throw Error('模拟保存失败');if(method==='GET')return {template:templates.get(url.split('/').pop())};saved++;const template={...body,id:method==='PATCH'?url.split('/').pop():'saved'+saved,version:method==='PATCH'?body.version+1:1};templates.set(template.id,template);return {template}};
 await b.run('examReferenceImport(testFiles)');assert.equal(saved,1);assert.equal(sent.length,1);assert.equal(sent[0].o.provider,'existing');assert.equal(sent[0].o.effort,0);assert.equal(sent[0].o.images.length,0);assert.doesNotMatch(sent[0].p,/PRIVATE_/);
 assert.equal(b.run('examTemplateUi.draft'),null);assert.equal(b.run('exam.trial.confirmed.entries[0].answer'),'A');assert.match(b.run('examReferenceHtml()'),/答案总览.*已用于本卷/);assert.doesNotThrow(()=>b.run('examTemplateReady()'));assert.deepEqual(json(b.run('exam.questions')),before);
 assert.doesNotMatch(b.run('examTemplateHtml()'),/examTemplateTrial|examTemplateConfirm|>保存并用于本卷<|复用同卷标准/);assert.match(b.run('examTrialKey(exam.questions)'),/不必重新解题/);
 await b.run('examRestore("teacher")');assert.equal(b.run('exam.trial.enabled'),true);assert.equal(b.run('exam.trial.confirmed.id'),'saved1');assert.equal(attempts,1);assert.equal(sent.length,1);
 failSave=true;await b.run('examReferenceImport(testFiles)');assert.equal(saved,1);assert.equal(sent.length,2);assert.equal(b.run('examReferencePending()'),true);assert.match(b.run('examReferenceUi.message'),/模拟保存失败/);assert.equal(b.run('exam.trial.confirmed.id'),'saved1');
 // 模拟旧版未勾开关、尚待确认的浏览器草稿：刷新后直接保存应用，不重新识别。
 b.run('exam.trial.enabled=false');await b.run('examPersist()');failSave=false;await b.run('examRestore("teacher")');assert.equal(b.run('exam.trial.enabled'),true);assert.equal(b.run('exam.trial.confirmed.id'),'saved2');assert.equal(b.run('examReferencePending()'),null);assert.equal(sent.length,2);assert.equal(saved,2);assert.deepEqual(json(b.run('exam.questions')),before);
 b.c.aiStream=async()=>{sent.push({});return {entries:[row(b.run('exam.questions[0]'))]}};
 await b.run('examReferenceImport(testFiles)');assert.equal(saved,3);assert.equal(b.run('examReferencePending()'),null);assert.equal(b.run('exam.trial.confirmed.entries.length'),1);assert.equal(b.run('examTemplateSkipped(exam.questions[1])'),true);assert.match(b.run('examReferencePreviewHtml()'),/待补充（已跳过）/);assert.doesNotThrow(()=>b.run('examTemplateReady()'));
 await b.run('examRestore("teacher")');assert.equal(b.run('examTemplateSkipped(exam.questions[1])'),true);assert.equal(b.run('examTemplateEditable().entries.length'),2);assert.equal(sent.length,3);assert.equal(saved,3);
 await b.run('examTemplateAction("question",exam.questions[1].id)');assert.equal(b.run('examTemplateUi.focus'),1);b.run('examTemplateUi.draft.entries[1].answer="1/2"');await b.run('examTemplateAction("apply")');assert.equal(saved,4);assert.equal(sent.length,3);assert.equal(b.run('exam.trial.confirmed.entries.length'),2);assert.equal(b.run('exam.trial.skipped.length'),0);assert.doesNotThrow(()=>b.run('examTemplateReady()'));assert.deepEqual(json(b.run('exam.questions')),before);
 // 全部缺解析也可保存本卷状态，不请求公共模板接口；刷新后仍可补充。
 b.c.aiStream=async()=>{sent.push({});return {entries:[]}};const writes=saved;await b.run('examReferenceImport(testFiles)');assert.equal(saved,writes);assert.equal(b.run('exam.trial.confirmed'),null);assert.equal(b.run('exam.trial.skipped.length'),2);assert.doesNotThrow(()=>b.run('examTemplateReady()'));
 await b.run('examRestore("teacher")');assert.equal(b.run('exam.trial.skipped.length'),2);assert.equal(sent.length,4);await b.run('examTemplateAction("question",exam.questions[1].id)');assert.equal(b.run('examTemplateUi.draft.entries.length'),2);assert.deepEqual(json(b.run('exam.questions')),before);
});
test('整理中断不自动重发；继续只处理未完成组，切换账号丢弃迟到结果和原文件',async()=>{
 const b=browser(),qs=b.run('exam.questions');let calls=0;const sources=Array.from({length:13},(_,i)=>source(i+1));
 persistence(b);
 b.c.testFiles=[{name:'多页解析.pdf',size:1}];b.c.examReferenceRead=async()=>sources;
 b.c.api=async(method,url,body)=>({template:{...body,id:'resume',version:1}});
 b.c.aiStream=async()=>{calls++;if(calls===2)throw Error('连接中断');return {entries:[row(qs[0]),row(qs[1])]}};
 await b.run('examReferenceImport(testFiles)');assert.equal(calls,2);assert.equal(b.run('examReferenceUi.job.completed.size'),1);assert.equal(b.run('examTemplateUi.draft'),null);
 await b.run('examRestore("teacher")');assert.equal(b.run('examReferenceUi.job.completed.size'),1);assert.equal(b.run('examReferenceUi.runs.length'),2);assert.equal(calls,2);
 await b.run('examReferenceImport([],true)');assert.equal(calls,4);assert.equal(b.run('examReferenceUi.job'),null);assert.equal(b.run('examReferenceUi.runs.length'),4);assert.equal(b.run('exam.trial.confirmed.id'),'resume');
 const other=browser();let release;other.c.gate=new Promise(r=>release=r);other.c.testFiles=[{name:'旧账号解析.txt',type:'text/plain',size:1,text:async()=> '1.A'}];other.c.aiStream=async()=>{await other.c.gate;return {entries:[row(other.run('exam.questions[0]'))]}};
 const pending=other.run('examReferenceImport(testFiles)');await new Promise(r=>setImmediate(r));other.run('exam.owner="other";exam.id="new";exam.busy=false;examTemplateResetUi();examReferenceHtml()');release();await pending;
 assert.equal(other.run('examTemplateUi.draft'),null);assert.equal(other.run('examReferenceUi.names.length'),0);assert.equal(other.run('examReferenceUi.runs.length'),0);
});
test('PDF导入逐页读取超过12页，超限拒绝整份而非截断；停止和损坏文件不触发付费整理',async()=>{
 const b=browser();let read=0,destroyed=0,paid=0;
 b.c.testPdf={numPages:13,getPage:async()=>{read++;return {getViewport:()=>({width:600,height:800}),render:()=>({promise:Promise.resolve()}),cleanup(){}}},destroy:async()=>{destroyed++}};
 b.c.window.pdfjsLib={getDocument:()=>({promise:Promise.resolve(b.c.testPdf)})};b.c.ensurePdf=async()=>{};b.c.document.createElement=()=>({getContext:()=>({fillRect(){}}),toBlob:callback=>callback(new Blob(['page']))});b.c.aiStream=async()=>{paid++;return {entries:[]}};
 b.c.testFiles=[{name:'13页解析.pdf',type:'application/pdf',size:1,arrayBuffer:async()=>new ArrayBuffer(1)}];
 const sources=await b.run('examReferenceRead(testFiles,new AbortController().signal,()=>{})');assert.equal(sources.length,13);assert.equal(read,13);assert.equal(destroyed,1);assert.equal(paid,0);
 b.c.testPdf.numPages=31;await assert.rejects(b.run('examReferenceRead(testFiles,new AbortController().signal,()=>{})'),/最多 30 页/);assert.equal(read,13);assert.equal(destroyed,2);
 b.run('globalThis.stopped=new AbortController();stopped.abort()');await assert.rejects(b.run('examReferenceRead(testFiles,stopped.signal,()=>{})'),e=>e.code==='cancelled');assert.equal(paid,0);
});
