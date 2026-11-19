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
test('有参考坐标的作图题，拟给满分时只做一次盲读，缺证据或坐标不符待核对',async()=>{
 const q={...question('1(2)'),section:'解答题',question:'作出平移后的三角形'};
 const expected=R.coordinateStandard(q,{answer:"A₂(6,4)，B₂(4,2)，C₂(5,1)",criteria:"点位正确且完整作图"});
 assert.deepEqual(expected,[{label:'A2',x:6,y:4},{label:'B2',x:4,y:2},{label:'C2',x:5,y:1}]);
 assert.equal(R.coordinateStandard({...q,question:'写出三点坐标'},{answer:'A(6,4)，B(4,2)',criteria:'坐标正确'}),null);
 const grouped={...job([q]),coordinateStandards:new Map([[q.id,expected]])};
 const mismatched=[expected[0],{...expected[1],x:8},{...expected[2],x:7}];
 for(const [first,second,verdict,calls] of [[expected,expected,'correct',1],[[],mismatched,'review',1],[[],[],'review',1],[mismatched,[],'review',0]]){
  let reads=0;
  const raw={...answer(q),...reading(q,{student_answer:'已画三角形',answer_kind:'drawing'}),plotted_points:first};
  const [entry]=await R.run(grouped,{initial:[{q,raw}],readSymbols:async targets=>{
   reads++;
   const prompt=R.symbolPrompt(targets);
   assert.match(prompt,/按|数格/);assert.match(prompt,/A2、B2、C2/);assert.ok(!prompt.includes('6,4'));
   return {readings:[{id:q.id,no:q.no,legibility:'clear',plotted_points:second}]};
  }});
  assert.equal(reads,calls);assert.equal(entry.raw.verdict,verdict);
  assert.equal(entry.raw.reading_review.geometry.kind,'coordinates');
  if(verdict==='review'){
   assert.equal(E.canCollect({...q,status:'done',result:E.applyResult(q,entry.raw)}),false);
   assert.match(entry.raw.review_reason,second.length||first===mismatched?/B2\(8, 2\).*C2\(7, 1\)/:/未读全/);
  }
 }
});
test('由明确的垂足与题干共线关系核对学生写的直角，允许不同的证明',async()=>{
 const q={...question('2(3)'),section:'解答题'};
 const stem=String.raw`延长 $EO$ 与 $BC$ 交于点 $F$，求证 $F$ 是中点。`;
 const construction='过点B向EF的延长线上做垂线于点R，';
 for(const [work,verdict] of [
  [construction+String.raw`又因 $\angle BFO=90^\circ$，所以……`,'review'],
  [construction+String.raw`又因 $\angle BRO=90^\circ$，所以……`,'correct'],
  [construction+String.raw`得 $\angle BFO=90^{\circ}-\angle FBR$。`,'correct'],
  [String.raw`作 $BR\perp OF$ 于 $R$，$CQ\perp OF$ 于 $Q$。由同一组条件证得 $\triangle OBR\cong\triangle AOE$，得 $BR=OE$。`,'review'],
  [String.raw`作 $BR\perp OF$ 于 $R$，$CQ\perp OF$ 于 $Q$。由实际条件及 $\angle BRO=\angle AEO$，证得 $\triangle OBR\cong\triangle AOE$（AAS）。`,'correct'],
  [String.raw`证明两三角形等高，且 $S_{OBF}=S_{OCF}$，所以 $BF=CF$。`,'correct'],
  [construction+String.raw`过点 F 作 $BX$ 的垂线，得 $\angle BFX=90^\circ$。`,'correct'],
  [construction+String.raw`若 $R=F$，则 $\angle BFO=90^\circ$。`,'correct']
 ]){
  const [entry]=await R.run(job([q]),{initial:[{q,raw:{...answer(q,{question:stem}),...reading(q,{student_answer:work})}}]});
  assert.equal(entry.raw.verdict,verdict);
  assert.equal(entry.raw.student_answer,verdict==='review'&&!work.includes('BFO')?'':work);
  assert.equal(entry.raw.reading_review.first_answer,work);
  if(verdict==='review')assert.match(entry.raw.review_reason,work.includes('BFO')?/∠BFO=90°.*垂足 R/:/未转写支撑结论/);
 }
});
function browser(qs,{fast=false}={}){
 const c=vm.createContext({window:{addEventListener(){}},document:{querySelector:()=>({addEventListener(){}})},URL,AbortController,setTimeout,clearTimeout,setInterval,clearInterval,console,
  ExamReading:R,ExamGrade:B,ExamCore:E,ExamScan:require('../public/js/exam-scan.js'),ExamReport:require('../public/js/exam-report.js'),HandwritingReview:H,graphOptionRegions:Q.graphOptionRegions,graphChoiceHtml:()=>'',
  GRADING_READ_RULES:'读题规则',MATH_RULE:'数学规则',LEVEL_RULE:()=>'',provFor:()=> 'p',provById:id=>({id,vision:true,think_kind:'deepseek',name:'测试接口'}),testPages:pages,testQuestions:qs,collected:[]});
 for(const file of ['core','exam'])vm.runInContext(fs.readFileSync(path.join(__dirname,'../public/js',file+'.js'),'utf8'),c);
 vm.runInContext('renderExam=()=>{};examPersistSoon=()=>{};examCrop=async()=>"student-closeup";examSyncBook=async q=>{if(ExamCore.canCollect(q))collected.push(q.id)};Object.assign(exam,{owner:"teacher",pages:testPages,questions:testQuestions,key:"TEACHER_STANDARD"})',c);
 // 盲读保护用例走完整读卷策略，另由客观题及快速批改用例覆盖首轮路径。
 if(!fast)vm.runInContext('const carefulPlan=examGradePlan;examGradePlan=(qs,errors)=>carefulPlan(qs,errors)',c);
 return c;
}
test('独立读卷不泄露题干转写、学生答案或教师答案，缺失、串题与不完整空白证据均拦截',()=>{
 const q=question('15'),j=job([q]),p=R.prompt(j);
 for(const secret of ['PRIVATE_QUESTION','PRIVATE_STEM','TEACHER_STANDARD'])assert.ok(!p.includes(secret));
 assert.match(p,/不解题/);assert.match(p,/图中的印刷数字/);assert.match(p,/不能认定空白/);assert.match(p,/图形本身就是作答/);
 assert.equal(R.parse(j,{answers:[reading(q)]}).get(q.id).issue,'');
 const cross={...q,regions:[...q.regions,{page:2,box:[.1,.1,.9,.8]}]};
 const invalid=[[],[reading(q),reading(q)],[reading(q,{no:'16'})],[reading(q,{answer_page:2})],[reading(q,{answer_box:null})],[reading(q,{source:'printed'})],[reading(q,{ambiguities:['正负号不清']})],[blank(q)]];
 for(let i=0;i<invalid.length;i++)assert.ok(R.parse(job([i===7?cross:q]),{answers:invalid[i]}).get(q.id).issue);
 assert.equal(R.parse(job([cross]),{answers:[{...blank(cross),checked_pages:[1,2]}]}).get(q.id).issue,'');
 // 作图任务或读图返回的图形类型，均不能以没有文字自动确认空白。
 const drawing={...q,question:'作出三角形关于 y 轴对称的图形'};
 assert.equal(R.requiresDrawing(drawing),true);assert.equal(R.requiresDrawing({...q,stem:drawing.question}),false);
 assert.equal(R.requiresDrawing({...q,question:'以下哪个函数图象正确？'}),false);
 for(const [target,extra] of [[drawing,{}],[q,{answer_kind:'drawing'}]])assert.match(R.parse(job([target]),{answers:[{...blank(target),...extra}]}).get(target.id).issue,/作图题/);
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
 vm.runInContext('exam.gradeConcurrency=1',c);
 const reads=[blank(qs[0]),blank(qs[1]),reading(qs[2]),reading(qs[3],{legibility:'not_found',source:'uncertain',student_answer:'',answer_box:null})];
 c.aiStream=async(p,o)=>{
  sent.push({p,o});o.onUsage({prompt_tokens:10,completion_tokens:10,total_tokens:20});
  if(o.purpose==='answer-reading'){
   const ids=JSON.parse(p.match(/目标：([^\n]+)/)[1]).map(x=>x.id);
   assert.deepEqual(ids,(sent.length===1?qs.slice(0,3):sent.length===2?qs.slice(0,2):qs.slice(3)).map(q=>q.id));
   return {answers:reads.filter(r=>ids.includes(r.id))};
  }
  const targets=JSON.parse(p.match(/目标清单[^：]*：([^\n]+)/)[1]);assert.deepEqual(targets.map(x=>x.id),qs.slice(0,3).map(q=>q.id));
  return {questions:[answer(qs[2]),answer(qs[1],{student_answer:'',correct_answer:'m>9',verdict:'blank'}),answer(qs[0],{student_answer:'2',correct_answer:'2'})]};
 };
 await vm.runInContext('examRun(exam.questions)',c);
 assert.deepEqual(sent.map(s=>s.o.effort),[0,0,1,0,0]);assert.ok(sent.every(s=>s.o.provider===sent[0].o.provider));
 assert.ok(sent.every((s,i)=>s.p.includes('TEACHER_STANDARD')===(i===2)));
 assert.deepEqual(json(sent[0].o.images),[pages[0].blob]);assert.deepEqual(json(sent[1].o.images),[pages[0].blob,'student-closeup']);
 assert.deepEqual(qs.map(q=>q.result.verdict),['review','blank','correct','review']);assert.ok(qs.every(q=>q.status==='done'));
 assert.equal(qs[0].result.reading_review.first_answer,'2');assert.equal(qs[0].result.student_answer,'');assert.equal(qs[1].result.reading_review.status,'confirmed_blank');
 assert.deepEqual(json(c.collected),[qs[1].id]);assert.deepEqual(json(vm.runInContext('exam.gradeRuns.map(r=>[r.kind,r.usage.total])',c)),[['reading',20],['reading-supplement',20],['batch',20],['reading',20],['reading-supplement',20]]);
 const card=vm.runInContext('examQuestionHtml(exam.questions[0],0,[])',c);assert.match(card,/待核对/);assert.match(card,/查看作答读取记录/);assert.match(vm.runInContext('examGradeUsageHtml()',c),/局部作答复核/);
});
test('局部补读保留页边和横线作答，判分沿用已核实的笔迹，只有真实冲突才拦截',async()=>{
 const [fillA,fillB,calc,angle,margin,conflict]=['16(1)','16(2)','17','20(2)','24(3)','24(2)'].map(question);
 const subjects=[fillA,fillB,calc,angle,margin,conflict];
 const expected=['(1+√5)/2','((1+√5)/2,-1)','√3+9','72°','y=-4/x','x=2'];
 for(const [i,q] of subjects.entries())q.regions=[{page:1,box:[.1,.2+i*.02,.65,.4+i*.02]}];
 const c=browser(subjects),calls=[];const cropBoxes=[];
 vm.runInContext('exam.gradeConcurrency=1',c);
 c.examCrop=async (page,box)=>{cropBoxes.push([page.n,...box]);return 'page-band'};
 c.aiStream=async(p,o)=>{
  calls.push({p,o});
  if(calls.length===1)return {answers:subjects.slice(0,3).map((q,i)=>reading(q,{student_answer:expected[i],answer_box:null}))};
  if(calls.length===4)return {answers:[blank(angle),reading(margin,{legibility:'uncertain',source:'uncertain',student_answer:'',answer_box:null,ambiguities:['右侧有算式，归属未确认']}),reading(conflict)]};
  if(calls.length===2||calls.length===5){
   const group=calls.length===2?subjects.slice(0,3):subjects.slice(3,5);
   assert.deepEqual(JSON.parse(p.match(/目标：([^\n]+)/)[1]).map(t=>t.no),group.map(q=>q.no));
   assert.ok(!p.includes('TEACHER_STANDARD')&&!p.includes(expected[4]));assert.match(p,/题干横线.*页边算式/);assert.match(p,/手写的小问编号.*检查右侧/);
   return {answers:group.map(q=>reading(q,{student_answer:expected[subjects.indexOf(q)],answer_box:q===margin?[750,350,960,440]:[200,300,400,400]}))};
  }
  const group=calls.length===3?subjects.slice(0,3):subjects.slice(3);
  assert.deepEqual(JSON.parse(p.match(/已核实作答[^：]*：([^\n]+?)。按/)[1]).map(t=>t.student_answer),group.map(q=>expected[subjects.indexOf(q)]));
  return {questions:group.map(q=>answer(q,{student_answer:undefined,uses_verified_answer:q!==conflict,verdict:q===margin?'partial':'correct'}))};
 };
 await vm.runInContext('examRun(exam.questions)',c);
 assert.deepEqual(calls.map(x=>x.o.effort),[0,0,1,0,0,1]);
 const [page,left,top,right,bottom]=cropBoxes[0];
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
test('拟扣分的选择字母和明显反向的区间先复读，冲突不扣分或入错题本',async()=>{
 const select={...question('6'),section:'选择题'},range={...question('22(2)'),section:'解答题'};
 const other={...question('8'),section:'选择题'};
 const qs=[select,range,other],c=browser(qs),calls=[];
 const firstRange=String.raw`22<m\le 20`;
 c.aiStream=async(p,o)=>{
  calls.push(p);
  if(p.includes('只盲读小图')){
   assert.match(p,/答题括号内的字母/);assert.match(p,/保留每个不等号的方向/);
   return {readings:[{id:select.id,no:select.no,legibility:'clear',lines:['C']},{id:range.id,no:range.no,legibility:'clear',lines:['22≥m>20']}]};
  }
  if(o.purpose==='answer-reading')return {answers:[reading(select,{student_answer:'A'}),reading(range,{student_answer:firstRange}),reading(other,{student_answer:'B'})]};
  return {questions:[
   answer(select,{verdict:'wrong',student_answer:undefined,correct_answer:'C',uses_verified_answer:true}),
   answer(range,{verdict:'partial',student_answer:undefined,correct_answer:'20<m≤22',uses_verified_answer:true}),
   answer(other,{student_answer:undefined,correct_answer:'B',uses_verified_answer:true})
  ]};
 };
 await vm.runInContext('examRun(exam.questions)',c);
 assert.equal(calls.length,3);assert.deepEqual(qs.map(q=>q.result.verdict),['review','review','correct']);
 assert.equal(select.result.reading_review.symbol.second,'C');
 assert.equal(range.result.reading_review.symbol.second,'22≥m>20');
 assert.equal(R.symbolChoice(range.result.reading_review.symbol,'second'),'22≥m>20');
 assert.deepEqual(c.collected,[]);
});
test('分题文字缺失时，补读范围仍包括小问上方的共用统计图',async()=>{
 const chart={...question('20(2)'),section:'解答题',group:'20',question:'',regions:[{page:1,box:[.1,.68,.8,.74]}]};
 const prior={...question('19'),section:'解答题',regions:[{page:1,box:[.1,.08,.8,.19]}]};
 assert.equal(R.requiresDrawing({...chart,question:'补全条形统计图'}),true);
 const c=browser([prior,chart]),crops=[],calls=[];
 c.examCrop=async(page,box)=>{crops.push(box);return 'chart-closeup'};
 c.aiStream=async(p,o)=>{
  calls.push(p);
  if(calls.length===1)return {answers:[reading(chart,{student_answer:'',legibility:'not_found',source:'uncertain',answer_box:null})]};
  if(calls.length===2){
   assert.match(p,/小问上方的共用图/);
   return {answers:[reading(chart,{student_answer:'补画 B 柱至 12、D 柱至 8',answer_kind:'drawing',answer_box:[100,240,600,550]})]};
  }
  return {questions:[answer(chart,{student_answer:undefined,correct_answer:'B 柱 12，D 柱 8',uses_verified_answer:true})]};
 };
 await vm.runInContext('examRun([exam.questions[1]])',c);
 assert.equal(crops.length,2);assert.equal(crops[1][1],.19);
 assert.equal(chart.result.verdict,'correct');assert.match(chart.result.student_answer,/B 柱至 12、D 柱至 8/);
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
test('旧草稿断线逐题改用已选兼容接口，保留已有题和原强度；再次断线最多自动补一次',async()=>{
 const errors=['连不上 AI 接口（UND_ERR_INFO），请检查接口地址和网络','AI 接口连接中断（ERR_HTTP2_STREAM_ERROR），本次未完成；请稍后手动重试失败题。'];
 const done=Array.from({length:35},(_,i)=>({...question('done'+i),status:'done',result:{verdict:'correct',manual_score:{max:3,earned:3}},bookId:'book'+i}));
 const pending=['18','20(1)'].map((no,i)=>({...question(no),section:'解答题',group:i?'20':'',effort:i?1:2,status:'error',error:errors[i]}));
 const qs=[...done,...pending],before=json(done),c=browser(qs),sent=[];let active=0,peak=0;
 c.testProviders=[{id:'p',vision:true,think_kind:'deepseek'},{id:'simple',vision:true,think_kind:'none'},{id:'b',vision:true,think_kind:'deepseek'},{id:'unselected',vision:true,think_kind:'deepseek'}];c.provById=id=>c.testProviders.find(p=>p.id===id);
 c.oldRuns=pending.map((q,i)=>({kind:'reading',questions:[q.no],provider:'p',success:false,error:errors[i]}));
 vm.runInContext('providers=testProviders;exam.gradeProviderIds=["p","simple","b"];exam.gradeConcurrency=26;exam.gradeRuns=oldRuns',c);
 assert.match(vm.runInContext('examGradePlanHtml()',c),/最多同时 2 组/);assert.match(vm.runInContext('examGradePlanHtml()',c),/避开上次断线接口/);
 c.aiStream=async(p,o)=>{
  active++;peak=Math.max(peak,active);sent.push({p,o});await new Promise(r=>setImmediate(r));active--;
  const targets=JSON.parse(p.match(o.purpose==='answer-reading'?/目标：([^\n]+)/:/目标清单[^：]*：([^\n]+)/)[1]);assert.equal(targets.length,1);
  const q=pending.find(q=>q.id===targets[0].id);
  if(o.purpose==='answer-reading')return {answers:[blank(q)]};
  return {questions:[answer(q,{student_answer:'',verdict:'blank',report:{score:{max:q.no==='18'?6:3,earned:0,source:'teacher',scope:'question',target_no:q.no,basis:'教师标准'}}})]};
 };
 await vm.runInContext('examRun(exam.questions.filter(q=>q.status!=="done"))',c);
 assert.equal(sent.length,6);assert.equal(peak,2);assert.ok(sent.every(s=>s.o.provider==='b'));
 for(const q of pending)assert.deepEqual(sent.filter(s=>s.p.includes('"id":"'+q.id+'"')).map(s=>s.o.effort),[0,0,q.effort]);
 assert.deepEqual(done,before);assert.ok(pending.every(q=>q.status==='done'&&q.result.verdict==='blank'&&!q.error));assert.deepEqual(pending.map(q=>q.effort),[2,1]);
 assert.equal(vm.runInContext('exam.gradeConcurrency',c),26);assert.equal(vm.runInContext('exam.gradeRuns.length',c),8);
 assert.deepEqual(json(vm.runInContext('exam.gradeRuns[2].targets',c)),[{id:pending[0].id,no:'18',section:'解答题',group:''}]);
 // 新记录在刷新后仍可按身份找到；p 再断线时自动补一次，改用 b 后仍失败则停止。
 const failed=pending[0];failed.status='error';failed.result=null;failed.error=errors[0];
 vm.runInContext('exam.gradeRuns.push({kind:"reading",questions:["18"],targets:[{id:testQuestions[35].id,no:"18",section:"解答题",group:""}],provider:"b",success:false,error:oldRuns[0].error})',c);
 const preserved=json(pending[1]);let retries=0;
 c.aiStream=async(p,o)=>{retries++;assert.equal(o.provider,retries===1?'p':'b');throw Error(errors[1])};
 await vm.runInContext('examRun([exam.questions[35]])',c);
 assert.equal(retries,2);assert.equal(failed.status,'error');assert.equal(failed.result,null);assert.deepEqual(json(pending[1]),preserved);assert.deepEqual(done,before);
 assert.equal(vm.runInContext('ExamGrade.connectionRetry(exam.questions[35],JSON.parse(JSON.stringify(exam.gradeRuns)),exam.questions).provider',c),'b');
});
test('快速批改只补读疑点和补试返回格式错误的小问，恢复前保留原结果',async()=>{
 const good=question('1'),unclear=question('2'),retry=question('3'),old={verdict:'correct',student_answer:'旧作答'};
 retry.result=old;retry.status='done';
 const qs=[good,unclear,retry],c=browser(qs,{fast:true}),calls=[];
 c.aiStream=async(p,o)=>{
  const read=o.purpose==='answer-reading',verified=p.includes('已核实作答'),automatic=!!o.automaticRetry;
  const targets=JSON.parse(p.match(read?/目标：([^\n]+)/:/目标清单[^：]*：([^\n]+)/)[1]);
  assert.equal(targets.length,1);
  const q=qs.find(q=>q.id===targets[0].id);
  calls.push([q.no,read?'read':verified?'verified':automatic?'retry':'grade',o.effort]);
  if(q===retry&&!automatic)return {questions:[]};
  if(q===retry){assert.equal(q.result,old);assert.deepEqual(json(o.images),['student-page-1','student-closeup'])}
  if(q===unclear&&read)return {answers:[reading(q,{student_answer:'x=3'})]};
  if(q===unclear&&!verified)return {questions:[{...answer(q),...reading(q,{legibility:'uncertain',source:'uncertain',ambiguities:['数字模糊']})}]};
  if(q===unclear){assert.match(p,/x=3/);return {questions:[{...answer(q),student_answer:undefined,uses_verified_answer:true,correct_answer:'x=3'}]}}
  return {questions:[{...answer(q),...reading(q)}]};
 };
 await vm.runInContext('examRun(exam.questions)',c);
 assert.deepEqual(calls.filter(([no])=>no==='1'),[['1','grade',1]]);
 assert.deepEqual(calls.filter(([no])=>no==='2'),[['2','grade',1],['2','read',0],['2','verified',1]]);
 assert.deepEqual(calls.filter(([no])=>no==='3'),[['3','grade',1],['3','retry',1]]);
 assert.equal(good.result.reading_review.source,'single-pass');
 assert.equal(unclear.result.reading_review.source,'independent');
 assert.equal(unclear.result.student_answer,'x=3');
 assert.ok(qs.every(q=>q.status==='done'&&q.result.verdict==='correct'&&!q.error));
});
test('默认选填同页共读共批，缺失小问只补试该题并复用已读作答，保留手动强度与分值',async()=>{
 const qs=['1','2','3','4'].map(no=>({...question(no),effort_manual:false}));
 qs[2].regions[0].page=2;
 Object.assign(qs[3],{effort:3,effort_manual:true,section:'解答题'});
 const c=browser(qs,{fast:true}),calls=[];
 vm.runInContext('exam.gradeConcurrency=1',c);
 c.aiStream=async(p,o)=>{
  const read=o.purpose==='answer-reading';
  const targets=JSON.parse(p.match(read||p.startsWith('批改附件')?/目标：([^\n]+)/:/目标清单[^：]*：([^\n]+)/)[1]);
  const ids=targets.map(t=>t.no);
  calls.push([ids,read?'read':'grade',o.effort,!!o.automaticRetry]);
  const rows=targets.map(t=>{
   const q=qs.find(q=>q.id===t.id);
   const score={max:3,earned:3,source:'paper',scope:'question',target_no:q.no,basis:'第'+q.no+'题3分'};
   return read?reading(q,{answer_page:q.regions[0].page}):q===qs[3]?{...answer(q),...reading(q)}:
    answer(q,{student_answer:undefined,uses_verified_answer:true,report:{score}});
  });
  return read?{answers:rows.reverse()}:{questions:ids.length===2?rows.slice(0,1):rows};
 };
 await vm.runInContext('examRun(exam.questions)',c);
 assert.deepEqual(calls,[
  [['4'],'grade',3,false],
  [['1','2'],'read',0,false],[['1','2'],'grade',0,false],[['2'],'grade',0,true],
  [['3'],'read',0,false],[['3'],'grade',0,false]
 ]);
 assert.ok(qs.every(q=>q.result?.verdict==='correct'&&q.result.student_answer==='x=2'));
 assert.ok(qs.slice(0,3).every(q=>q.result.report.score.earned===3&&q.result.reading_review.source==='independent'));
 assert.deepEqual(qs.map(q=>q.effort),[1,1,1,3]);
});
test('跨页大题一次共读，错号只补失败小问，复核后的作答可复用，逐问给分',async()=>{
 const qs=['19(1)','19(2)','19(3)'].map(no=>({...question(no),section:'解答题',group:'19',effort_manual:false}));
 const [a,b,cq]=qs;
 b.regions[0].page=2;cq.regions[0].page=2;
 const c=browser(qs,{fast:true}),calls=[];
 vm.runInContext('exam.gradeConcurrency=1;exam.scoreRules=[{n:"19",m:9,b:"第19题（本题9分）",page:1}]',c);
 const raw=(q,extra={})=>({...answer(q),...reading(q,{answer_page:q.regions[0].page}),...extra});
 c.aiStream=async(p,o)=>{
  const read=o.purpose==='answer-reading',verified=p.includes('已核实作答');
  const ids=JSON.parse(p.match(read?/目标：([^\n]+)/:/目标清单[^：]*：([^\n]+)/)[1]).map(t=>t.no);
  calls.push([ids,read?'read':verified?'verified':'grade',!!o.automaticRetry]);
  assert.equal(o.effort,0);
  assert.deepEqual(json(o.images.slice(0,2)),['student-page-1','student-page-2']);
  if(ids.length===3){
   assert.match(p,/把这些小问作为一道大题读完/);
   assert.equal(o.deadlineMs,B.deadline(0,false,3));
   return {questions:[raw(cq,{no:'19(4)'}),raw(b,{legibility:'uncertain',source:'uncertain',ambiguities:['符号看不清']}),raw(a)]};
  }
  if(read)return {answers:[reading(b,{answer_page:2,student_answer:'x=3'})]};
  if(ids[0]===b.no){
   assert.ok(verified);assert.match(p,/x=3/);
   if(!o.automaticRetry)throw {status:504,message:'AI 本次批改超过等待时限'};
   return {questions:[answer(b,{student_answer:undefined,correct_answer:'x=3',uses_verified_answer:true})]};
  }
  return {questions:[raw(cq)]};
 };
 await vm.runInContext('examRun(exam.questions)',c);
 assert.deepEqual(calls,[
  [[a.no,b.no,cq.no],'grade',false],[[b.no],'read',false],[[b.no],'verified',false],
  [[b.no],'verified',true],[[cq.no],'grade',true]
 ]);
 assert.ok(qs.every(q=>q.result?.verdict==='correct'&&!q.error));
 assert.equal(b.result.student_answer,'x=3');
 assert.match(vm.runInContext('examGradeUsageHtml()',c),/整道大题批改/);
 const summary=vm.runInContext('ExamReport.summarize(exam.questions,exam)',c);
 assert.equal(summary.earned,9);assert.equal(summary.max,9);
 assert.deepEqual(json(summary.rows.map(r=>r.report.score.earned)),[3,3,3]);
});
