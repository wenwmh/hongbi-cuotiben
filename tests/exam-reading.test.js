"use strict";
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const R=require('../public/js/exam-reading.js'),B=require('../public/js/exam-grade.js'),E=require('../public/js/exam-core.js'),H=require('../public/js/handwriting.js'),Q=require('../public/js/grading-quality.js');
const pages=[{n:1,w:1000,h:1400,blob:'student-page-1'},{n:2,w:1000,h:1400,blob:'student-page-2'}];
const question=no=>({id:'q'+no,no,section:'填空题',group:'',question:'PRIVATE_QUESTION',stem:'PRIVATE_STEM',effort:1,regions:[{page:1,box:[.1,.2,.9,.7]}],status:'queued',result:null});
const reading=(q,extra={})=>({id:q.id,no:q.no,student_answer:'x=2',legibility:'clear',source:'student_work',ambiguities:[],answer_page:1,answer_box:[200,400,600,500],whole_area_checked:false,checked_pages:[],...extra});
const blank=q=>reading(q,{student_answer:'',legibility:'blank',source:'blank',answer_box:null,whole_area_checked:true,checked_pages:[1]});
const answer=(q,extra={})=>({id:q.id,no:q.no,question:'题目',student_answer:'x=2',correct_answer:'x=2',verdict:'correct',...extra});
const job=qs=>({questions:qs,pages,effort:1});
const json=x=>JSON.parse(JSON.stringify(x));
function browser(qs){
 const c=vm.createContext({window:{addEventListener(){}},document:{querySelector:()=>({addEventListener(){}})},URL,AbortController,setTimeout,clearTimeout,setInterval,clearInterval,console,
  ExamReading:R,ExamGrade:B,ExamCore:E,ExamScan:require('../public/js/exam-scan.js'),ExamReport:require('../public/js/exam-report.js'),HandwritingReview:H,graphOptionRegions:Q.graphOptionRegions,graphChoiceHtml:()=>'',
  GRADING_READ_RULES:'读题规则',MATH_RULE:'数学规则',LEVEL_RULE:()=>'',provFor:()=> 'p',provById:id=>({id,vision:true,think_kind:'deepseek',name:'测试接口'}),testPages:pages,testQuestions:qs,collected:[]});
 for(const file of ['core','exam'])vm.runInContext(fs.readFileSync(path.join(__dirname,'../public/js',file+'.js'),'utf8'),c);
 vm.runInContext('renderExam=()=>{};examPersistSoon=()=>{};examCrop=async()=>"student-closeup";examSyncBook=async q=>{if(ExamCore.canCollect(q))collected.push(q.id)};Object.assign(exam,{owner:"teacher",pages:testPages,questions:testQuestions,key:"TEACHER_STANDARD"})',c);
 return c;
}
test('独立读卷不泄露题干转写、学生答案或教师答案，缺失、串题与不完整空白证据均拦截',()=>{
 const q=question('15'),j=job([q]),p=R.prompt(j);
 for(const secret of ['PRIVATE_QUESTION','PRIVATE_STEM','TEACHER_STANDARD'])assert.ok(!p.includes(secret));
 assert.match(p,/不解题/);assert.match(p,/图中的数字/);assert.match(p,/不能认定空白/);
 assert.equal(R.parse(j,{answers:[reading(q)]}).get(q.id).issue,'');
 const cross={...q,regions:[...q.regions,{page:2,box:[.1,.1,.9,.8]}]};
 const invalid=[[],[reading(q),reading(q)],[reading(q,{no:'16'})],[reading(q,{answer_page:2})],[reading(q,{answer_box:null})],[reading(q,{source:'printed'})],[reading(q,{ambiguities:['正负号不清']})],[blank(q)]];
 for(let i=0;i<invalid.length;i++)assert.ok(R.parse(job([i===7?cross:q]),{answers:invalid[i]}).get(q.id).issue);
 assert.equal(R.parse(job([cross]),{answers:[{...blank(cross),checked_pages:[1,2]}]}).get(q.id).issue,'');
});
test('空白被补成答案、两次作答不一致或正确但无作答时待核对；确认空白和真实正确可采用',()=>{
 const q=question('15'),j=job([q]),get=x=>R.parse(j,{answers:[x]}).get(q.id);
 const cases=[
  [answer(q,{student_answer:'m>9',correct_answer:'m>9'}),blank(q),'review'],
  [answer(q,{student_answer:'x=-2'}),reading(q),'review'],
  [answer(q,{student_answer:''}),reading(q),'review'],
  [answer(q,{student_answer:'',verdict:'blank'}),blank(q),'blank'],
  [answer(q,{student_answer:'$x = 2$'}),reading(q),'correct'],
  [answer(q,{verdict:'wrong',correct_answer:'x=-2'}),reading(q),'wrong']
 ];
 for(const [raw,read,expected] of cases){
  const result=R.guard(q,raw,get(read));assert.equal(E.applyResult(q,result).verdict,expected);
  if(expected==='review'){assert.equal(result.student_answer,'');assert.equal(E.canCollect({...q,status:'done',result}),false);assert.equal(E.markFor({...q,status:'done',result},pages[0]).color,'#b97613')}
 }
 assert.equal(H.shouldReview(R.guard(q,answer(q,{verdict:'wrong',correct_answer:'x=-2'}),get(reading(q)))),false);
});
test('实际试卷流程先合并盲读再按原强度批改；冲突不打勾、不入库，含糊题不解题，用量分开记录',async()=>{
 const qs=['14','15','16','17'].map(question),c=browser(qs),sent=[];
 c.aiStream=async(p,o)=>{
  sent.push({p,o});o.onUsage({prompt_tokens:10,completion_tokens:10,total_tokens:20});
  if(o.purpose==='answer-reading'){
   const ids=JSON.parse(p.match(/目标：([^\n]+)/)[1]).map(x=>x.id);
   if(sent.length===2)assert.deepEqual(ids,[qs[0].id,qs[1].id,qs[3].id]);
   return {answers:[blank(qs[0]),blank(qs[1]),reading(qs[2]),reading(qs[3],{legibility:'not_found',source:'uncertain',student_answer:'',answer_box:null})]};
  }
  const targets=JSON.parse(p.match(/目标清单[^：]*：([^\n]+)/)[1]);assert.deepEqual(targets.map(x=>x.id),qs.slice(0,3).map(q=>q.id));
  return {questions:[answer(qs[2]),answer(qs[1],{student_answer:'',correct_answer:'m>9',verdict:'blank'}),answer(qs[0],{student_answer:'2',correct_answer:'2'})]};
 };
 await vm.runInContext('examRun(exam.questions)',c);
 assert.deepEqual(sent.map(s=>s.o.effort),[0,0,1]);assert.ok(sent.every(s=>s.o.provider===sent[0].o.provider));
 assert.ok(sent.slice(0,2).every(s=>!s.p.includes('TEACHER_STANDARD')));assert.ok(sent[2].p.includes('TEACHER_STANDARD'));
 assert.deepEqual(json(sent[0].o.images),[pages[0].blob]);assert.deepEqual(json(sent[1].o.images),[pages[0].blob,'student-closeup']);
 assert.deepEqual(qs.map(q=>q.result.verdict),['review','blank','correct','review']);assert.ok(qs.every(q=>q.status==='done'));
 assert.equal(qs[0].result.reading_review.first_answer,'2');assert.equal(qs[0].result.student_answer,'');assert.equal(qs[1].result.reading_review.status,'confirmed_blank');
 assert.deepEqual(json(c.collected),[qs[1].id]);assert.deepEqual(json(vm.runInContext('exam.gradeRuns.map(r=>[r.kind,r.usage.total])',c)),[['reading',20],['reading-supplement',20],['batch',20]]);
 const card=vm.runInContext('examQuestionHtml(exam.questions[0],0,[])',c);assert.match(card,/待核对/);assert.match(card,/查看作答读取记录/);assert.match(vm.runInContext('examGradeUsageHtml()',c),/局部作答复核/);
});
test('局部补读保留页边和横线作答，判分沿用已核实的笔迹，只有真实冲突才拦截',async()=>{
 const [fillA,fillB,calc,angle,margin,conflict]=['16(1)','16(2)','17','20(2)','24(3)','24(2)'].map(question);
 const subjects=[fillA,fillB,calc,angle,margin,conflict];
 const expected=['(1+√5)/2','((1+√5)/2,-1)','√3+9','72°','y=-4/x','x=2'];
 for(const [i,q] of subjects.entries())q.regions=[{page:1,box:[.1,.2+i*.02,.65,.4+i*.02]}];
 const c=browser(subjects),calls=[];const cropBoxes=[];
 c.examCrop=async (page,box)=>{cropBoxes.push([page.n,...box]);return 'page-band'};
 c.aiStream=async(p,o)=>{
  calls.push({p,o});
  if(calls.length===1)return {answers:[...subjects.slice(0,3).map((q,i)=>reading(q,{student_answer:expected[i],answer_box:null})),blank(angle),blank(margin),reading(conflict)]};
  if(calls.length===2){
   assert.deepEqual(JSON.parse(p.match(/目标：([^\n]+)/)[1]).map(t=>t.no),subjects.slice(0,5).map(q=>q.no));
   assert.ok(!p.includes('TEACHER_STANDARD')&&!p.includes(expected[4]));assert.match(p,/题干横线.*页边算式/);
   return {answers:subjects.slice(0,5).map((q,i)=>reading(q,{student_answer:expected[i],answer_box:i===4?[750,350,960,440]:[200,300,400,400]}))};
  }
  assert.deepEqual(JSON.parse(p.match(/已核实作答[^：]*：([^\n]+?)。按/)[1]).map(t=>t.student_answer),expected);
  return {questions:subjects.map((q,i)=>answer(q,{student_answer:undefined,uses_verified_answer:i!==5,verdict:i===4?'partial':'correct'}))};
 };
 await vm.runInContext('examRun(exam.questions)',c);
 assert.deepEqual(calls.map(x=>x.o.effort),[0,0,1]);
 const [[page,left,top,right,bottom]]=cropBoxes;
 assert.equal(page,1);assert.equal(left,0);assert.equal(right,1);assert.ok(top<.2&&bottom>.48);
 assert.deepEqual(subjects.map(q=>q.result.verdict),['correct','correct','correct','correct','partial','review']);
 assert.deepEqual(subjects.slice(0,5).map(q=>q.result.student_answer),expected.slice(0,5));
 assert.equal(margin.regions[0].box[2],.96);assert.equal(conflict.result.student_answer,'');
});
test('读卷失败不继续付费、不自动重试，停止保留旧结果；组件缺失时禁止跳过检查',async()=>{
 for(const mode of ['network','cancel','missing']){
  const q=question('15');q.result=answer(q);q.status='done';const old=q.result,c=browser([q]);let calls=0;
  if(mode==='missing')c.ExamReading=undefined;
  c.aiStream=async()=>{calls++;if(mode==='cancel'){vm.runInContext('exam.controller.abort()',c);throw {code:'cancelled'}}throw Error('读卷连接失败')};
  await vm.runInContext('examRun(exam.questions)',c);assert.equal(calls,mode==='missing'?0:1);assert.equal(q.result,old);assert.equal(q.status,'done');assert.equal(c.collected.length,0);
 }
});
test('手动重新识别可确认跨页空白；漏查一页或批改补出答案仍待核对',async()=>{
 for(const mode of ['blank','missing-page','conflict','stopped','failed']){
  const q=question('20(2)');q.regions.push({page:2,box:[.1,.1,.9,.7]});q.status='done';
  q.result=answer(q,{verdict:'review',student_answer:'OLD_ANSWER',correct_answer:'OLD_STANDARD',reading_review:{status:'conflict'}});
  const c=browser([q]),sent=[],old=q.result;
  c.aiStream=async(p,o)=>{
   sent.push({p,o});
   if(o.purpose==='answer-reading'){
    if(sent.length===2&&mode==='stopped'){vm.runInContext('exam.controller.abort()',c);throw {code:'cancelled'}}
    if(sent.length===2&&mode==='failed')throw Error('局部读取断开');
    return {answers:[{...blank(q),checked_pages:sent.length===1&&mode==='missing-page'?[1]:[1,2]}]};
   }
   return {questions:[answer(q,{student_answer:mode==='conflict'?'6':'',correct_answer:'6',verdict:mode==='conflict'?'correct':'blank'})]};
  };
  await vm.runInContext('examReread(exam.questions[0])',c);
  assert.equal(sent.length,['missing-page','stopped','failed'].includes(mode)?2:3);
  assert.ok(!sent[0].p.includes('OLD_ANSWER')&&!sent[0].p.includes('OLD_STANDARD')&&!sent[0].p.includes('TEACHER_STANDARD'));
  assert.deepEqual(json(sent[0].o.images),[pages[0].blob,pages[1].blob,'student-closeup','student-closeup']);
  if(['stopped','failed'].includes(mode))assert.equal(q.result,old);
  else{
   assert.equal(q.result.student_answer,'');assert.equal(q.result.verdict,mode==='blank'?'blank':'review');
   assert.equal(q.result.reading_review.status,mode==='blank'?'confirmed_blank':mode==='conflict'?'conflict':'uncertain');
  }
  assert.equal(old.verdict,'review');assert.equal(q.status,'done');assert.equal(vm.runInContext('exam.busy',c),false);
  assert.deepEqual(json(c.collected),mode==='blank'?[q.id]:[]);
 }
});
test('全组含糊时不发解题请求；乱序和同号不同题组按id归属；取消不会继续批改',async()=>{
 const a=question('15'),b={...question('15'),id:'second',section:'另一题组'},j=job([a,b]);let grades=0;
 const rows=await R.run(j,{read:async()=>({answers:[reading(b,{student_answer:'b'}),reading(a,{student_answer:'a'})]}),grade:async()=>{grades++;return {questions:[answer(b,{student_answer:'b',correct_answer:'b'}),answer(a,{student_answer:'a',correct_answer:'a'})]}}});
 assert.deepEqual(rows.map(e=>e.raw.student_answer),['a','b']);assert.equal(grades,1);
 const pending=await R.run(j,{read:async()=>({answers:[]}),grade:()=>assert.fail('未读清不能解题')});assert.ok(pending.every(e=>e.raw.verdict==='review'));
 const ctl=new AbortController();await assert.rejects(R.run(j,{signal:ctl.signal,read:async()=>{ctl.abort();return {answers:[reading(a)]}},grade:()=>assert.fail('停止后不能请求')}),e=>e.code==='cancelled');
 // 读作答虽关闭思考，仍应选能承接后续高强度批改的接口，避免固定到不支持的接口。
 const q={...question('18'),effort:3},c=browser([q]),sent=[];
 c.testProviders=[{id:'simple',vision:true,think_kind:'none'},{id:'deep',vision:true,think_kind:'deepseek'}];c.provById=id=>c.testProviders.find(p=>p.id===id);
 vm.runInContext('providers=testProviders;exam.gradeProviderIds=["simple","deep"]',c);
 c.aiStream=async(p,o)=>{sent.push([o.provider,o.effort]);return o.purpose==='answer-reading'?{answers:[reading(q)]}:{questions:[answer(q)]}};
 await vm.runInContext('examRun(exam.questions)',c);assert.deepEqual(sent,[['deep',0],['deep',3]]);assert.equal(q.result.verdict,'correct');
});
test('旧草稿18和20(1)断线后手动逐题改用已选兼容接口，保留35题和原强度；再次断线不自动付费',async()=>{
 const errors=['连不上 AI 接口（UND_ERR_INFO），请检查接口地址和网络','AI 接口连接中断（ERR_HTTP2_STREAM_ERROR），本次未完成；请稍后手动重试失败题。'];
 const done=Array.from({length:35},(_,i)=>({...question('done'+i),status:'done',result:{verdict:'correct',manual_score:{max:3,earned:3}},bookId:'book'+i}));
 const pending=['18','20(1)'].map((no,i)=>({...question(no),section:'解答题',group:i?'20':'',effort:i?1:2,status:'error',error:errors[i]}));
 const qs=[...done,...pending],before=json(done),c=browser(qs),sent=[];let active=0,peak=0;
 c.testProviders=[{id:'p',vision:true,think_kind:'deepseek'},{id:'simple',vision:true,think_kind:'none'},{id:'b',vision:true,think_kind:'deepseek'},{id:'unselected',vision:true,think_kind:'deepseek'}];c.provById=id=>c.testProviders.find(p=>p.id===id);
 c.oldRuns=pending.map((q,i)=>({kind:'reading',questions:[q.no],provider:'p',success:false,error:errors[i]}));
 vm.runInContext('providers=testProviders;exam.gradeProviderIds=["p","simple","b"];exam.gradeConcurrency=26;exam.gradeRuns=oldRuns',c);
 assert.match(vm.runInContext('examGradePlanHtml()',c),/最多同时 1 组/);assert.match(vm.runInContext('examGradePlanHtml()',c),/避开上次断线接口/);
 c.aiStream=async(p,o)=>{
  active++;peak=Math.max(peak,active);sent.push({p,o});await new Promise(r=>setImmediate(r));active--;
  const targets=JSON.parse(p.match(o.purpose==='answer-reading'?/目标：([^\n]+)/:/目标清单[^：]*：([^\n]+)/)[1]);assert.equal(targets.length,1);
  const q=pending.find(q=>q.id===targets[0].id);
  if(o.purpose==='answer-reading')return {answers:[blank(q)]};
  return {questions:[answer(q,{student_answer:'',verdict:'blank',report:{score:{max:q.no==='18'?6:3,earned:0,source:'teacher',scope:'question',target_no:q.no,basis:'教师标准'}}})]};
 };
 await vm.runInContext('examRun(exam.questions.filter(q=>q.status!=="done"))',c);
 assert.equal(sent.length,6);assert.equal(peak,1);assert.ok(sent.every(s=>s.o.provider==='b'));assert.deepEqual(sent.map(s=>s.o.effort),[0,0,2,0,0,1]);
 assert.deepEqual(done,before);assert.ok(pending.every(q=>q.status==='done'&&q.result.verdict==='blank'&&!q.error));assert.deepEqual(pending.map(q=>q.effort),[2,1]);
 assert.equal(vm.runInContext('exam.gradeConcurrency',c),26);assert.equal(vm.runInContext('exam.gradeRuns.length',c),8);
 assert.deepEqual(json(vm.runInContext('exam.gradeRuns[2].targets',c)),[{id:pending[0].id,no:'18',section:'解答题',group:''}]);
 // 新记录在刷新后仍可按身份找到；这次 b 断线，下一次手动点击才改回 p。
 const failed=pending[0];failed.status='error';failed.result=null;failed.error=errors[0];
 vm.runInContext('exam.gradeRuns.push({kind:"reading",questions:["18"],targets:[{id:testQuestions[35].id,no:"18",section:"解答题",group:""}],provider:"b",success:false,error:oldRuns[0].error})',c);
 const preserved=json(pending[1]);let retries=0;
 c.aiStream=async(p,o)=>{retries++;assert.equal(o.provider,'p');throw Error(errors[1])};
 await vm.runInContext('examRun([exam.questions[35]])',c);
 assert.equal(retries,1);assert.equal(failed.status,'error');assert.equal(failed.result,null);assert.deepEqual(pending[1],preserved);assert.deepEqual(done,before);
 assert.equal(vm.runInContext('ExamGrade.connectionRetry(exam.questions[35],JSON.parse(JSON.stringify(exam.gradeRuns)),exam.questions).provider',c),'p');
});
