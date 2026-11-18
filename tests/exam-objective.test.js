'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const O=require('../public/js/exam-objective.js'),R=require('../public/js/exam-reading.js'),T=require('../public/js/exam-template.js'),E=require('../public/js/exam-core.js');
const page={n:1,w:1000,h:1400,blob:'student-image'};
const question=(no,section='填空题',extra={})=>({id:'q'+no,no,section,group:'',question:'题目',stem:'',effort:4,regions:[{page:1,box:[.1,.1,.9,.9]}],status:'queued',result:null,...extra});
const standard=(q,answer,extra={})=>({no:q.no,section:q.section,group:q.group,answer,criteria:'教师原解析：保留公式 $x^2$。',alternatives:'',max:3,steps:[],...extra});
const reading=(q,student_answer,extra={})=>({id:q.id,no:q.no,student_answer,legibility:'clear',source:'student_work',ambiguities:[],answer_page:1,answer_box:[200,300,400,400],...extra});
const template=entries=>({id:'standard',name:'数学周练',version:1,subject:'数学',grade:'初二',reference:'教师答案',instructions:'',entries});
const json=x=>JSON.parse(JSON.stringify(x));
function browser(qs,entries){
 const c=vm.createContext({window:{addEventListener(){}},document:{querySelector:()=>({addEventListener(){}})},URL,AbortController,setTimeout,clearTimeout,setInterval,clearInterval,console,
  ExamObjective:O,ExamReading:R,ExamTemplate:T,ExamGrade:require('../public/js/exam-grade.js'),ExamCore:E,ExamScan:require('../public/js/exam-scan.js'),ExamReport:require('../public/js/exam-report.js'),HandwritingReview:require('../public/js/handwriting.js'),graphOptionRegions:require('../public/js/grading-quality.js').graphOptionRegions,graphChoiceHtml:()=>'',
  GRADING_READ_RULES:'读题规则',MATH_RULE:'数学规则',LEVEL_RULE:()=>'',provFor:()=> 'p',provById:id=>({id,vision:true,think_kind:'deepseek',name:'模拟接口'}),testPages:[page],testQuestions:qs,testTemplate:template(entries),collected:[]});
 for(const name of ['core','exam','exam-template-ui'])vm.runInContext(fs.readFileSync(path.join(__dirname,'../public/js',name+'.js'),'utf8'),c);
 vm.runInContext('renderExam=()=>{};examPersistSoon=()=>{};examCrop=async()=>"crop";examSyncBook=async q=>{if(ExamCore.canCollect(q))collected.push(q.id)};Object.assign(exam,{owner:"teacher",pages:testPages,questions:testQuestions,subject:"数学",grade:"初二",trial:{enabled:true,confirmed:testTemplate}})',c);
 return c;
}
test('教师答案直比保留符号、题组和原解析；简单分数等价本地判断，复杂写法仅做比对',async()=>{
 const choice=question('1','选择题'),fill=question('2'),other=question('3','解答题');
 const a=standard(choice,'A'),b=standard(fill,'$\\frac{1}{2}$',{criteria:'原文解析'}),t=template([a,b,standard(other,'2')]);
 assert.equal(O.standard(t,{...choice,group:'其他'}),null);assert.equal(O.standard(t,other),null);
 assert.equal(O.local(choice,a,{legibility:'clear',student_answer:'（a）'}),'correct');assert.equal(O.local(choice,a,{legibility:'clear',student_answer:'B'}),'wrong');
 assert.equal(O.local(fill,b,{legibility:'clear',student_answer:'0.5'}),'correct');assert.equal(O.local(fill,b,{legibility:'clear',student_answer:'-0.5'}),'wrong');
 assert.equal(O.local(fill,standard(fill,'12'),{legibility:'clear',student_answer:'1 2'}),null);
 assert.equal(O.local(fill,standard(fill,'\\sqrt{23}'),{legibility:'clear',student_answer:'\\sqrt{2}3'}),null);
 assert.equal(O.local(fill,standard(fill,'1.00',{criteria:'保留两位小数'}),{legibility:'clear',student_answer:'1'}),null);
 const multi=question('4','多项选择题');assert.equal(O.local(multi,standard(multi,'AC'),{legibility:'clear',student_answer:'A'}),null);
 const j={questions:[fill],pages:[page]},reads=R.parse(j,{answers:[reading(fill,'x+x')]}),e=standard(fill,'2x'),calls=[];
 const [entry]=await O.resolve(j,reads,{template:template([e]),compare:async(prompt,qs)=>{calls.push(prompt);assert.deepEqual(qs,[fill]);assert.match(prompt,/不解原题/);return {judgements:[{id:fill.id,no:fill.no,verdict:'correct',correct_answer:'不可采用',explanation:'不可采用'}]}}});
 assert.equal(calls.length,1);assert.equal(entry.raw.correct_answer,e.answer);assert.equal(entry.raw.explanation,e.criteria);assert.equal(entry.raw.report.correction,e.criteria);
});
test('真实批改入口：高强度选择填空只读图一次，原解析、分数、入库和图形题判定完整保留',async()=>{
 const a=question('1','选择题',{question:'一次函数 y=ax+b 的大致图象选择下列选项'}),b=question('2'),d=question('3'),qs=[a,b,d];
 const entries=[standard(a,'A'),standard(b,'1/2',{criteria:'先约分得 $1/2$。'}),standard(d,'7')],c=browser(qs,entries),calls=[];
 c.aiStream=async(p,o)=>{calls.push({p,o});assert.equal(o.purpose,'answer-reading');assert.equal(o.effort,0);assert.ok(!p.includes('教师原解析'));return {answers:[reading(d,'8'),reading(b,'0.5'),reading(a,'A')]}};
 await vm.runInContext('examRun(exam.questions)',c);
 assert.equal(calls.length,1);assert.deepEqual(qs.map(q=>q.result.verdict),['correct','correct','wrong']);
 assert.deepEqual(qs.map(q=>q.effort),[4,4,4]);assert.deepEqual(qs.map(q=>q.result.report.score.earned),[3,3,0]);
 assert.deepEqual(json(c.collected),[d.id]);assert.ok(qs.every(q=>q.result.explanation===entries.find(e=>e.no===q.no).criteria));
 assert.ok(qs.every(q=>q.result.reading_review.status==='confirmed'&&q.result.objective_check.source==='teacher-answer'));
 assert.match(vm.runInContext('examQuestionHtml(exam.questions[0],0,[])',c),/对照教师答案 · 关闭思考/);
 const raw={no:a.no,question:a.question,student_answer:'A',correct_answer:'A',verdict:'correct',objective_check:a.result.objective_check};
 assert.equal(E.applyResult(a,raw).verdict,'review'); // 普通 AI 返回标记不能自行绕过图形核对。
 await vm.runInContext('examReread(exam.questions[0])',c);assert.equal(calls.length,2);assert.equal(a.result.verdict,'correct');
});
test('数学等价只发关闭思考纯文字比对；不串题、不重写答案，混合解答仍保留原强度',async()=>{
 const a=question('1'),b=question('2','解答题',{effort:2}),qs=[a,b],entries=[standard(a,'2x'),standard(b,'2')],c=browser(qs,entries),calls=[];
 c.aiStream=async(p,o)=>{
  calls.push({p,o});
  if(o.purpose==='answer-reading'){const targets=JSON.parse(p.match(/目标：([^\n]+)/)[1]);return {answers:targets.map(t=>reading(qs.find(q=>q.id===t.id),t.id===a.id?'x+x':'2'))}}
  if(o.purpose==='answer-comparison'){assert.equal(o.effort,0);assert.deepEqual(json(o.images),[]);return {judgements:[{id:a.id,no:a.no,verdict:'correct'}]}}
  assert.equal(o.effort,2);return {questions:[{id:b.id,no:b.no,student_answer:'2',correct_answer:'2',verdict:'correct'}]};
 };
 await vm.runInContext('examRun(exam.questions)',c);
 assert.deepEqual(qs.map(q=>q.result.verdict),['correct','correct']);assert.equal(calls.filter(x=>x.o.purpose==='answer-comparison').length,1);
 assert.equal(calls.filter(x=>x.o.effort>0).length,1);assert.equal(a.result.explanation,entries[0].criteria);
 assert.match(vm.runInContext('examGradeUsageHtml()',c),/答案等价比对/);
});
test('读不清保持待核对，空白有证据才零分；失败不自动重发，已完成答案不被其他题失败覆盖',async()=>{
 const a=question('1','选择题'),b=question('2'),d=question('3','解答题',{effort:0}),qs=[a,b,d],entries=qs.map(q=>standard(q,'2')),c=browser(qs,entries);let calls=0;
 c.aiStream=async(p,o)=>{calls++;if(o.purpose==='answer-reading')return {answers:[reading(a,'',{legibility:'not_found',source:'uncertain',answer_box:null}),reading(b,'',{legibility:'blank',source:'blank',answer_box:null,whole_area_checked:true,checked_pages:[1]}),reading(d,'2')]};throw Error('模拟接口断开')};
 await vm.runInContext('examRun(exam.questions)',c);
 assert.equal(calls,3);assert.equal(a.result.verdict,'review');assert.equal(a.result.report.score.earned,null);assert.equal(a.result.explanation,entries[0].criteria);
 assert.equal(b.result.verdict,'blank');assert.equal(b.result.report.score.earned,0);assert.equal(d.status,'error');assert.equal(d.result,null);
 const f=question('8'),failure=browser([f],[standard(f,'1')]);let attempts=0;failure.aiStream=async()=>{attempts++;throw Error('模拟断开')};
 await vm.runInContext('examRun(exam.questions)',failure);assert.equal(attempts,1);assert.equal(f.result,null);
 const j={questions:[b],pages:[page]},r=R.parse(j,{answers:[reading(b,'x+x')]}),t=template([standard(b,'2x')]);
 const [bad]=await O.resolve(j,r,{template:t,compare:async()=>({judgements:[{id:b.id,no:'99',verdict:'correct'}]})});assert.equal(bad.raw.verdict,'review');
});
test('37小问120分空白卷有教师答案时只读作答，解答题不再解题且保留原解析和逐题强度',async()=>{
 const layout=[...Array.from({length:16},(_,i)=>[String(i+1),3]),['17',6],['18',6],['19(1)',3],['19(2)',3],['20(1)',3],['20(2)',2],['20(3)',3],['21(1)',4],['21(2)',4],['22(1)',4],['22(2)',5],['23(1)',2],['23(2)',2],['23(3)',5],['24(1)(i)',1.5],['24(1)(ii)',1.5],['24(2)',3],['24(3)',4],['25(1)',3],['25(2)(i)',3],['25(2)(ii)',4]];
 const qs=layout.map(([no],i)=>question(no,i<10?'选择题':i<16?'填空题':'解答题',{group:no.includes('(')?no.match(/^\d+/)[0]:'',effort:i%5}));
 const entries=qs.map((q,i)=>standard(q,i<10?'A':'$\\frac{2}{5}$',{max:layout[i][1],criteria:'第'+q.no+'题教师解析原文'})),c=browser(qs,entries),calls=[];
 const efforts=qs.map(q=>q.effort);
 c.aiStream=async(p,o)=>{
  calls.push(o);assert.equal(o.purpose,'answer-reading');assert.equal(o.effort,0);assert.ok(!p.includes('教师解析原文'));
  return {answers:JSON.parse(p.match(/目标：([^\n]+)/)[1]).map(t=>reading(qs.find(q=>q.id===t.id),'',{legibility:'blank',source:'blank',answer_box:null,whole_area_checked:true,checked_pages:[1]}))};
 };
 await vm.runInContext('examRun(exam.questions)',c);
 assert.equal(qs.length,37);assert.ok(calls.length>0);assert.ok(qs.every(q=>q.status==='done'&&q.result.verdict==='blank'));
 assert.deepEqual(qs.map(q=>q.effort),efforts);assert.deepEqual(qs.map(q=>q.result.correct_answer),entries.map(e=>e.answer));assert.deepEqual(qs.map(q=>q.result.report.correction),entries.map(e=>e.criteria));
 const score=vm.runInContext('ExamReport.summarize(exam.questions,exam)',c);assert.equal(score.max,120);assert.equal(score.earned,0);assert.equal(score.scored,37);
 assert.ok(qs.every(q=>q.result.reading_review.status==='confirmed_blank'&&q.result.reading_review.whole_area_checked&&q.result.objective_check.method==='blank-confirmed'));
 assert.equal(c.collected.length,37);
 const runs=vm.runInContext('exam.gradeRuns',c);
 assert.equal(runs.length,2*runs.filter(r=>r.kind==='reading').length);
 assert.equal(runs.filter(r=>r.kind==='reading-supplement').flatMap(r=>r.targets).length,37);
});
test('解答题空白证据缺页、读卷失败或无答案不能直接判零；标准冲突不绕过校验，旧冲突不静默改判',async()=>{
 const q=question('20(1)','解答题'),e=standard(q,'$a=6.5,b=7$'),t=template([e]),j={questions:[q],pages:[page]};
 const complete=reading(q,'',{legibility:'blank',source:'blank',answer_box:null,whole_area_checked:true,checked_pages:[1]});
 for(const changed of [{whole_area_checked:false},{checked_pages:[]},{source:'uncertain'},{legibility:'not_found'},{student_answer:'6.5'}]){
  const reads=R.parse(j,{answers:[{...complete,...changed}]});
  assert.equal((await O.resolve(j,reads,{template:t,compare:()=>assert.fail('不明确空白不能比对')})).length,0);
 }
 const reads=R.parse(j,{answers:[complete]}),[resolved]=await O.resolve(j,reads,{template:t});
 const guarded=R.guard(q,resolved.raw,reads.get(q.id));assert.equal(O.isResult(t,q,guarded),true);
 for(const changed of [{whole_area_checked:false},{checked_pages:[]},{status:'conflict'},{reading_source:'uncertain'},{second_answer:'6.5'},{legibility:undefined}])assert.equal(O.isResult(t,q,{...guarded,reading_review:{...guarded.reading_review,...changed}}),false);
 assert.equal((await O.resolve(j,reads,{template:template([standard(q,'',{criteria:'仅有要求'})])})).length,0);
 const conflict=question('20(1)','解答题',{group:'20',group_score:{max:8,parts:1,target_no:'20',source:'paper',basis:'卷面8分'}}),c=browser([conflict],[standard(conflict,'2',{max:9})]);let requests=0;
 c.aiStream=async()=>{requests++;throw Error('不该请求')};await vm.runInContext('examRun(exam.questions)',c);assert.equal(requests,0);assert.equal(conflict.result,null);
 const fail=browser([q],[e]),old={verdict:'review',reading_review:{source:'independent',status:'conflict',second_answer:'',checked_pages:[1]}};q.result=old;q.status='done';
 fail.aiStream=async()=>{throw Error('模拟断线')};await vm.runInContext('examReread(exam.questions[0])',fail);assert.equal(q.result,old);assert.equal(q.status,'done');
});
