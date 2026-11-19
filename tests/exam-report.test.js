"use strict";
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const R=require('../public/js/exam-report.js'),E=require('../public/js/exam-core.js'),B=require('../public/js/exam-grade.js'),S=require('../public/js/exam-scan.js'),H=require('../public/js/handwriting.js');
const scoring=(extra={})=>({max:5,earned:5,source:'paper',scope:'question',target_no:'1',basis:'第1题（5分）',steps:[],...extra});
const result=(extra={})=>({no:'1',question:'计算',student_answer:'2',correct_answer:'2',verdict:'correct',report:{summary:'计算正确',correction:'代入验证成立。',score:scoring()},...extra});
const question=(extra={})=>({id:'q1',no:'1',section:'计算题',group:'',status:'done',effort:1,regions:[{page:1,box:[.1,.1,.9,.4]}],result:result(),...extra});
const exam=questions=>({title:'模拟试卷',pages:[{n:1}],scanned:new Set([1]),scanErrors:{},grade:'高三',subject:'数学',questions});
const groupScore=(extra={})=>({max:12,source:'paper',target_no:'24',basis:'第24题（本题12分）',parts:null,...extra});
const sub=(n,{verdict='correct',score={},...extra}={})=>{
 const no='24('+n+')';return question({id:no,no,section:'解答题',group:'24',result:result({no,verdict,student_answer:verdict==='blank'?'':'计算过程',report:{score:scoring({max:null,earned:null,source:'unknown',scope:'unknown',target_no:no,basis:'',group:groupScore(),...score})}}),...extra});
};
test('分数、专项分析经实际结果归一化保留，再次复核也不丢失',()=>{
 const raw=result(),r=E.applyResult(question(),raw),again=E.applyResult(question(),r);
 assert.equal(r.report.summary,'计算正确');assert.equal(r.report.score.valid,true);assert.equal(r.report.score.max,5);assert.deepEqual(again.report,r.report);assert.equal(r.stem,'');
});
test('无依据或归属不明的小问分不计分，可靠大题总分只集中分配一次',()=>{
 for(const extra of [{scope:'group'},{target_no:'1(2)'},{source:'unknown'},{basis:''},{scope:'unknown'}]){
  const sc=R.score(scoring(extra),result());assert.equal(sc.valid,false);assert.equal(sc.max,null);assert.equal(sc.earned,null);
 }
 const invalid=E.applyResult(question(),result({report:{score:scoring({earned:6})}}));assert.match(R.normalize(invalid.report,invalid).score.reason,/不一致/);
 const r=R.summarize([question({no:'1(1)',group:'1',result:result({report:{score:scoring({scope:'group',max:12})}})}),question({id:'q2',no:'1(2)',group:'1',result:result({report:{score:scoring({scope:'group',max:12})}})})]);
 assert.equal(r.complete,true);assert.equal(r.scored,2);assert.equal(r.max,12);assert.deepEqual(r.rows.map(x=>x.report.score.max),[6,6]);
});
test('只有大题总分时自动分配满分及参考得分，元数据重复归一化不丢失',()=>{
 const qs=[sub(1),sub(2,{verdict:'partial',score:{earned_ratio:.25}}),sub(3,{verdict:'partial'})],saved=JSON.stringify(qs),r=R.summarize(qs);
 assert.deepEqual(r.rows.map(x=>x.report.score.max),[4,4,4]);assert.deepEqual(r.rows.map(x=>x.report.score.earned),[4,1,2]);assert.equal(r.max,12);assert.equal(r.earned,7);assert.equal(r.complete,true);
 const raw=qs[1],once=E.applyResult(raw,raw.result),twice=E.applyResult(raw,once);assert.deepEqual(twice.report,once.report);assert.equal(twice.report.score.group.max,12);assert.equal(twice.report.score.earned_ratio,.25);
 const html=R.html(exam(qs));assert.match(html,/自动分配/);assert.match(html,/50%粗估/);assert.doesNotMatch(html,/未提供/);assert.equal(JSON.stringify(qs),saved);
 const legacy=[1,2,3].map(n=>sub(n,{score:{group:null,scope:'group',source:'paper',target_no:'24',basis:'第24题（本题12分）'}}));
 assert.equal(R.summarize(legacy).max,12);
 const noEvidence=[1,2,3].map(n=>sub(n,{score:{group:null,basis:'第124题（12分）'}}));assert.equal(R.summarize(noEvidence).scored,0);
});
test('保留明确小问分并分配余数，跨题型隔离，待核对及未完成仍预留份额',()=>{
 const a=[sub(3,{score:{group:groupScore({max:14})}}),sub(1,{score:{max:3,earned:3,source:'teacher',scope:'question',basis:'教师指定24(1)为3分',group:groupScore({max:14})}}),sub(2,{verdict:'blank',score:{group:groupScore({max:14})}})];
 const b=[1,2,3].map(n=>sub(n,{section:'另一份题组',score:{group:groupScore({max:9})}})),r=R.summarize([...a,...b]);
 assert.deepEqual(r.rows.map(x=>x.report.score.max),[6,3,5,3,3,3]);assert.equal(r.rows[2].report.score.earned,0);assert.equal(r.rows[1].report.score.allocated,undefined);assert.equal(r.max,23);
 const pending=R.summarize([sub(1),sub(2,{verdict:'review'}),sub(3,{status:'queued',result:null})]);
 assert.deepEqual(pending.rows.map(x=>x.report.score.max),[4,4,4]);assert.deepEqual(pending.rows.map(x=>x.report.score.earned),[4,null,null]);assert.equal(pending.scored,1);assert.equal(pending.max,4);assert.equal(pending.complete,false);
 const decimal=R.summarize([1,2,3].map(n=>sub(n,{score:{group:groupScore({max:.3})}})));assert.equal(decimal.max,.3);assert.deepEqual(decimal.rows.map(x=>x.report.score.max),[.1,.1,.1]);
});
test('定位保留大题分值，漏小问、分值冲突及重复识别时不生成误导分数',()=>{
 const raw=S.normalize({head:'new',readable:true,questions:[1,2,3].map(n=>({n:'24('+n+')',g:'24',s:'解答题',b:[100,100,900,400],gm:12,gb:'第24题（本题12分）',gc:3}))});
 const qs=E.scanItems(raw,[{n:1}],1,i=>'scan'+i).map(q=>({...q,status:'done',result:result({no:q.no,report:undefined})}));assert.equal(R.summarize(qs).max,12);
 const continued={...qs[0],regions:[{page:2,box:[0,0,1,.5]}],continuation:true,group_score:groupScore({max:15,parts:3})},start={...qs[0],result:null};
 const merged=E.mergeScans([start],[continued]);assert.equal(merged.length,1);assert.equal(merged[0].group_score_conflict,true);assert.equal(R.summarize([merged[0],...qs.slice(1)]).scored,0);
 const variants=[qs.slice(0,2),[sub(1),sub(2,{score:{group:groupScore({max:15})}}),sub(3)],[sub(1),sub(2),sub(3),sub(1,{id:'dup'})],[sub(1),sub(2),sub(3),question({no:'24',section:'解答题'})],[sub(1,{score:{max:15,earned:15,source:'paper',scope:'question',basis:'第24(1)题15分'}}),sub(2),sub(3)]];
 for(const list of variants){const s=R.summarize(list);assert.equal(s.complete,false);assert.equal(s.scored,0)}
});
test('数值异常、结论与得分冲突、步骤分冲突不作为有效成绩',()=>{
 const cases=[{max:'5'},{max:0},{max:Infinity},{earned:NaN},{earned:-1},{earned:6},{earned:4},{steps:{}},{steps:[{label:'推导',max:5,earned:4}]},{steps:[{label:'',max:5,earned:5}]}];
 for(const extra of cases)assert.equal(R.score(scoring(extra),result()).valid,false,JSON.stringify(extra));
 assert.equal(R.score(scoring({earned:1}),result({verdict:'blank'})).valid,false);
 assert.equal(R.score(scoring({earned:0}),result({verdict:'partial'})).valid,false);
 assert.equal(R.score(scoring({earned:0}),result({verdict:'blank'})).valid,true);
});
test('嵌套小问兼容一级数量与批改单元数量，跨页保留两种依据且校验不误改结论',()=>{
 const T=require('../public/js/exam-template.js'),P=require('../public/js/exam-pdf.js');
 for(const [nos,maxes,top] of [[['1)(i','1)(ii',2,3],[1.5,1.5,3,4],3],[[1,'2)(i','2)(ii'],[3,3,4],2]]){
  const qs=nos.map((n,i)=>sub(n,{verdict:'blank',group_score:groupScore({max:10,parts:top}),score:{max:maxes[i],earned:0,source:'teacher',scope:'question',basis:'教师明确分值；自动分配（参考）',allocated:i<2,group:groupScore({max:10,parts:nos.length})}}));
  const before=JSON.stringify(qs),s=R.summarize(qs),pdf=P.scoring(exam(qs));
  assert.equal(s.complete,true);assert.equal(s.max,10);assert.deepEqual(s.rows.map(r=>r.report.score.earned),maxes.map(()=>0));
  assert.deepEqual([...pdf.rows.values()].map(P.scoreLabel),s.rows.map(P.scoreLabel));assert.equal(JSON.stringify(qs),before);
  for(const q of qs){const checked=T.validate(q,q.result,{questions:qs});assert.equal(checked.verdict,'blank');assert.deepEqual(checked.local_check.issues,[])}
  const start=structuredClone(qs[0]);start.result=null;
  const merged=E.mergeScans([start],[{...structuredClone(start),continuation:true,regions:[{page:2,box:[.1,.1,.9,.4]}],group_score:groupScore({max:10,parts:nos.length})}]);
  assert.notEqual(merged[0].group_score_conflict,true);
  assert.equal(R.summarize([{...merged[0],result:qs[0].result},...qs.slice(1)]).complete,true);
  const bad=structuredClone(start);bad.group_score=groupScore({max:10,parts:5});bad.regions=[{page:3,box:[.1,.1,.9,.4]}];bad.continuation=true;
  const invalid=E.mergeScans(merged,[bad]);assert.equal(R.summarize([{...invalid[0],result:qs[0].result},...qs.slice(1)]).scored,0);
 }
});
test('旧数量冲突冻结仅在结构与分值全部通过后恢复确定得分，作答疑点与真实冲突保留',()=>{
 const qs=['1)(i','1)(ii',2,3].map((n,i)=>sub(n,{verdict:'blank',group_score:groupScore({max:10,parts:3}),score:{max:[1.5,1.5,3,4][i],earned:null,source:'teacher',scope:'question',basis:'教师标准',valid:false,reason:'大题总分或小问数量不一致，请核对',group:groupScore({max:10,parts:4})}}));
 qs[0].result.verdict='review';qs[0].result.review_reason='独立读卷与批改作答不一致，请核对';
 const before=JSON.stringify(qs),s=R.summarize(qs);assert.equal(s.rows[0].verdict,'review');assert.equal(s.rows[0].report.score.earned,null);assert.deepEqual(s.rows.slice(1).map(r=>r.report.score.earned),[0,0,0]);assert.equal(JSON.stringify(qs),before);
 for(const change of [copy=>{copy[3].result.report.score.group.max=12},copy=>{copy[2].result.report.score.group.parts=5},copy=>{copy.splice(1,1)},copy=>{copy.push({...copy[0],id:'dup'})},copy=>{copy.push(sub(1))}]){const copy=structuredClone(qs);change(copy);assert.equal(R.summarize(copy).scored,0)}
 const other=structuredClone(qs);other[3].result.report.score.reason='步骤分与本题总分不一致，请核对';assert.equal(R.summarize(other).rows[3].report.score.valid,false);
 const manual=structuredClone(qs);manual[3].result.manual_score=R.manualScore(manual[3],4);assert.equal(R.summarize(manual).rows[3].report.score.earned,0);
});
test('合法步骤分与小数汇总，不出现浮点尾数',()=>{
 const raw=scoring({max:.3,earned:.3,steps:[{label:'第一步',max:.1,earned:.1},{label:'第二步',max:.2,earned:.2}]}),a=question({result:result({report:{score:raw}})}),b=question({id:'q2',no:'2',result:result({report:{score:{...raw,target_no:'2'}}})});
 const s=R.summarize([a,b]);assert.equal(s.complete,true);assert.equal(s.earned,.6);assert.equal(s.max,.6);assert.equal(s.groups[0].earned,.6);
});
test('待核对、失败、未完成及重复题号不能伪造全卷总分',()=>{
 const qs=[question(),question({id:'q2',no:'2',result:result({verdict:'review',report:{score:scoring({target_no:'2'})}})}),question({id:'q3',no:'3',status:'error'}),question({id:'q4',no:'4',status:'queued',result:null})];
 const s=R.summarize(qs);assert.equal(s.scored,1);assert.equal(s.complete,false);assert.equal(s.earned,5);assert.equal(s.stats.review,1);assert.equal(s.stats.unfinished,2);
 assert.equal(R.summarize([question(),question({id:'dup',no:'第 １ 题'})]).scored,0);
 assert.equal(R.summarize([question(),question({id:'other',section:'填空题'})]).scored,2);
 assert.equal(R.summarize([question(),question({id:'child',no:'1(1)',result:result({report:{score:scoring({target_no:'1(1)'})}})})]).scored,0);
 const html=R.html({...exam([question()]),scanned:new Set()});assert.doesNotMatch(html,/全卷参考得分/);assert.match(html,/完成各页题号核对/);
});
test('历史结果直接生成报告，未知分数明确展示且不作零分',()=>{
 const q=question({result:result({verdict:'wrong',report:undefined,explanation:'旧解析仍可阅读'})}),html=R.html(exam([q]));
 assert.match(html,/旧解析仍可阅读/);assert.match(html,/暂无可汇总分数/);assert.match(html,/缺少可靠分值的题不按零分计算/);assert.doesNotMatch(html,/全卷参考得分|0 \/ 0/);
});
test('待核对隐藏旧错因与步骤分，保留作答和核对入口',()=>{
 const q=question({result:result({verdict:'review',review_reason:'需要核对符号',report:{first_error:'过期错因',correction:'过期解法',score:scoring()}})}),html=R.html(exam([q]));
 assert.match(html,/需要核对符号/);assert.match(html,/你的作答/);assert.match(html,/data-exam-action="report-edit"/);assert.doesNotMatch(html,/过期错因|过期解法|步骤分（参考）/);
});
test('标题、题号、报告、评分依据和复习建议均转义，公式仍交给现有排版器',()=>{
 const bad='<img src=x onerror=alert(1)>',q=question({id:bad,no:bad,section:bad,result:result({verdict:'wrong',question:bad,correct_answer:'$x^2$',error_type:bad,report:{summary:bad,first_error:bad,error_evidence:bad,correction:bad,advice:bad,score:scoring({target_no:bad,earned:0,basis:bad})}})});
 const html=R.html({...exam([q]),title:bad});assert.doesNotMatch(html,/<img|onerror=alert\(1\)>/);assert.match(html,/&lt;img/);assert.match(html,/\$x\^2\$/);
});
test('手写复读纠正时新报告替换旧报告；重批没返回报告也不能继承旧错因和旧分数',async()=>{
 const q={...result({verdict:'wrong',student_answer:'x=2',correct_answer:'x=3'}),page:1,box:[.1,.1,.9,.4]},report={summary:'复读后确认正确',score:scoring()};
 for(const newReport of [report,undefined]){
  const sent=[];let n=0;const r=await H.verify({q,pages:[{n:1,blob:'mock'}],provider:'p',effort:1,opts:{reportRules:R.instructions()},makeCrop:async()=> 'mock-crop',ask:async(p)=>{
   sent.push(p);return ++n===1?{no:'1',student_answer:'x=3',legibility:'clear',ambiguities:[],answer_box:[100,100,900,400]}:{questions:[{no:'1',student_answer:'x=3',correct_answer:'x=3',verdict:'correct',report:newReport}]};
  }});
  assert.equal(r.verdict,'correct');assert.equal(r.report,newReport);assert.match(sent[1],/report/);assert.doesNotMatch(sent[0],/计算正确|第1题（5分）/);
 }
});
function browser(qs){
 const listeners={},root={innerHTML:'',classList:{toggle(){}},addEventListener(n,f){listeners[n]=f},querySelectorAll(){return []}};
 const c=vm.createContext({window:{addEventListener(){}},document:{querySelector:()=>root},URL,console,AbortController,setTimeout,clearTimeout,setInterval,clearInterval,ExamReport:R,ExamCore:E,ExamGrade:B,ExamScan:S,graphChoiceHtml:()=>'',graphOptionRegions:require('../public/js/grading-quality.js').graphOptionRegions,provFor:()=> 'p',provById:()=>({name:'模拟',think_kind:'deepseek'}),hasAI:()=>true,GRADING_READ_RULES:'',MATH_RULE:'',LEVEL_RULE:()=>'',testQuestions:qs});
 // 报告用例隔离读卷请求，独立读卷端到端由 exam-reading.test.js 验证。
 c.ExamReading={requiresDrawing:require('../public/js/exam-reading.js').requiresDrawing,run:async(job,{grade,initial})=>initial??B.results(job,await grade(job))};
 for(const name of ['core','exam'])vm.runInContext(fs.readFileSync(path.join(__dirname,'../public/js',name+'.js'),'utf8'),c);
 vm.runInContext('examPersistSoon=()=>{};examSyncBook=async()=>{};examCrop=async()=>"mock";toast=()=>{};Object.assign(exam,{pages:[{n:1,url:"mock",blob:"mock",w:1000,h:1400}],questions:testQuestions,scanned:new Set([1])});',c);
 return {c,root,listeners,click:a=>listeners.click({target:{closest:s=>s==='[data-exam-action]'?{dataset:{examAction:a}}:null}})};
}
test('真实批改流程完成后自动显示报告，切回原卷、再看报告不额外调用AI',async()=>{
 const qs=[sub(1),sub(2,{verdict:'partial',score:{earned_ratio:.25}}),sub(3,{verdict:'blank'})],answers=qs.map(q=>({id:q.id,...q.result}));qs.forEach(q=>{q.status='queued';q.result=null});
 const {c,root,click}=browser(qs),calls=[];
 c.ExamReading=require('../public/js/exam-reading.js');
 c.aiStream=async p=>{
  const read=p.startsWith('你只负责读取'),targets=JSON.parse(p.match(read?/目标：([^\n]+)/:/目标清单[^：]*：([^\n]+)/)[1]);
  calls.push({read,ids:targets.map(t=>t.id)});
  const rows=targets.map(t=>answers.find(a=>a.id===t.id)).map(a=>({...a,legibility:a.verdict==='blank'?'blank':'clear',source:a.verdict==='blank'?'blank':'student_work',ambiguities:[],answer_page:1,answer_box:a.verdict==='blank'?null:[100,100,900,400],whole_area_checked:true,checked_pages:[1]}));
  return read?{answers:rows}:{questions:rows};
 };
 await vm.runInContext('examRun(exam.questions)',c);assert.deepEqual(calls,[{read:false,ids:qs.map(q=>q.id)},{read:true,ids:[qs[2].id]}]);assert.equal(vm.runInContext('exam.view',c),'report');assert.match(root.innerHTML,/逐题评分总览/);assert.doesNotMatch(root.innerHTML,/class="exam-layout"/);
 assert.match(root.innerHTML,/自动分配/);assert.doesNotMatch(root.innerHTML,/未提供/);assert.equal(R.summarize(qs).max,12);assert.equal(R.summarize(qs).earned,5);
 await click('view-editor');assert.match(root.innerHTML,/class="exam-layout"/);await click('view-report');assert.match(root.innerHTML,/逐题批改与修正/);assert.equal(calls.length,2);
});
test('老师手动核对改变作答或结论后清除旧估分和专项分析，仅查看保存则保留',async()=>{
 for(const change of [false,true]){
  const q=question(),{listeners}=browser([q]),patch={question:'计算',stem:'',student_answer:change?'3':'2',correct_answer:'2',explanation:'',hint:'',verdict:change?'wrong':'correct'};
  q.result.manual_score=R.manualScore(q,6);
  const card={dataset:{eqid:q.id},querySelectorAll:()=>Object.entries(patch).map(([k,value])=>({dataset:{edit:k},value}))};
  await listeners.click({target:{closest:s=>s==='[data-exam-act]'?{dataset:{examAct:'save'},closest:()=>card}:null}});
  assert.equal(q.result.verdict,patch.verdict);assert.equal(!!q.result.report,!change);assert.equal(!!q.result.manual_score,!change);
 }
});

const paperScores='第17、18题每题6分，第19、20每题8分，第21、22题每题10分，第23、24题每题12分';
function fullPaper(){
 const rows=[];
 for(let n=1;n<=16;n++)rows.push(question({id:String(n),no:String(n),section:n<=10?'选择题':'填空题',result:result({no:String(n),report:{score:scoring({target_no:String(n),max:3,earned:3,basis:'本题卷面分值'})}})}));
 for(let n=17;n<=24;n++)for(const part of n<20?[1,2]:n===20?[1,2,3]:n===23?['1','2','3(i)','3(ii)']:[1,2,3]){
  const no=`${n}(${part})`.replace(/\((\d+)\((i+)\)\)/,'($1)($2)');
  rows.push(question({id:no,no,section:'解答题',group:String(n),regions:[{page:Math.min(8,n-15),box:[.1,.1,.9,.4]}],result:result({no,report:{summary:'原批改结论',correction:'原解析',score:{max:null,earned:null,earned_ratio:null}}})}));
 }
 return rows;
}
test('集中分值表供后页38个小问共享，嵌套小问分配与报告和PDF一致且不改原批改',()=>{
 const qs=fullPaper(),saved=JSON.stringify(qs),context={...exam(qs),pages:Array.from({length:8},(_,i)=>({n:i+1})),scanned:new Set([1,2,3,4,5,6,7,8]),scoreRules:R.textScoreRules(paperScores,'paper',3)};
 assert.equal(qs.length,38);const s=R.summarize(qs,context);
 assert.equal(s.complete,true);assert.equal(s.max,120);assert.equal(s.scored,38);
 assert.deepEqual(s.rows.filter(r=>r.q.group==='23').map(r=>r.report.score.max),[4,4,2,2]);
 assert.equal(R.summarize(qs,{key:paperScores}).max,120);
 assert.equal(R.summarize(qs,{pages:[{n:3,scoreText:paperScores}]}).max,120);
 const pdf=require('../public/js/exam-pdf.js').scoring(context);assert.equal(pdf.total,'全卷参考得分：120 / 120');assert.equal(pdf.summary.max,s.max);
 assert.match(R.html(context),/120 <small>\/ 120/);assert.equal(JSON.stringify(qs),saved);
 assert.deepEqual(R.textScoreRules('1～10题每小题3分，11—16题每题2分').map(r=>r.max),[...Array(10).fill(3),...Array(6).fill(2)]);
 assert.deepEqual(R.textScoreRules('解答题共72分，满分120分，第19、20每题8ピート0分'),[]);
});
test('共享分值遇冲突、重复题型、缺小问仍待核对；更新参考要求可给旧结果本地补分',async()=>{
 const qs=[1,2,3].map(n=>sub(n,{score:{group:null}})),saved=JSON.stringify(qs),rules=R.textScoreRules('第24题（本题12分）','paper',3);
 for(const context of [{scoreRules:[...rules,...R.textScoreRules('第24题（本题15分）')]},{key:'全卷满分120分'}])assert.equal(R.summarize(qs,context).scored,0);
 assert.equal(R.summarize([qs[0],qs[2]],{scoreRules:rules}).scored,0);
 const duplicateSection=qs.map(q=>({...q,id:q.id+'other',section:'另一题型'}));assert.equal(R.summarize([...qs,...duplicateSection],{scoreRules:rules}).scored,0);
 assert.equal(R.summarize([...qs,...duplicateSection],{scoreRules:rules.map(r=>({...r,section:'解答题'}))}).scored,3);
 const {c,root,listeners,click}=browser(qs);c.aiStream=()=>assert.fail('补充教师分值不应调用AI');
 await listeners.change({target:{id:'examKey',value:'第24题（本题12分）'}});
 await click('view-report');assert.match(root.innerHTML,/12 <small>\/ 12/);
 await click('scores');assert.match(vm.runInContext('exam.message',c),/已有分值已应用/);assert.equal(JSON.stringify(qs),saved);
 // 旧的有文字层PDF从原文件本地恢复分值，无需图片识别。
 const old=browser(qs);old.c.aiStream=()=>assert.fail('PDF文字层已有分值，不应调用AI');
 vm.runInContext('exam.pages[0].source="pdf";exam.pages[0].sourcePage=0;exam.sources=[{id:"pdf",kind:"pdf",file:{arrayBuffer:async()=>new Uint8Array()}}];ensurePdf=async()=>{};window.pdfjsLib={getDocument:()=>({promise:Promise.resolve({getPage:async()=>({getTextContent:async()=>({items:[{str:"第24题（本题12分）"}]})}),destroy:async()=>{}})})};',old.c);
 await old.click('scores');assert.equal(vm.runInContext('ExamReport.summarize(exam.questions,exam).max',old.c),12);assert.equal(JSON.stringify(qs),saved);
});

test('批改只附目标题组分值，保留冲突依据，修改教师要求或题型后立即更新',()=>{
 const a=question({id:'a',no:'19(1)',section:'甲'}),b=question({id:'b',no:'19(2)',section:'乙'}),other=question({id:'c',no:'20',section:'甲'}),{c}=browser([a,b,other]);
 vm.runInContext('exam.scoreRules=[{target_no:"19",max:8,basis:"第19题8分",section:"甲"},{target_no:"19",max:10,basis:"第19题10分",section:"乙"}];exam.key="第19题（本题12分），第20题（本题5分）";',c);
 const rules=()=>JSON.parse(vm.runInContext('JSON.stringify(examScoresFor([exam.questions[0]]))',c));
 assert.deepEqual(rules().map(r=>r.max),[8]);
 vm.runInContext('exam.questions[1].section="甲";',c);assert.deepEqual(rules().map(r=>r.max),[8,12]);
 vm.runInContext('exam.key="第19题（本题15分）";',c);assert.deepEqual(rules().map(r=>r.max),[8,15]);
});

test('明确嵌套小问分值优先于分配，报告与原卷 PDF 使用相同分数',()=>{
 const qs=['1)(i','1)(ii',2].map(n=>sub(n));
 const ctx={...exam(qs),pages:[{n:1,scoreText:'24(1)（5分）\n24(2)（7分）'}],key:'第24(1)(i)题满分2分'};
 const P=require('../public/js/exam-pdf.js'),summary=R.summarize(qs,ctx);
 assert.equal(summary.complete,true);
 assert.equal(summary.max,12);
 assert.deepEqual(summary.rows.map(r=>r.report.score.max),[2,3,7]);
 assert.deepEqual([...P.scoring(ctx).rows.values()].map(P.scoreLabel),['2 / 2','3 / 3*','7 / 7']);
 const conflict=R.summarize(qs,{...ctx,key:'第24(1)题满分6分'});
 assert.equal(conflict.complete,false);
 assert.equal(conflict.scored,0);
});

test('同帧批改结果合并刷新，直接刷新取消旧任务，后台仍刷新且完成立即显示报告',async()=>{
 const qs=[sub(1),sub(2),sub(3)],{c,root}=browser(qs),frames=new Map(),timers=new Map();let next=0,renders=0,html='';
 Object.defineProperty(root,'innerHTML',{get:()=>html,set:v=>{html=v;renders++}});
 c.requestAnimationFrame=fn=>{const id=++next;frames.set(id,fn);return id};c.cancelAnimationFrame=id=>frames.delete(id);
 c.setTimeout=fn=>{const id=++next;timers.set(id,fn);return id};c.clearTimeout=id=>timers.delete(id);
 vm.runInContext('examRenderSoon();examRenderSoon();examRenderSoon();',c);
 assert.equal(frames.size,1);assert.equal(timers.size,1);assert.equal(renders,0);
 const stale=[...frames.values()][0];stale();assert.equal(renders,1);assert.equal(frames.size,0);assert.equal(timers.size,0);
 vm.runInContext('examRenderSoon();renderExam();',c);stale();assert.equal(renders,2);assert.equal(frames.size,0);
 vm.runInContext('examRenderSoon();',c);[...timers.values()][0]();assert.equal(renders,3);assert.equal(frames.size,0);
 const answers=qs.map(q=>({id:q.id,...q.result}));qs.forEach(q=>{q.status='queued';q.result=null});
 c.aiStream=async p=>({questions:answers.filter(a=>p.includes(JSON.stringify(a.id)))});const before=renders;
 await vm.runInContext('examRun(exam.questions)',c);
 assert.equal(renders-before,2);assert.ok(qs.every(q=>q.status==='done'));assert.match(html,/逐题评分总览/);
 assert.equal(frames.size,0);assert.equal(timers.size,0);
});

function scoreForm(env,q,max='',earned=''){
 const fields={max:{value:max,defaultValue:max},earned:{value:earned,defaultValue:earned}},error={textContent:''};
 const editor={open:true,dataset:{scoreVerdict:q.result?.verdict},querySelector:s=>s==='[data-score-error]'?error:fields[s.includes('"max"')?'max':'earned'],querySelectorAll:()=>Object.values(fields)};
 const click=a=>env.listeners.click({target:{closest:s=>s==='[data-exam-action]'?{dataset:{examAction:a,reportQid:q.id},closest:()=>editor}:null}});
 return {fields,error,editor,click};
}
test('手动分值优先于自动分配，整卷分值冲突不覆盖教师输入；恢复后的报告与PDF使用同一分数',()=>{
 const qs=[sub(1),sub(2),sub(3)],before=JSON.stringify(qs.map(q=>q.result.report));
 qs[0].result.manual_score=R.manualScore(qs[0],2);
 let s=R.summarize(qs);assert.deepEqual(s.rows.map(r=>r.report.score.max),[2,5,5]);assert.equal(s.complete,true);assert.equal(s.earned,12);
 qs[1].result.report.score.group.max=15;
 s=R.summarize(qs);assert.equal(s.scored,1);assert.equal(s.rows[0].report.score.earned,2);assert.equal(s.complete,false);
 for(const q of qs)q.result.manual_score=R.manualScore(q,4);
 const restored=JSON.parse(JSON.stringify(qs)),p=require('../public/js/exam-pdf.js'),pdf=p.scoring(exam(restored));
 assert.equal(pdf.total,'全卷参考得分：12 / 12');assert.deepEqual([...pdf.rows.values()].map(p.scoreLabel),['4 / 4','4 / 4','4 / 4']);
 assert.match(R.html(exam(restored)),/修改分值/);assert.match(R.html(exam(restored)),/教师手动填写/);
 qs[1].result.report.score.group.max=12;assert.equal(JSON.stringify(qs.map(q=>q.result.report)),before);
 const single=question();single.result.manual_score=R.manualScore(single,7);
 assert.equal(R.summarize([single],{key:'第1题（本题10分）'}).earned,7);
 // 教师输入也不能绕过重复题号或父子重叠的保护。
 assert.equal(R.summarize([single,{...single,id:'dup'}]).scored,0);
 assert.equal(R.summarize([single,question({id:'child',no:'1(1)'})]).scored,0);
 single.no='2';assert.equal(R.summarize([single]).scored,0);
});
test('分值旁保存、联动得分、校验、取消及恢复自动值均不调用AI，也不更改批改结论',async()=>{
 const q=question(),env=browser([q]),form=scoreForm(env,q,'8');env.c.aiStream=()=>assert.fail('手动分值不应调用AI');
 vm.runInContext('exam.view="report";',env.c);
 env.listeners.input({target:{dataset:{scoreField:'max'},value:'8',closest:()=>form.editor}});assert.equal(form.fields.earned.value,'8');
 await form.click('score-save');assert.equal(q.result.manual_score.max,8);assert.equal(q.result.verdict,'correct');assert.equal(q.result.report.score.max,5);assert.match(env.root.innerHTML,/8 <small>\/ 8/);
 form.fields.max.value='9';form.fields.earned.value='9';await form.click('score-cancel');assert.equal(form.editor.open,false);assert.equal(form.fields.max.value,'8');assert.equal(q.result.manual_score.max,8);
 await form.click('score-reset');assert.equal(q.result.manual_score,undefined);assert.match(env.root.innerHTML,/5 <small>\/ 5/);
 for(const value of ['', '-1','0','10001','bad']){form.fields.max.value=value;await form.click('score-save');assert.ok(form.error.textContent);assert.equal(q.result.manual_score,undefined)}
 env.c.duplicate=question({id:'duplicate'});vm.runInContext('exam.questions.push(duplicate)',env.c);
 form.fields.max.value='5';await form.click('score-save');assert.match(form.error.textContent,/题号重复/);assert.equal(q.result.manual_score,undefined);
});
test('部分正确、空白与待核对分别保存合法得分，进度持久化保留教师分值，重批清除旧分值',async()=>{
 const q=question({result:result({verdict:'partial'})});
 for(const values of [[5,6],[5,-1],[5,0],[5,5]])assert.throws(()=>R.manualScore(q,...values),/得分/);
 q.result.manual_score=R.manualScore(q,5,2.5);assert.equal(R.summarize([q]).earned,2.5);
 q.result.manual_score=R.manualScore(q,5);assert.equal(R.summarize([q]).scored,0);assert.equal(R.summarize([q]).rows[0].report.score.max,5);
 const review=question({result:result({verdict:'review'})});review.result.manual_score=R.manualScore(review,6,4);assert.equal(R.summarize([review]).scored,0);assert.equal(review.result.manual_score.earned,null);
 const blank=question({result:result({verdict:'blank',student_answer:''})});blank.result.manual_score=R.manualScore(blank,4);assert.equal(R.summarize([blank]).earned,0);
 q.result.manual_score=R.manualScore(q,5,2.5);const {c}=browser([q]);let stored;
 c.testDb={transaction:()=>{const tx={objectStore:()=>({put(data){stored=JSON.parse(JSON.stringify(data));setImmediate(()=>tx.oncomplete())}})};return tx}};
 vm.runInContext('exam.owner="teacher";examDatabase=async()=>testDb;',c);await vm.runInContext('examPersist()',c);
 assert.equal(R.summarize(stored.questions).earned,2.5);
 // 重批替换结果时不会继承教师给上一份作答填写的分值。
 const fresh=E.applyResult(q,result({verdict:'partial',report:{score:scoring({earned:1})}}));
 assert.equal(fresh.manual_score,undefined);assert.equal(R.summarize([{...q,result:fresh}]).earned,1);
});
