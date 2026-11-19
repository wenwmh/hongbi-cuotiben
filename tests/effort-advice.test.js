"use strict";
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const E=require('../public/js/exam-core.js'),S=require('../public/js/exam-scan.js'),B=require('../public/js/exam-grade.js');
const pages=[1,2].map(n=>({n,blob:'page'+n,w:1000,h:1400,url:'page'+n}));
const raw=(extra={})=>({no:'19(2)',group:'19',section:'解答题',question:'应用题',box:[100,200,900,700],suggested_effort:2,effort_reason:'常规多步应用题',...extra});
const question=(id='a',extra={})=>({...E.scanItems({questions:[raw()]},pages,1,()=>id)[0],...extra});
const json=x=>JSON.parse(JSON.stringify(x));
function browser(qs){
 const listeners={},root={innerHTML:'',addEventListener(n,f){listeners[n]=f},querySelectorAll(){return []}},batch={value:'3'};
 const c=vm.createContext({window:{addEventListener(){}},document:{querySelector:s=>s==='#examBatchEffort'?batch:root},URL,console,AbortController,setTimeout,clearTimeout,setInterval,clearInterval,ExamReport:require('../public/js/exam-report.js'),ExamCore:E,ExamScan:S,ExamGrade:B,
  provFor:()=> 'p',provById:()=>({id:'p',name:'模拟模型',think_kind:'deepseek'}),hasAI:()=>true,graphChoiceHtml:()=>'',testQuestions:qs,testPages:pages});
 for(const n of ['core','exam'])vm.runInContext(fs.readFileSync(path.join(__dirname,'../public/js',n+'.js'),'utf8'),c);
 vm.runInContext('examPersistSoon=()=>{};toast=()=>{};Object.assign(exam,{owner:"teacher",pages:testPages,questions:testQuestions,scanned:new Set([1,2])});',c);
 c.aiStream=()=>assert.fail('建议操作不能额外调用 AI');
 const card=id=>({dataset:{eqid:id}});
 return {c,root,
  clickAction:a=>listeners.click({target:{closest:s=>s==='[data-exam-action]'?{dataset:{examAction:a}}:null}}),
  clickQuestion:(a,id='a')=>listeners.click({target:{closest:s=>s==='[data-exam-act]'?{dataset:{examAct:a},closest:()=>card(id)}:null}}),
  change:(field,value,id='a')=>listeners.change({target:{id:'',dataset:{examField:field},value,hasAttribute:()=>false,closest:()=>card(id)}})
 };
}

test('题号识别同次返回建议与依据，仍关闭思考、默认低强度且不增加请求',async()=>{
 let count=0;
 const records=await S.run({pages,targets:pages,opts:{subject:'数学',grade:'初二'},id:()=> 'a',ask:async(p,o)=>{
  count++;assert.equal(o.effort,0);assert.equal(o.maxTokens,32768);assert.ok(o.images.length<=2);
  assert.match(p,/"grade":"初二"/);assert.match(p,/不要为定档实际求解/);return {head:'new',readable:true,questions:[raw({suggested_effort:3,effort_reason:'多条件综合证明'})]};
 }});
 assert.equal(count,2);for(const r of records){assert.equal(r.questions[0].effort,1);assert.equal(r.questions[0].suggested_effort,3);assert.equal(r.questions[0].effort_reason,'多条件综合证明')}
});
test('缺失、无效或不完整建议不影响定位，也不猜测成高强度',()=>{
 for(const value of [undefined,null,'3',true,0,-1,5,1.5,NaN]){
  const q=question('a',{...E.scanItems({questions:[raw({suggested_effort:value})]},pages,1,()=> 'a')[0]});
  assert.equal(q.suggested_effort,null);assert.equal(q.effort,1);assert.equal(q.regions.length,1);
 }
 assert.equal(E.scanItems({questions:[raw({effort_reason:''})]},pages,1,()=> 'a')[0].suggested_effort,null);
 const unknown=E.scanItems({questions:[raw({suggested_effort:null,effort_reason:'共用条件未见完整'})]},pages,1,()=> 'a')[0];
 assert.equal(unknown.suggested_effort,null);assert.equal(unknown.effort_reason,'共用条件未见完整');
});
test('跨页续题合并较高建议和对应理由，保留已手调的实际强度',()=>{
 const a=question('a',{effort:1,effort_manual:true});
 const [b]=E.scanItems({questions:[raw({suggested_effort:3,effort_reason:'多条件分类讨论',continuation:true})]},pages,2,()=> 'b');
 const [merged]=E.mergeScans([a],[b]);assert.equal(merged.suggested_effort,3);assert.equal(merged.effort_reason,'多条件分类讨论');assert.equal(merged.effort,1);assert.equal(merged.effort_manual,true);
 assert.deepEqual(merged.regions.map(r=>r.page),[1,2]);assert.equal(E.applyEffortSuggestions([merged]),0);
});
test('一键采用保留手动档位、关闭档、已批结果及旧记录未知设置',()=>{
 const qs=[question('auto'),question('manual',{effort:0,effort_manual:true}),question('done',{status:'done',result:{verdict:'correct'}}),question('old',{effort:4})];delete qs[3].effort_manual;
 const before=qs[2].result;assert.equal(E.applyEffortSuggestions(qs),1);assert.deepEqual(qs.map(q=>q.effort),[2,0,1,4]);assert.equal(qs[2].result,before);
 assert.equal(E.applyEffortSuggestions(qs),0);
});
test('采用建议与手动批量调整均不重批；单题采用可覆盖该题手调设置',async()=>{
 const qs=[question('a'),question('b',{effort_manual:true,effort:0,selected:true})],b=browser(qs);
 await b.clickAction('suggest-effort');assert.deepEqual(qs.map(q=>q.effort),[2,0]);
 await b.clickQuestion('suggest-effort','b');assert.equal(qs[1].effort,2);assert.equal(qs[1].effort_manual,true);
 await b.clickAction('batch-effort');assert.equal(qs[1].effort,3);assert.equal(qs[1].effort_manual,true);
 await b.clickAction('suggest-effort');assert.equal(qs[1].effort,3);assert.ok(qs.every(q=>q.status==='queued'&&!q.result));
});
test('手动改强度即使选回低档也保留，修改题号或区域不沿用过期建议',async()=>{
 const q=question(),b=browser([q]);await b.change('effort','1');await b.clickAction('suggest-effort');assert.equal(q.effort,1);assert.equal(q.effort_manual,true);
 await b.change('no','20(1)');assert.equal(q.suggested_effort,null);assert.match(q.effort_reason,/调整/);
 const [fresh]=E.scanItems({questions:[raw()]},pages,1,()=> 'a');E.clearEffortSuggestion(fresh);assert.equal(E.applyEffortSuggestions([fresh]),0);
});
test('采用后合批计划使用建议档位，高档保持单题，原题区域不变',async()=>{
 const qs=[question('a'),question('b',{no:'19(3)'}),question('c',{no:'20',suggested_effort:3,effort_reason:'多条件综合证明'})],b=browser(qs),regions=json(qs.map(q=>q.regions));
 assert.equal(B.plan(qs,pages).length,1);await b.clickAction('suggest-effort');
 assert.deepEqual(B.plan(qs,pages).map(j=>[j.effort,j.questions.length]),[[2,2],[3,1]]);assert.deepEqual(json(qs.map(q=>q.regions)),regions);
 vm.runInContext('renderExam()',b.c);assert.match(b.root.innerHTML,/首轮 2 组.*1 道大题合批/);assert.match(b.root.innerHTML,/建议强度：<strong>高/);
});
test('页面显示建议分布与不确定理由，并转义模型返回文本；接口不可调时禁止采用',async()=>{
 const qs=[question('a',{effort_reason:'<img src=x onerror=alert(1)>'}),question('b',{suggested_effort:null,effort_reason:'题干不全'})],b=browser(qs);
 vm.runInContext('renderExam()',b.c);assert.match(b.root.innerHTML,/中 1 题 · 暂无建议 1 题/);assert.match(b.root.innerHTML,/暂无强度建议 · 题干不全/);
 assert.ok(!b.root.innerHTML.includes('<img src=x'));assert.match(b.root.innerHTML,/&lt;img/);
 b.c.provById=()=>({think_kind:'none'});await b.clickAction('suggest-effort');await b.clickQuestion('suggest-effort');assert.equal(qs[0].effort,1);
});
test('建议、理由、手动标记随账号草稿恢复，旧题无建议也能正常显示',async()=>{
 const q=question('a',{effort:0,effort_manual:true}),b=browser([q]);let saved;
 b.c.URL={createObjectURL:()=> 'blob:test',revokeObjectURL(){}};
 b.c.fakeDb={transaction(){const tx={objectStore:()=>({put:data=>{saved=json(data);queueMicrotask(()=>tx.oncomplete())},get:()=>{const r={result:saved};queueMicrotask(()=>r.onsuccess());return r}})};return tx}};
 vm.runInContext('examDatabase=async()=>fakeDb;',b.c);await vm.runInContext('examPersist()',b.c);await vm.runInContext('examRestore("teacher")',b.c);
 assert.deepEqual(json(vm.runInContext('({s:exam.questions[0].suggested_effort,r:exam.questions[0].effort_reason,m:exam.questions[0].effort_manual,e:exam.questions[0].effort})',b.c)),{s:2,r:'常规多步应用题',m:true,e:0});
 delete saved.questions[0].suggested_effort;delete saved.questions[0].effort_reason;delete saved.questions[0].effort_manual;
 await vm.runInContext('examRestore("teacher")',b.c);vm.runInContext('renderExam()',b.c);assert.match(b.root.innerHTML,/本次未提供建议/);assert.equal(vm.runInContext('exam.questions[0].effort',b.c),0);
});
