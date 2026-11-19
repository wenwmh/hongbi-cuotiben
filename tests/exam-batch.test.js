"use strict";
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const B=require('../public/js/exam-grade.js'),E=require('../public/js/exam-core.js'),S=require('../public/js/exam-scan.js'),Q=require('../public/js/grading-quality.js'),H=require('../public/js/handwriting.js');
const pages=Array.from({length:20},(_,i)=>({n:i+1,blob:'page'+(i+1),w:1200,h:1600}));
const question=(id,page=1,extra={})=>({id,no:id,section:'解答题',group:'',question:'题目',stem:'',regions:[{page,box:[.1,.2,.9,.6]}],effort:1,status:'queued',result:null,...extra});
const answer=(q,extra={})=>({id:q.id,no:q.no,question:'题目',student_answer:'2',correct_answer:'2',verdict:'correct',...extra});
const json=x=>JSON.parse(JSON.stringify(x));
function browser(qs,{fast=false}={}){
 const listeners={};
 // 本文件隔离测试批改调度；独立读卷的完整流程另见 exam-reading.test.js。
 const c=vm.createContext({window:{addEventListener(){}},document:{querySelector:()=>({addEventListener(n,f){listeners[n]=f}})},URL,console,AbortController,setTimeout,clearTimeout,setInterval,clearInterval,ExamReading:{requiresDrawing:require('../public/js/exam-reading.js').requiresDrawing,run:async(job,{grade})=>B.results(job,await grade(job))},ExamReport:require('../public/js/exam-report.js'),ExamCore:E,ExamScan:S,ExamGrade:B,
  graphOptionRegions:Q.graphOptionRegions,GRADING_READ_RULES:'读题规则',MATH_RULE:'数学规则',LEVEL_RULE:()=> '年级规则',provFor:()=> 'p',provById:()=>({id:'p',think_kind:'deepseek'}),testPages:pages,testQuestions:qs});
 for(const n of ['core','exam'])vm.runInContext(fs.readFileSync(path.join(__dirname,'../public/js',n+'.js'),'utf8'),c);
 vm.runInContext('renderExam=()=>{};examPersistSoon=()=>{};examCrop=async(p)=>"crop"+p.n;examSyncBook=async(q)=>collected.push({id:q.id,verdict:q.result.verdict});Object.assign(exam,{owner:"teacher",pages:testPages,questions:testQuestions});',c);
 if(!fast)vm.runInContext('const planWithoutReading=examGradePlan;examGradePlan=(qs,errors)=>planWithoutReading(qs,errors)',c);
 c.collected=[];c.listeners=listeners;c.channels=[];
 c.aiOpenChannel=async options=>{const channel={options,closed:false,close(){this.closed=true}};c.channels.push(channel);return channel};return c;
}
test('点击重新识别只处理本题，盲读后以原接口和本题强度重批，更新报告和错题同步',async()=>{
 const original={verdict:'review',student_answer:'OLD_ANSWER',correct_answer:'OLD_STANDARD',review_needed:true,reading_review:{status:'failed'},provider_id:'b',report:{old:true}};
 const q=question('16(2)',3,{group:'16',effort:3,status:'done',result:original}),other=question('16(1)',1,{group:'16',status:'done',result:{verdict:'correct'}}),unchanged=json(other),c=browser([other,q]),sent=[];
 c.provById=id=>({id,vision:true,think_kind:'deepseek',name:id});c.graphChoiceHtml=()=>'';c.ExamReading=require('../public/js/exam-reading.js');c.HandwritingReview=H;
 c.aiStream=async(prompt,o)=>{sent.push({prompt,o});o.onUsage({prompt_tokens:10,completion_tokens:20,total_tokens:30});return sent.length===1?{answers:[{id:q.id,no:q.no,student_answer:'NEW_ANSWER',legibility:'clear',source:'student_work',ambiguities:[],answer_page:3,answer_box:[100,500,900,700]}]}:{questions:[{no:q.no,student_answer:'NEW_ANSWER',correct_answer:'NEW_ANSWER',verdict:'correct',report:{correction:'新解析'}}]}};
 const card={dataset:{eqid:q.id}},button={dataset:{examAct:'reread'},closest:()=>card};c.event={target:{closest:s=>s==='[data-exam-act]'?button:null}};
 const html=vm.runInContext('examQuestionHtml(exam.questions[1],1,[])',c);assert.match(html,/data-exam-act="reread"[^>]*>重新识别/);
 await vm.runInContext('examClick(event)',c);
 assert.equal(sent.length,2);assert.ok(sent.every(x=>x.o.provider==='b'));assert.equal(sent[0].o.effort,0);assert.equal(sent[1].o.effort,3);
 assert.ok(!sent[0].prompt.includes('OLD_ANSWER'));assert.ok(!sent[0].prompt.includes('OLD_STANDARD'));assert.deepEqual(json(sent[0].o.images),['page1','page2','page3','crop3']);assert.deepEqual(json(sent[1].o.images),['page1','page2','page3','crop3']);
 assert.equal(q.result.verdict,'correct');assert.equal(q.result.student_answer,'NEW_ANSWER');assert.equal(q.result.reading_review.first_answer,'NEW_ANSWER');assert.equal(q.result.reading_review.status,'confirmed');assert.equal(q.result.report.correction,'新解析');assert.equal(q.result.provider_id,'b');assert.equal(q.effort,3);
 assert.equal(q.regions[0].box[3],.7);assert.deepEqual(other,unchanged);assert.deepEqual(json(c.collected),[{id:q.id,verdict:'correct'}]);assert.equal(original.verdict,'review');
 assert.deepEqual(json(vm.runInContext('exam.gradeRuns.map(r=>[r.kind,r.questions,r.usage.total])',c)),[['reading',[q.no],30],['single',[q.no],30]]);
 assert.equal(vm.runInContext('exam.busy',c),false);assert.equal(vm.runInContext('exam.controller',c),null);
});
test('重新识别失败或停止保留原结果、区域及错题；含糊字迹不继续重批，缺图不发请求',async()=>{
 for(const mode of ['network','regrade-network','cancel','uncertain','missing']){
  const q=question('16(2)',1,{status:'done',result:{verdict:'wrong',student_answer:'x=2',correct_answer:'x=3'},bookId:'existing'}),old=q.result,regions=json(q.regions),c=browser([q]);let calls=0;
  c.ExamReading=require('../public/js/exam-reading.js');c.HandwritingReview=H;
  c.aiStream=async()=>{calls++;if(mode==='network'||mode==='regrade-network'&&calls===2)throw Error('network');if(mode==='cancel'){vm.runInContext('exam.controller.abort()',c);throw {code:'cancelled'}}if(mode==='uncertain'&&calls===2)return {answers:[{id:q.id,no:q.no,student_answer:'',legibility:'blank',source:'blank',ambiguities:[],answer_page:1,answer_box:null,whole_area_checked:true,checked_pages:[1]}]};return {answers:[{id:q.id,no:q.no,student_answer:'x=3',legibility:mode==='uncertain'?'uncertain':'clear',source:'student_work',ambiguities:mode==='uncertain'?['符号不清']:[],answer_page:1,answer_box:[100,200,900,700]}]}};
  if(mode==='missing')vm.runInContext('exam.pages=[]',c);
  await vm.runInContext('examReread(exam.questions[0])',c);
  assert.equal(calls,mode==='missing'?0:['uncertain','regrade-network'].includes(mode)?2:1);assert.equal(q.status,'done');assert.equal(vm.runInContext('exam.busy',c),false);assert.equal(vm.runInContext('exam.controller',c),null);
  if(mode==='uncertain'){assert.equal(q.result.verdict,'review');assert.equal(c.collected.length,1)}
  else{assert.equal(q.result,old);assert.deepEqual(q.regions,regions);assert.equal(c.collected.length,0);assert.equal(q.bookId,'existing')}
 }
});
test('同页同强度合批，高与极高单独批，不更改题目强度和区域',()=>{
 const qs=[question('1'),question('2'),question('3',1,{effort:0}),question('4',1,{effort:2}),question('5',1,{effort:3}),question('6',1,{effort:3}),question('7',1,{effort:4}),question('8',2)];
 const before=json(qs),jobs=B.plan(qs,pages);
 assert.deepEqual(jobs.map(j=>j.questions.map(q=>q.id)),[['1','2'],['3'],['4'],['5'],['6'],['7'],['8']]);assert.deepEqual(qs,before);
 for(const job of jobs)assert.ok(job.questions.every(q=>q.effort===job.effort));
 const many=Array.from({length:26},(_,i)=>question(String(i+1)));assert.equal(B.plan(many,pages).length,9);
});
test('跨页同组同强度一起处理，保留最早共用条件页与每个关联页',()=>{
 const a=question('19(1)',1,{group:'19'}),b=question('19(2)',4,{group:'19'}),c=question('19(3)',4,{group:'19',effort:2});
 const jobs=B.plan([a,b,c],pages,[a,b,c]);assert.equal(jobs.length,2);assert.deepEqual(jobs[0].questions,[a,b]);assert.deepEqual(jobs[0].pages.map(p=>p.n),[1,3,4]);assert.deepEqual(jobs[1].pages.map(p=>p.n),[1,3,4]);
});
test('整卷计划按大题、题型和强度分组，跨页引用共用题干，补试只列失败小问',()=>{
 const a=question('19(1)',1,{group:'19',effort:0}),b=question('19(2)',3,{effort:0});
 const hard=question('19(3)',3,{group:'19',effort:3}),other=question('20(1)',3,{effort:0});
 const sameNo=question('other',3,{no:'19(1)',section:'附加题',group:'19',effort:0});
 const qs=[a,b,hard,other,sameNo],fast={objectiveFor:()=>null};
 const jobs=B.plan(qs,pages,qs,fast);
 assert.deepEqual(jobs.map(j=>j.questions.map(q=>q.id)),[['19(3)'],['19(1)','19(2)'],['20(1)'],['other']]);
 assert.deepEqual(jobs[1].pages.map(p=>p.n),[1,3]);
 const [retry]=B.plan([b],pages,qs,{...fast,retryErrors:new Map([[b,{code:'invalid_json'}]])});
 assert.deepEqual(retry.questions,[b]);assert.equal(retry.automaticRetry,true);assert.deepEqual(retry.pages.map(p=>p.n),[1,3]);
 const long=Array.from({length:8},(_,i)=>question('21('+(i+1)+')',1+Math.floor(i/6)));
 assert.deepEqual(B.plan(long,pages,long,fast).map(j=>j.questions.length),[5,3]);
});
test('每组最多3题、10原页，长卷不会静默截页；无效区域先阻止请求',()=>{
 const qs=Array.from({length:20},(_,i)=>question('19('+i+')',i+1,{group:'19'})),jobs=B.plan(qs,pages);
 assert.equal(jobs.flatMap(j=>j.questions).length,20);for(const j of jobs){assert.ok(j.questions.length<=3);assert.ok(j.pages.length<=10);assert.equal(new Set(j.pages.map(p=>p.n)).size,j.pages.length)}
 assert.throws(()=>B.plan([question('1',99)],pages),/区域或页面/);
 assert.throws(()=>B.plan([question('1',1,{regions:[]})],pages),/区域或页面/);
 assert.throws(()=>B.plan([question('1'),question('1')],pages),/标识重复/);
 assert.throws(()=>B.plan([question('?')],pages),/题号/);
});
test('结果按id对应，乱序和相同题号不串题；漏题、重复与错号单独失败',()=>{
 const a=question('a',1,{no:'1'}),b=question('b',1,{no:'1',section:'填空题'}),job=B.plan([a,b],pages)[0];
 const mapped=B.results(job,{questions:[answer(b,{student_answer:'B'}),answer(a,{student_answer:'A'})]});
 assert.deepEqual(mapped.map(x=>x.raw.student_answer),['A','B']);
 assert.ok(B.results(job,{questions:[answer(a),answer(a),answer(b)]})[0].error);
 assert.ok(B.results(job,{questions:[answer(a),answer(b,{no:'2'})]})[1].error);
 assert.ok(B.results(job,{questions:[answer(a),answer(b,{id:'unknown'})]})[1].error);
 assert.ok(B.results(job,{questions:[answer(a),answer(b,{id:undefined})]})[1].error);
 assert.ok(B.results(job,{questions:[]}).every(x=>x.error));
 assert.equal(B.results({questions:[a]},{questions:[answer(a,{id:undefined})]})[0].raw.no,'1');
});
test('提示词保留原页、全部选项和坐标，正确题简短，同组条件仅列一次',()=>{
 const qs=[question('19(1)',1,{group:'19',stem:'唯一共用条件'}),question('19(2)',1,{group:'19',stem:'唯一共用条件'})],job=B.plan(qs,pages)[0],p=B.prompt(job);
 assert.match(p,/全部选项/);assert.match(p,/每张原页只附一次/);assert.match(p,/正确题 explanation 和 hint 留空/);assert.match(p,/第一处实质性错误/);assert.match(p,/不要把大题总分复制/);assert.equal(p.split('唯一共用条件').length-1,1);assert.match(p,/"id"/);assert.match(p,/100,200,900,600/);
 for(let effort=0;effort<=4;effort++){const limit=B.outputLimit(effort,8);assert.ok(limit>=4096&&limit<=32768)}
});
test('实际合批只传去重原页，不为每个小问重复附图；强度与上限进入请求',async()=>{
 const qs=[question('1',2),question('2',2)],c=browser(qs),sent=[];c.provById=()=>({id:'p',vision:true,think_kind:'deepseek',max_tokens:5000});
 c.aiStream=async(prompt,o)=>{sent.push(o);o.onUsage({prompt_tokens:30,completion_tokens:20,total_tokens:50,completion_tokens_details:{reasoning_tokens:10}});return {questions:qs.slice().reverse().map(q=>answer(q))}};
 await vm.runInContext('examRun(exam.questions)',c);
 assert.equal(sent.length,1);assert.deepEqual(json(sent[0].images),['page1','page2']);assert.equal(sent[0].effort,1);assert.equal(sent[0].maxTokens,5000);assert.ok(qs.every(q=>q.status==='done'));
 assert.equal(c.collected.length,2);assert.equal(vm.runInContext('exam.gradeRuns[0].usage.reasoning',c),10);assert.equal(vm.runInContext('exam.gradeRuns[0].kind',c),'batch');
});
test('漏题只失败该题，无自动付费重试；手动单题重试附局部图且保留已有结果',async()=>{
 const qs=[question('1'),question('2')],c=browser(qs),sent=[];
 c.aiStream=async(prompt,o)=>{sent.push(o);return {questions:[answer(qs[0])]}};
 await vm.runInContext('examRun(exam.questions)',c);assert.equal(sent.length,1);assert.equal(qs[0].status,'done');assert.equal(qs[1].status,'error');assert.ok(qs[1].error);
 c.aiStream=async(prompt,o)=>{sent.push(o);return {questions:[answer(qs[1])]}};
 await vm.runInContext('examRun(exam.questions.filter(q=>q.status!=="done"))',c);
 assert.equal(sent.length,2);assert.deepEqual(json(sent[1].images),['page1','crop1']);assert.ok(qs.every(q=>q.status==='done'));assert.equal(vm.runInContext('exam.gradeRuns.length',c),2);
});
test('合批结果仍执行图形选项保护，不把推导与字母矛盾的题收入错题本',async()=>{
 const q=question('9'),c=browser([q]);
 c.aiStream=async()=>({questions:[answer(q,{question:'一次函数 y=2x+1 的图象选哪项',verdict:'wrong',student_answer:'C',correct_answer:'D',graph_check:{type:'line',expected:{slope:'positive',y_intercept:'positive'},options:['A','B','C','D'].map((label,i)=>({label,slope:i<2?'negative':'positive',y_intercept:i%2?'negative':'positive',page:1,box:[100,i<2?200:600,900,i<2?400:900]}))}})]});
 await vm.runInContext('examRun(exam.questions)',c);assert.equal(q.result.verdict,'review');assert.equal(E.canCollect(q),false);assert.equal(q.regions[0].box[3],.9);
});
test('中途停止不再发起后续组，已完成题保留，未完成题可续批',async()=>{
 const qs=[question('1'),question('2'),question('3',2)],c=browser(qs);let n=0;
 vm.runInContext('me={prefs:{concurrency:1}}',c);
 c.aiStream=async()=>{n++;return {questions:qs.slice(0,2).map(q=>answer(q))}};
 c.collected=[];c.stopNow=()=>vm.runInContext('exam.controller.abort()',c);
 vm.runInContext('examSyncBook=async q=>{collected.push(q.id);stopNow()}',c);
 await vm.runInContext('examRun(exam.questions)',c);assert.equal(n,1);assert.equal(qs[0].status,'done');assert.equal(qs[1].status,'queued');assert.equal(qs[2].status,'queued');assert.equal(vm.runInContext('exam.busy',c),false);
 assert.match(vm.runInContext('exam.message',c),/已停止/);
});
test('接口选择、并发和批改记录随账号草稿保存恢复，兼容旧草稿且不跨账号继承',async()=>{
 const c=browser([question('1')]);let saved;
 c.testProviders=[{id:'p',name:'甲接口',model:'识图模型甲',vision:true,think_kind:'deepseek'},{id:'b',name:'乙接口',model:'识图模型乙',vision:true,think_kind:'deepseek'},{id:'text',name:'仅文字',vision:false}];c.provById=id=>c.testProviders.find(p=>p.id===id);
 vm.runInContext('providers=testProviders;exam.gradeConcurrency=26',c);
 await c.listeners.change({target:{dataset:{examProvider:'b'},checked:true}});
 assert.deepEqual(json(vm.runInContext('exam.gradeProviderIds',c)),['p','b']);
 const html=vm.runInContext('examGradeProvidersHtml()',c);assert.match(html,/甲接口/);assert.match(html,/乙接口/);assert.ok(!html.includes('仅文字'));
 vm.runInContext('exam.busy=true',c);await c.listeners.change({target:{dataset:{examProvider:'b'},checked:false}});assert.equal(vm.runInContext('exam.gradeProviderIds.length',c),2);vm.runInContext('exam.busy=false',c);
 c.URL={createObjectURL:()=> 'blob:test',revokeObjectURL(){}};
 c.fakeDb={transaction(){const tx={objectStore:()=>({put:data=>{saved=json(data);queueMicrotask(()=>tx.oncomplete())},get:key=>{const r={result:key==='teacher'?saved:undefined};queueMicrotask(()=>r.onsuccess());return r}})};return tx}};
 vm.runInContext('examDatabase=async()=>fakeDb;exam.scoreRules=[{n:"24",m:12,b:"第24题（本题12分）",page:3}];exam.scoreErrors={8:"模糊"};exam.view="report";exam.questions[0].result={verdict:"correct",report:{summary:"保存的分析",score:{max:5,earned:5}}};exam.gradeRuns=[{kind:"single",questions:["1"],usage:null}];',c);
 await vm.runInContext('examPersist()',c);assert.equal(saved.gradeRuns.length,1);assert.equal(saved.gradeRuns[0].usage,null);assert.equal(saved.view,"report");assert.equal(saved.questions[0].result.report.summary,"保存的分析");assert.equal(saved.gradeConcurrency,26);assert.deepEqual(saved.gradeProviderIds,['p','b']);
 await vm.runInContext('examRestore("teacher")',c);assert.equal(vm.runInContext('exam.gradeRuns.length',c),1);assert.equal(vm.runInContext('exam.view',c),"report");assert.equal(vm.runInContext('exam.questions[0].result.report.summary',c),"保存的分析");assert.equal(vm.runInContext('examGradeConcurrency()',c),26);assert.equal(vm.runInContext('examGradeProviders().length',c),2);
 assert.equal(vm.runInContext('exam.scoreRules[0].max',c),12);assert.equal(vm.runInContext('exam.scoreRules[0].page',c),3);assert.equal(vm.runInContext('exam.scoreErrors[8]',c),"模糊");delete saved.scoreRules;delete saved.scoreErrors;delete saved.gradeRuns;delete saved.gradeConcurrency;delete saved.gradeProviderIds;await vm.runInContext('examRestore("teacher")',c);assert.equal(vm.runInContext('exam.gradeRuns.length',c),0);assert.equal(vm.runInContext('exam.gradeProviderIds',c),null);assert.equal(vm.runInContext('exam.gradeConcurrency',c),null);
 assert.equal(vm.runInContext('exam.scoreRules.length',c),0);await vm.runInContext('examRestore("other")',c);assert.equal(vm.runInContext('exam.gradeRuns.length',c),0);assert.equal(vm.runInContext('exam.questions.length',c),0);assert.equal(vm.runInContext('exam.view',c),"editor");
 assert.equal(vm.runInContext('exam.gradeProviderIds',c),null);
});

const tick=()=>new Promise(r=>setImmediate(r));
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject}};
const targets=p=>JSON.parse(p.match(/目标清单[^：]*：([^\n]+)/)[1]);
const reply=(p,qs)=>({questions:targets(p).map(t=>answer(qs.find(q=>q.id===t.id)))});
test('合批断线后单题补一次，复用原接口池并遵守并发设置，避开断线接口并保留成功题',async()=>{
 for(const setting of [26,2,1]){
 const old={verdict:'correct',manual_score:{max:3,earned:3}},qs=[...Array.from({length:5},(_,i)=>question(String(i+1))),...Array.from({length:6},(_,i)=>question(String(i+6),i+2)),question('12',8,{status:'done',result:old})],c=browser(qs),sent=[];let active=0,peakRetry=0;
 c.ExamReading=require('../public/js/exam-reading.js');c.testProviders=[{id:'p',vision:true,think_kind:'deepseek'},{id:'b',vision:true,think_kind:'deepseek'},{id:'unselected',vision:true,think_kind:'deepseek'}];c.provById=id=>c.testProviders.find(p=>p.id===id);
 c.setting=setting;vm.runInContext('providers=testProviders;exam.gradeProviderIds=["p","b"];exam.gradeConcurrency=setting',c);
 c.aiStream=async(p,o)=>{
  const ts=o.purpose==='answer-reading'?JSON.parse(p.match(/目标：([^\n]+)/)[1]):targets(p),ids=ts.map(t=>t.id),retry=!!o.automaticRetry;sent.push({ids,provider:o.provider,retry,reading:o.purpose==='answer-reading',transport:!!o.transport});active++;if(retry)peakRetry=Math.max(peakRetry,active);await tick();active--;
  if(ids.length>1)throw Error('AI 接口连接中断（ERR_HTTP2_STREAM_ERROR），请手动重试失败题。');
  if(o.purpose==='answer-reading')return {answers:ts.map(t=>({id:t.id,no:t.no,student_answer:'2',legibility:'clear',source:'student_work',ambiguities:[],answer_page:qs.find(q=>q.id===t.id).regions[0].page,answer_box:[100,200,900,600]}))};
  return {questions:ts.map(t=>answer(qs.find(q=>q.id===t.id),{uses_verified_answer:true}))};
 };
 await vm.runInContext('examRun(exam.questions.filter(q=>q.status!=="done"))',c);
 assert.deepEqual(sent.filter(s=>s.retry&&s.reading).flatMap(s=>s.ids).sort(),['1','2','3','4','5']);
 assert.ok(peakRetry>=1&&peakRetry<=setting);
 for(const s of sent.filter(s=>s.retry)){
  const failed=sent.find(first=>!first.retry&&first.ids.includes(s.ids[0]));
  assert.notEqual(s.provider,failed.provider);assert.notEqual(s.provider,'unselected');assert.equal(s.transport,setting>6);
 }
 assert.equal(sent.filter(s=>s.ids.includes('6')).length,2);assert.ok(!sent.some(s=>s.ids.includes('12')));assert.equal(qs.at(-1).result,old);assert.equal(c.channels.length,setting>6?1:0);assert.ok(c.channels.every(ch=>ch.closed));assert.ok(qs.every(q=>q.status==='done'&&!q.error));assert.equal(vm.runInContext('exam.gradeConcurrency',c),setting);
 const runs=json(vm.runInContext('exam.gradeRuns',c));assert.equal(runs.filter(r=>r.automaticRetry).length,10);assert.ok(runs.filter(r=>r.automaticRetry).every(r=>r.concurrency<=setting));assert.match(vm.runInContext('examGradeUsageHtml()',c),/自动重试 1\/1/);
 }
});
test('持续断线只自动补一次；补试中停止不发后续题，旧成绩保留；账号及额度错误不自动补试',async()=>{
 for(const mode of ['persistent','stop','auth','quota']){
  const old={verdict:'correct'},qs=[question('1',1,{status:'done',result:old}),...Array.from({length:5},(_,i)=>question(String(i+2)))],c=browser(qs),sent=[],gate=deferred();
  c.aiStream=async(p,o)=>{
   const ids=targets(p).map(t=>t.id),retry=!!o.automaticRetry;sent.push({ids,retry});
   if(retry&&mode==='stop'){await gate.promise;throw {code:'cancelled'}}
   if(mode==='auth')throw {status:401,message:'API Key 无效或没有权限'};
   if(mode==='quota')throw {status:429,message:'请求太频繁或额度不足'};
   throw Error('AI 接口连接中断（ERR_HTTP2_STREAM_ERROR）');
  };
  const run=vm.runInContext('examRun(exam.questions)',c);
  let beforeStop;
  if(mode==='stop'){await tick();beforeStop=sent.length;vm.runInContext('exam.controller.abort()',c);gate.resolve()}
  await run;
  assert.equal(sent.length,mode==='persistent'?8:mode==='stop'?beforeStop:2);assert.equal(qs[0].result,old);assert.equal(vm.runInContext('exam.busy',c),false);assert.equal(vm.runInContext('examGradePool',c),null);
  if(mode==='stop'){assert.match(vm.runInContext('exam.message',c),/已停止/);assert.ok(sent.some(s=>s.retry))}
  else assert.match(vm.runInContext('exam.message',c),/未批成/);
 }
});
test('超时的小问使用释放的并发槽补试，不等待仍在运行的题目',async()=>{
 const qs=[question('1'),question('2')],c=browser(qs,{fast:true}),gate=deferred(),sent=[];
 c.ExamReading=require('../public/js/exam-reading.js');
 vm.runInContext('exam.gradeConcurrency=2',c);
 c.aiStream=async(p,o)=>{
  const [target]=targets(p),q=qs.find(q=>q.id===target.id);
  sent.push([q.id,!!o.automaticRetry,o.deadlineMs]);
  if(q===qs[1])await gate.promise;
  if(q===qs[0]&&!o.automaticRetry)throw {status:504,message:'AI 本次批改超过等待时限'};
  return {questions:[answer(q,{legibility:'clear',source:'student_work',ambiguities:[],answer_page:1,answer_box:[100,200,900,600]})]};
 };
 const run=vm.runInContext('examRun(exam.questions)',c);
 try{
  await tick();
  assert.ok(sent.some(([id,retry,deadline])=>id==='1'&&retry&&deadline===B.deadline(1,true)));
  assert.equal(qs[0].status,'done');assert.equal(qs[1].status,'running');
 }finally{gate.resolve();await run}
});
test('断线归属兼容旧唯一题号，重复题号、身份变更、取消和过期错误不误避让；其他失败不走连接恢复',()=>{
 const error='AI 接口连接中断（UND_ERR_INFO），本次未完成；请稍后手动重试失败题。',q=question('18',1,{error}),old={questions:['18'],provider:'p',success:false,error};
 assert.equal(B.connectionRetry(q,[old],[q]).provider,'p');
 const other=question('other',1,{no:'18',section:'另一题组'});
 assert.equal(B.connectionRetry(q,[old],[q,other]).provider,'');
 const current={...old,targets:[{id:q.id,no:q.no,section:q.section,group:q.group}]};
 assert.equal(B.connectionRetry(q,JSON.parse(JSON.stringify([current])),[q,other]).provider,'p');
 for(const changed of [{no:'19'},{section:'新题组'},{group:'new'},{id:'new'}])assert.equal(B.connectionRetry({...q,...changed},[current],[q,other]).provider,'');
 for(const last of [{...old,success:true},{...old,cancelled:true},{...old,error:'连不上 AI 接口（ECONNRESET）'}])assert.equal(B.connectionRetry(q,[old,last],[q]).provider,'');
 for(const error of ['达到输出上限','请求太频繁或额度不足','密钥无效','本题没有收到对应结果','已取消',''])assert.equal(B.connectionRetry({...q,error},[old],[q]),null);
 assert.ok(B.connectionFailed({code:'network',message:'请求中断'}));assert.ok(B.connectionFailed('和服务器的连接断了，请重试。'));
});
test('断线重试等待已选兼容的其他接口，单接口可重试且不死锁，固定接口及能力限制继续生效',async()=>{
 const pool=B.createPool({limit:2,providers:[{id:'p',limit:1},{id:'b',limit:1},{id:'simple',limit:1}]}),gate=deferred(),sent=[];
 const busy=pool.request(id=>{sent.push(id);return gate.promise},{provider:'b'});await tick();
 const retry=pool.request(id=>{sent.push(id);return id},{avoidProviders:['p'],accepts:id=>id!=='simple'});await tick();assert.deepEqual(sent,['b']);
 gate.resolve();assert.equal(await retry,'b');await busy;
 assert.equal(await pool.request(id=>id,{avoidProviders:['p'],accepts:id=>id==='p'}),'p');
 assert.equal(await pool.request(id=>id,{provider:'p',avoidProviders:['p']}),'p');
 await assert.rejects(pool.request(()=>assert.fail('不兼容不请求'),{accepts:()=>false}),e=>e.code==='no_provider');pool.close();
});
test('真实批改尊重账号并发设置，默认3组，保留每题强度和用量',async()=>{
 for(const [setting,expected] of [[1,1],[8,6],[undefined,3]]){
  const qs=Array.from({length:6},(_,i)=>question(String(i+1),i+1,{effort:i%5})),c=browser(qs),sent=[];let active=0,peak=0;
  c.setting=setting;vm.runInContext('me={prefs:{concurrency:setting}}',c);
  c.aiStream=async(p,o)=>{const q=qs.find(q=>q.id===targets(p)[0].id);active++;peak=Math.max(peak,active);sent.push({q,o});await tick();active--;o.onUsage({total_tokens:10});return reply(p,qs)};
  await vm.runInContext('examRun(exam.questions)',c);
  assert.equal(peak,expected);assert.equal(sent.length,6);assert.ok(sent.every(({q,o})=>q.effort===o.effort));assert.ok(qs.every(q=>q.status==='done'));
  assert.equal(vm.runInContext('exam.gradeRuns.length',c),6);assert.equal(vm.runInContext('exam.gradeRuns.reduce((n,r)=>n+r.usage.total,0)',c),60);
  assert.equal(c.collected.length,6);assert.equal(vm.runInContext('examGradePool',c),null);assert.match(vm.runInContext('exam.message',c),/批改完成/);
 }
});
test('组间乱序返回即时保存到对应题，其他组继续运行且最终报告顺序不变',async()=>{
 const qs=[question('1',1),question('2',2),question('3',3)],c=browser(qs),gate=deferred(),sent=[],saved=[],messages=[];
 vm.runInContext('me={prefs:{concurrency:2}}',c);c.examPersistSoon=()=>saved.push(qs.filter(q=>q.status==='done').map(q=>q.id));const status=c.examStatus;c.examStatus=(s,bad)=>{messages.push(s);status(s,bad)};
 c.aiStream=async(p,o)=>{const no=targets(p)[0].id;sent.push(no);if(no==='1')await gate.promise;return {questions:[answer(qs.find(q=>q.id===no),{student_answer:'作答'+no})]}};
 const run=vm.runInContext('examRun(exam.questions)',c);await tick();
 assert.deepEqual(sent,['1','2','3']);assert.equal(qs[0].status,'running');assert.equal(qs[1].status,'done');assert.equal(qs[2].status,'done');assert.ok(saved.some(ids=>ids.includes('2')&&!ids.includes('1')));assert.equal(vm.runInContext('exam.busy',c),true);
 gate.resolve();await run;assert.deepEqual(qs.map(q=>q.result.student_answer),['作答1','作答2','作答3']);assert.deepEqual(qs.map(q=>q.id),['1','2','3']);assert.equal(vm.runInContext('exam.view',c),'report');assert.ok(messages.some(m=>/正在处理 2 组/.test(m)));
});
test('并行中单组格式错误只自动补一次，手动重试仍保留其他已完成结果',async()=>{
 const qs=Array.from({length:5},(_,i)=>question(String(i+1),i+1)),c=browser(qs),sent=[];
 c.aiStream=async(p,o)=>{const no=targets(p)[0].id;sent.push(no);await tick();if(no==='2')throw {code:'invalid_json',message:'返回不完整'};return reply(p,qs)};
 await vm.runInContext('examRun(exam.questions)',c);assert.equal(sent.length,6);assert.equal(sent.filter(id=>id==='2').length,2);assert.equal(qs[1].status,'error');assert.match(vm.runInContext('exam.message',c),/未批成/);assert.ok(qs.filter(q=>q.id!=='2').every(q=>q.status==='done'));
 const originals=qs.map(q=>q.result);c.aiStream=async(p,o)=>{sent.push(targets(p)[0].id);return reply(p,qs)};
 await vm.runInContext('examRun(exam.questions.filter(q=>q.status!=="done"))',c);assert.equal(sent.length,7);assert.ok(qs.every(q=>q.status==='done'));for(const i of [0,2,3,4])assert.equal(qs[i].result,originals[i]);
});
test('并行停止会取消在途请求，不派发后续组，保留已完成结果并可继续',async()=>{
 const qs=Array.from({length:6},(_,i)=>question(String(i+1),i+1)),c=browser(qs),sent=[];vm.runInContext('me={prefs:{concurrency:2}}',c);
 c.aiStream=async(p,o)=>{const no=targets(p)[0].id;sent.push(no);if(no==='1')return reply(p,qs);return await new Promise((resolve,reject)=>o.signal.addEventListener('abort',()=>reject({code:'cancelled'}),{once:true}))};
 const running=vm.runInContext('examRun(exam.questions)',c);await tick();assert.equal(qs[0].status,'done');assert.deepEqual(sent,['1','2','3']);
 vm.runInContext('exam.controller.abort()',c);await running;
 assert.deepEqual(sent,['1','2','3']);assert.ok(qs.slice(1).every(q=>q.status==='queued'&&!q.error));assert.equal(qs[0].status,'done');assert.equal(vm.runInContext('exam.busy',c),false);assert.equal(vm.runInContext('exam.controller',c),null);assert.match(vm.runInContext('exam.message',c),/已停止/);
 const first=qs[0].result;c.aiStream=async(p,o)=>{sent.push(targets(p)[0].id);return reply(p,qs)};await vm.runInContext('examRun(exam.questions.filter(q=>q.status!=="done"))',c);assert.ok(qs.every(q=>q.status==='done'));assert.equal(qs[0].result,first);
});
test('两接口分担批改，手写复核沿用原接口，强度、输出上限和用量对应',async()=>{
 const qs=Array.from({length:5},(_,i)=>question(String(i+1),i+1,{effort:i%4+1})),c=browser(qs),sent=[];let active=0,peak=0;
 c.testProviders=[{id:'p',name:'甲接口',vision:true,think_kind:'deepseek',max_tokens:5000},{id:'b',name:'乙接口',vision:true,think_kind:'deepseek',max_tokens:6000}];c.provById=id=>c.testProviders.find(p=>p.id===id);
 vm.runInContext('providers=testProviders;exam.gradeProviderIds=["p","b"]',c);
 vm.runInContext('me={prefs:{concurrency:2}}',c);
 c.HandwritingReview={verify:o=>H.verify({...o,makeCrop:async()=> 'closeup'})};
 c.aiStream=async(p,o)=>{
  active++;peak=Math.max(peak,active);await tick();active--;let no;o.onUsage({total_tokens:o.provider==='p'?10:20});
  if(o.purpose==='handwriting'){
   no=p.match(/第 ([^ ]+) 题/)[1];assert.ok(!p.includes('x=3'));sent.push([no,o.purpose,o.effort,o.provider,o.maxTokens]);return {no,student_answer:'x=3',legibility:'clear',ambiguities:[],answer_box:[100,250,800,500]};
  }
  if(o.purpose==='regrade'){
   // 从上下文最后一张原页确认重批对象，不依赖提示文案。
   no=o.images.filter(x=>/^page\d+$/.test(x)).at(-1).slice(4);
   sent.push([no,o.purpose,o.effort,o.provider,o.maxTokens]);return {questions:[answer(qs.find(q=>q.id===no),{student_answer:'x=3',correct_answer:'x=3'})]};
  }
  no=targets(p)[0].id;sent.push([no,'base',o.effort,o.provider,o.maxTokens]);return {questions:[answer(qs.find(q=>q.id===no),{student_answer:'x=2',correct_answer:'x=3',verdict:'wrong'})]};
 };
 await vm.runInContext('examRun(exam.questions)',c);assert.equal(peak,2);assert.equal(sent.length,15);assert.ok(qs.every(q=>q.status==='done'&&q.result.verdict==='correct'&&q.result.reading_review.status==='corrected'));
 assert.deepEqual(new Set(sent.map(s=>s[3])),new Set(['p','b']));
 for(const q of qs){const rows=sent.filter(s=>s[0]===q.no),base=rows.find(s=>s[1]==='base'),read=rows.find(s=>s[1]==='handwriting'),redo=rows.find(s=>s[1]==='regrade');assert.equal(base[2],q.effort);assert.equal(redo[2],q.effort);assert.ok(rows.every(s=>s[3]===base[3]));assert.equal(q.result.provider_id,base[3]);assert.equal(base[4],base[3]==='p'?5000:6000);assert.equal(redo[4],base[4]);assert.equal(read[4],2048)}
 assert.ok(json(vm.runInContext('exam.gradeRuns',c)).every(r=>r.providerName===(r.provider==='p'?'甲接口':'乙接口')&&r.usage.total===(r.provider==='p'?10:20)));
 assert.equal(vm.runInContext('exam.gradeRuns.length',c),15);
});
test('错题同步依次执行，失败只影响该题同步提示，不覆盖其他结果',async()=>{
 const qs=Array.from({length:4},(_,i)=>question(String(i+1),i+1)),c=browser(qs),seen=[];let syncing=0,peak=0;
 c.aiStream=async(p)=>reply(p,qs);
 c.examSyncBook=async q=>{syncing++;peak=Math.max(peak,syncing);await tick();syncing--;seen.push(q.id);if(q.id==='2')throw Error('模拟入库失败')};
 await vm.runInContext('examRun(exam.questions)',c);assert.equal(peak,1);assert.equal(seen.length,4);assert.equal(new Set(seen).size,4);assert.ok(qs.every(q=>q.status==='done'));assert.match(qs[1].bookError,/入库失败/);assert.ok(qs.filter(q=>q.id!=='2').every(q=>!q.bookError));
});
test('批改请求池在429后只降低后续并发，不自动重试；取消排队不调用模型',async()=>{
 const ctl=new AbortController(),changes=[],gates=[],sent=[],pool=B.createPool({limit:4,signal:ctl.signal,onChange:s=>changes.push(s)});
 const pending=Array.from({length:7},(_,i)=>pool.request(()=>{sent.push(i);const gate=deferred();gates[i]=gate;return gate.promise}));
 const settled=Promise.allSettled(pending);await tick();assert.deepEqual(sent,[0,1,2,3]);gates[0].reject({status:429});await tick();assert.equal(pool.limit,2);assert.deepEqual(sent,[0,1,2,3]);
 gates[1].resolve();await tick();assert.equal(sent.length,4);gates[2].resolve();await tick();assert.deepEqual(sent,[0,1,2,3,4]);
 ctl.abort();gates[3].resolve();gates[4].resolve();const result=await settled;assert.equal(result[5].reason.code,'cancelled');assert.equal(result[6].reason.code,'cancelled');assert.equal(sent.length,5);assert.equal(changes.at(-1).pending,0);pool.close();
 await assert.rejects(pool.request(()=>assert.fail('已关闭不可请求')),e=>e.code==='cancelled');
});
test('实际限流降低后续并发，停止时排队组不计作请求，下次批改恢复账号设置',async()=>{
 const qs=Array.from({length:6},(_,i)=>question(String(i+1),i+1)),c=browser(qs),sent=[],gates=new Map(),messages=[];
 vm.runInContext('me={prefs:{concurrency:3}}',c);const status=c.examStatus;c.examStatus=(m,bad)=>{messages.push(m);status(m,bad)};
 c.aiStream=async(p,o)=>{const no=targets(p)[0].id;sent.push(no);const gate=deferred();gates.set(no,gate);await gate.promise;return reply(p,qs)};
 const run=vm.runInContext('examRun(exam.questions)',c);await tick();assert.deepEqual(sent,['1','2','3']);gates.get('1').reject({status:429,message:'请求太频繁或额度不足'});await tick();
 assert.deepEqual(sent,['1','2','3']);assert.equal(vm.runInContext('examGradePool.limit',c),1);assert.equal(vm.runInContext('exam.gradeRuns[0].rateLimited',c),true);assert.ok(messages.some(m=>m.includes('接口已降速')));
 gates.get('2').resolve();await tick();assert.equal(qs[1].status,'done');assert.equal(sent.length,3);
 vm.runInContext('exam.controller.abort()',c);gates.get('3').resolve();await run;
 assert.equal(sent.length,3);assert.equal(vm.runInContext('exam.gradeRuns.length',c),3);assert.equal(qs[0].status,'error');assert.ok(qs.slice(2).every(q=>q.status==='queued'));assert.equal(vm.runInContext('me.prefs.concurrency',c),3);
 const first=qs[1].result;let active=0,peak=0;c.aiStream=async(p,o)=>{active++;peak=Math.max(peak,active);await tick();active--;return reply(p,qs)};
 await vm.runInContext('examRun(exam.questions.filter(q=>q.status!=="done"))',c);assert.equal(peak,3);assert.equal(qs[1].result,first);assert.ok(qs.every(q=>q.status==='done'));
});
test('40组上限仍约束更高配置，停止后不发第41组且保留未完成题',async()=>{
 const qs=Array.from({length:44},(_,i)=>question(String(i+1),1)),c=browser(qs,{fast:true}),gate=deferred();let sent=0;
 vm.runInContext('me={prefs:{concurrency:100}}',c);assert.equal(B.concurrency(100),40);
 c.aiStream=async(p)=>{sent++;await gate.promise;return reply(p,qs)};
 const run=vm.runInContext('examRun(exam.questions)',c);await tick();assert.equal(sent,40);vm.runInContext('exam.controller.abort()',c);gate.resolve();await run;
 assert.equal(sent,40);assert.ok(qs.every(q=>q.status==='queued'&&!q.result));assert.equal(vm.runInContext('exam.gradeRuns.length',c),40);
});
test('点击批改立即反馈；连接或请求池启动失败可恢复，连接期间停止不调用模型',async()=>{
 for(const kind of ['channel','pool','stop']){
  const qs=Array.from({length:26},(_,i)=>question(String(i+1),1,{effort:3})),c=browser(qs),gate=deferred(),messages=[],renders=[];
  vm.runInContext('exam.gradeConcurrency=26',c);
  const status=c.examStatus;c.examStatus=(m,bad)=>{messages.push(m);status(m,bad)};
  c.renderExam=()=>renders.push(vm.runInContext('({busy:exam.busy,html:examStatusHtml("examGradeStatus"),stoppable:!!exam.controller})',c));
  c.aiOpenChannel=async({signal})=>{await Promise.race([gate.promise,new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject({code:'cancelled'}),{once:true}))]);throw {message:'请重启本地服务'}};
  if(kind==='pool')c.ExamGrade={...B,createPool(){throw Error('请求池启动失败')}};
  c.aiStream=()=>assert.fail('启动失败或停止不能请求模型');
  const click=action=>c.listeners.click({target:{closest:()=>({dataset:{examAction:action}})}});
  const run=click('grade');
  assert.ok(renders.some(r=>r.busy&&r.stoppable&&r.html.includes('正在启动')));
  if(kind==='stop')await click('stop');else gate.resolve();
  await run;
  assert.ok(qs.every(q=>q.status==='queued'&&!q.result));assert.equal(vm.runInContext('exam.gradeRuns.length',c),0);
  assert.equal(vm.runInContext('exam.busy',c),false);assert.equal(vm.runInContext('exam.controller',c),null);assert.equal(vm.runInContext('examGradePool',c),null);assert.equal(vm.runInContext('examGradeTransport',c),null);
  const html=vm.runInContext('examStatusHtml("examGradeStatus")',c);
  assert.match(html,kind==='stop'?/已停止/:kind==='pool'?/请求池启动失败/:/重启/);
  assert.equal(html.includes('status err'),kind!=='stop');
  assert.equal(renders.at(-1).busy,false);
 }
});
test('并发选择可直接选40，优先于账号设置，无效值回退且忙时不能更改',async()=>{
 const c=browser([question('1')]);vm.runInContext('me={prefs:{concurrency:2}}',c);
 assert.equal(vm.runInContext('examGradeConcurrency()',c),2);assert.match(vm.runInContext('examGradeConcurrencyHtml()',c),/自动（2 组）/);
 await c.listeners.change({target:{id:'examGradeConcurrency',value:'40'}});assert.equal(vm.runInContext('examGradeConcurrency()',c),40);assert.match(vm.runInContext('examGradeConcurrencyHtml()',c),/value="40" selected/);
 vm.runInContext('exam.busy=true',c);await c.listeners.change({target:{id:'examGradeConcurrency',value:'1'}});assert.equal(vm.runInContext('examGradeConcurrency()',c),40);assert.match(vm.runInContext('examGradeConcurrencyHtml()',c),/disabled/);
 vm.runInContext('exam.busy=false',c);for(const value of ['','41','-1','2.5','no']){await c.listeners.change({target:{id:'examGradeConcurrency',value}});assert.equal(vm.runInContext('examGradeConcurrency()',c),2)}
 assert.equal(vm.runInContext('me.prefs.concurrency',c),2);
 vm.runInContext('exam.gradeRuns=[{kind:"single",questions:["1"],providerName:"甲接口",effort:3,seconds:2,success:false,rateLimited:true,usage:null}]',c);
 const usage=vm.runInContext('examGradeUsageHtml()',c);assert.match(usage,/甲接口/);assert.match(usage,/接口限流/);assert.match(usage,/服务商未返回用量/);
});
test('26组跨接口分配，限流只压低相应接口，其他接口继续且失败题不重发',async()=>{
 const qs=Array.from({length:30},(_,i)=>question(String(i+1),1,{effort:3})),c=browser(qs),gates=new Map(),sent=[];let auto=false;
 c.testProviders=[{id:'p',name:'甲接口',vision:true,think_kind:'deepseek'},{id:'b',name:'乙接口',vision:true,think_kind:'deepseek'}];c.provById=id=>c.testProviders.find(p=>p.id===id);
 vm.runInContext('providers=testProviders;exam.gradeProviderIds=["p","b"];exam.gradeConcurrency=26',c);
 c.aiStream=async(p,o)=>{const id=targets(p)[0].id;sent.push({id,provider:o.provider});if(auto)await tick();else{const gate=deferred();gates.set(id,gate);await gate.promise}return reply(p,qs)};
 const run=vm.runInContext('examRun(exam.questions)',c);await tick();assert.equal(sent.length,26);assert.equal(sent.filter(x=>x.provider==='p').length,13);assert.equal(sent.filter(x=>x.provider==='b').length,13);
 const limited=sent.filter(x=>x.provider==='p').slice(0,2);for(const x of limited)gates.get(x.id).reject({status:429,message:'请求太频繁或额度不足'});
 await tick();const states=json(vm.runInContext('examGradePool.providers',c));assert.equal(states.find(p=>p.id==='p').limit,6);assert.equal(states.find(p=>p.id==='b').limit,26);assert.equal(vm.runInContext('examGradePool.limit',c),26);
 assert.equal(sent.length,28);assert.ok(sent.slice(26).every(x=>x.provider==='b'));
 auto=true;for(const gate of gates.values())gate.resolve();await run;
 assert.equal(sent.length,30);assert.equal(new Set(sent.map(x=>x.id)).size,30);assert.equal(qs.filter(q=>q.status==='done').length,28);assert.ok(limited.every(x=>qs.find(q=>q.id===x.id).status==='error'));assert.equal(c.collected.length,28);
});
test('混用不同能力的接口时保留思考强度，空选择阻止请求，可恢复跟随当前模型',async()=>{
 const qs=[question('1',1,{effort:0}),question('2',2,{effort:3})],c=browser(qs),sent=[];
 c.testProviders=[{id:'p',name:'普通接口',vision:true,think_kind:'none'},{id:'b',name:'推理接口',vision:true,think_kind:'deepseek'}];c.provById=id=>c.testProviders.find(p=>p.id===id);
 vm.runInContext('providers=testProviders;exam.gradeProviderIds=["p","b"];examStatus=m=>{exam.message=m}',c);c.aiStream=async(p,o)=>{sent.push({id:targets(p)[0].id,provider:o.provider,effort:o.effort});return reply(p,qs)};
 await vm.runInContext('examRun(exam.questions)',c);assert.deepEqual(sent,[{id:'1',provider:'p',effort:0},{id:'2',provider:'b',effort:3}]);
 vm.runInContext('exam.gradeProviderIds=[]',c);await vm.runInContext('examRun(exam.questions)',c);assert.equal(sent.length,2);assert.match(vm.runInContext('exam.message',c),/至少勾选/);
 await c.listeners.click({target:{closest:selector=>selector==='[data-exam-action]'?{dataset:{examAction:'providers-default'}}:null}});
 assert.equal(vm.runInContext('exam.gradeProviderIds',c),null);assert.equal(vm.runInContext('examGradeProviders()[0].id',c),'p');
});

test('触顶后静默单题补试，优先用输出空间较大的兼容接口；仍失败可续批',async()=>{
 const old={verdict:'correct',correct_answer:'2'};
 const qs=[question('1',1,{status:'done',result:old}),question('2'),question('3'),question('4',2)];
 const c=browser(qs),sent=[];
 c.ExamReading=require('../public/js/exam-reading.js');
 c.graphChoiceHtml=()=>'';
 c.testProviders=[{id:'p',vision:true,think_kind:'deepseek',max_tokens:5000},{id:'b',vision:true,think_kind:'deepseek',max_tokens:32768}];
 c.provById=id=>c.testProviders.find(p=>p.id===id);
 vm.runInContext('providers=testProviders;exam.gradeProviderIds=["p","b"]',c);
 const read=p=>JSON.parse(p.match(/目标：([^\n]+)/)[1]).map(t=>({
  id:t.id,no:t.no,student_answer:'2',legibility:'clear',source:'student_work',ambiguities:[],
  answer_page:qs.find(q=>q.id===t.id).regions[0].page,answer_box:[100,200,900,600]
 }));
 const error='本次输出达到长度上限，结果可能不完整';
 let manual=false;
 c.aiStream=async(p,o)=>{
  const reading=o.purpose==='answer-reading',rows=reading?read(p):targets(p),ids=rows.map(t=>t.id);
  const retry=!!o.automaticRetry;
  sent.push({ids,reading,retry,provider:o.provider,limit:o.maxTokens,effort:o.effort});
  if(retry)assert.ok(ids.every(id=>!qs.find(q=>q.id===id).error));
  if(reading)return {answers:rows};
  if(!manual&&ids.includes('1'))throw Error(error);
  return {questions:rows.map(t=>answer(qs.find(q=>q.id===t.id),{uses_verified_answer:true}))};
 };
 await vm.runInContext('examRun(exam.questions)',c);
 const first=sent.filter(s=>!s.retry&&!s.reading).find(s=>s.ids.includes('1'));
 assert.deepEqual(first.ids,['1','2','3']);assert.equal(first.provider,'p');assert.equal(first.limit,5000);
 const retries=sent.filter(s=>s.retry&&!s.reading);
 assert.deepEqual(retries.map(s=>s.ids),[['1'],['2'],['3']]);
 assert.ok(retries.every(s=>s.provider==='b'&&s.limit>first.limit&&s.effort===1));
 assert.equal(sent.filter(s=>s.retry&&s.reading).length,0);
 assert.equal(qs[0].result,old);assert.equal(qs[0].output_retry_limit,32768);assert.equal(qs[0].error,error);
 assert.ok(qs.slice(1).every(q=>q.status==='done'&&!q.error));
 const done=qs[3].result;assert.equal(sent.filter(s=>s.ids.includes('4')).length,2);
 assert.match(vm.runInContext('examGradeUsageHtml()',c),/服务商未返回用量/);
 assert.match(vm.runInContext('examQuestionHtml(exam.questions[0],0,[])',c),/<summary>本次未完成，显示上次结果<\/summary><p>本次输出达到长度上限/);
 manual=true;
 await vm.runInContext('examRun([exam.questions[0]])',c);
 assert.equal(sent.at(-1).limit,32768);assert.equal(qs[3].result,done);
 assert.ok(qs.every(q=>q.status==='done'&&!q.output_retry_limit&&!q.error));
});
