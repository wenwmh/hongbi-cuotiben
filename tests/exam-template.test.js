'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),vm=require('node:vm');
const T=require('../public/js/exam-template.js'),E=require('../public/js/exam-core.js'),R=require('../public/js/exam-report.js');
const root=path.resolve(__dirname,'..'),json=x=>JSON.parse(JSON.stringify(x));
const question=(no='19(1)')=>({id:'q'+no,no,section:'解答题',group:'19',stem:'',question:'题目',regions:[{page:1,box:[.1,.2,.9,.8]}],status:'queued',effort:1});
const template=()=>({...T.clean({name:'周练',subject:'数学',grade:'高三',reference:'教师确认的建议标准',entries:[{no:'19(1)',section:'解答题',group:'19',answer:'x=2',criteria:'等价的有效解法均可',max:6,steps:[{label:'建立关系',max:2},{label:'求解',max:4}]}]}),id:'template-one',version:1});
const answer=extra=>({no:'19(1)',question:'题目',student_answer:'2=x',correct_answer:'x=2',verdict:'correct',...extra});
const score=extra=>({max:6,earned:6,scope:'question',target_no:'19(1)',source:'teacher',basis:'教师分值',...extra});
test('公共模板只取白名单，完整题号和题组匹配，坐标不同仍需重新定位；拒绝无依据与步骤总分冲突',()=>{
 const q={...question(),result:{student_answer:'学生私密作答',correct_answer:'模型答案'},student:'姓名',regions:[{page:9,box:[0,0,1,1]}]};
 const d=T.draft([q],{subject:'数学',grade:'高三'});assert.equal(d.entries[0].answer,'');assert.doesNotMatch(JSON.stringify(d),/学生私密|姓名|模型答案|regions/);
 const raw={...template(),student:'姓名',student_answer:'作答',entries:[{...template().entries[0],student_answer:'作答',explanation:'个人错因',regions:[1]}]};
 assert.doesNotMatch(JSON.stringify(T.clean(raw)),/姓名|student|explanation|regions/);
 assert.deepEqual(T.match(template(),[q],{subject:'数学',grade:'高三'}),[]);
 for(const changed of [{...q,no:'19(2)'},{...q,section:'选择题'},{...q,group:'20'}])assert.ok(T.match(template(),[changed],{subject:'数学',grade:'高三'}).length);
 assert.ok(T.match(template(),[q,q],{subject:'数学',grade:'高三'}).length);
 assert.throws(()=>T.clean({...raw,reference:''}),/来源/);
 assert.throws(()=>T.clean({...raw,entries:[{...raw.entries[0],max:8}]}),/步骤分之和/);
});
test('本地校验拦截满分、判分和步骤矛盾，缺分不乱猜，不按答案字符串排斥等价写法',()=>{
 const q=question(),t=template(),context={subject:'数学',grade:'高三'};
 const run=raw=>T.validate(q,E.applyResult(q,T.prepare(raw)),{template:t,questions:[q],context});
 const good=run(answer({report:{score:score()}}));assert.equal(good.verdict,'correct');assert.equal(good.local_check.status,'passed');assert.equal(good.template_ref.version,1);
 for(const s of [score({max:8,earned:8}),score({earned:2}),score({earned:-1}),score({steps:[{label:'步骤',max:6,earned:2}]}),score({steps:[{label:'一',max:3,earned:3},{label:'二',max:3,earned:3}]})]){
  const r=run(answer({report:{score:s}}));assert.equal(r.verdict,'review');assert.ok(r.local_check.issues.length);assert.equal(E.canCollect({...q,status:'done',result:r}),false);assert.equal(r.report.score.earned,null);
 }
 const missing=run(answer({verdict:'partial',report:{}}));assert.equal(missing.report.score.max,6);assert.equal(missing.report.score.earned,null);assert.equal(missing.verdict,'partial');
 const duplicate=T.validate(q,good,{questions:[q,{...q,id:'another'}],context});assert.equal(duplicate.verdict,'review');
});
test('模板接口隔离账号、忽略学生字段、拒绝过期修改和删除，修改后旧快照保持版本',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hongbi-template-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const c=vm.createContext({require,__dirname:root,console,Buffer,URL,AbortController,fetch:()=>assert.fail('模板操作不调用 AI'),setTimeout,clearTimeout,setInterval:()=>({unref(){}}),process:{env:{DATA_DIR:dir,SECRET_KEY:'test-only'},on(){}}});
 vm.runInContext(fs.readFileSync(path.join(root,'server.js'),'utf8').split('const server = http.createServer')[0]+`\nrequireTeacher=req=>{if(req.owner==='student')throw Error('需要教师账号');return {id:req.owner}};readBody=async req=>req.body;save=()=>{globalThis.persisted=JSON.stringify(db)};globalThis.subject={routes,db};`,c);
 const {routes,db}=c.subject,call=(method,url,body={},owner='teacher',id)=>routes.find(r=>r.method===method&&r.re.test(url)).fn({owner,body},{},{id});
 assert.deepEqual(json((await call('GET','/api/exam/templates')).templates),[]);
 const a=(await call('POST','/api/exam/templates',{...template(),student_answer:'PRIVATE'})).template,snapshot=json(a);
 assert.equal(a.version,1);assert.equal(a.user_id,undefined);assert.doesNotMatch(JSON.stringify(a),/PRIVATE/);
 assert.deepEqual(json((await call('GET','/api/exam/templates',{},'other')).templates),[]);
 await assert.rejects(call('GET','/api/exam/templates/'+a.id,{},'other',a.id),/没有这份/);
 await assert.rejects(call('POST','/api/exam/templates',template(),'student'),/教师/);
 const b=(await call('PATCH','/api/exam/templates/'+a.id,{...a,name:'新标准'},'teacher',a.id)).template;assert.equal(b.version,2);assert.equal(snapshot.version,1);assert.equal(snapshot.name,'周练');
 await assert.rejects(call('PATCH','/api/exam/templates/'+a.id,a,'teacher',a.id),/别处修改/);
 await assert.rejects(call('DELETE','/api/exam/templates/'+a.id,{version:1},'teacher',a.id),/别处修改/);
 const listed=(await call('GET','/api/exam/templates')).templates[0];assert.equal(listed.entries,undefined);
 const invalid={...b,entries:[{...b.entries[0],max:20}]};await assert.rejects(call('PATCH','/api/exam/templates/'+a.id,invalid,'teacher',a.id),/步骤分之和/);assert.equal(db.exam_templates[0].version,2);
 await call('DELETE','/api/exam/templates/'+a.id,{version:2},'teacher',a.id);assert.equal(JSON.parse(c.persisted).exam_templates.length,0);assert.equal(snapshot.entries[0].max,6);
});
function browser(){
 const nodes=new Map(),listeners={},node=s=>{if(!nodes.has(s))nodes.set(s,{innerHTML:'',textContent:'',checked:true,addEventListener(n,f){(listeners[n]||=[]).push(f)},querySelector:()=>null,querySelectorAll:()=>[],scrollIntoView(){}});return nodes.get(s)};
 const c=vm.createContext({console,window:{addEventListener(){}},document:{querySelector:node},URL,AbortController,setTimeout,clearTimeout,setInterval,clearInterval,ExamTemplate:T,ExamCore:E,ExamReport:R,ExamScan:require('../public/js/exam-scan.js'),ExamGrade:require('../public/js/exam-grade.js'),graphOptionRegions:()=>[],GRADING_READ_RULES:'',MATH_RULE:'',LEVEL_RULE:()=>'',provFor:()=> 'p',provById:()=>({id:'p',vision:true,think_kind:'deepseek'}),testTemplate:template(),testQuestion:question()});
 // 本文件只验证公共模板隔离；作答读取的完整流程由专门用例验证。
 c.ExamReading={requiresDrawing:require('../public/js/exam-reading.js').requiresDrawing,run:async(job,{grade,initial})=>initial??c.ExamGrade.results(job,await grade(job))};
 for(const file of ['core','exam','exam-template-ui'])vm.runInContext(fs.readFileSync(path.join(root,'public/js',file+'.js'),'utf8'),c);
 vm.runInContext(`me={id:'teacher',prefs:{}};renderExam=()=>{};examPersistSoon=()=>{};examCrop=async()=> 'crop';examSyncBook=async()=>{};Object.assign(exam,{owner:'teacher',subject:'数学',grade:'高三',pages:[{n:1,blob:'synthetic'}],questions:[testQuestion]});examTemplateResetUi();`,c);
 return {c,node,listeners,run:s=>vm.runInContext(s,c)};
}
test('实际批改开启后仅附对应公共标准、无额外请求；关闭走原路径，题组变更阻止调用；个人修正不写模板',async()=>{
 const b=browser();let calls=0,prompt='';b.c.aiStream=async p=>{calls++;prompt=p;return {questions:[answer({id:'q19(1)',report:{score:score({earned:2})}})]}};
 b.run('exam.trial={enabled:true,confirmed:testTemplate}');await b.run('examRun(exam.questions)');assert.equal(calls,1);assert.match(prompt,/同卷公共标准/);assert.equal(b.run('exam.questions[0].result.verdict'),'review');
 const old=json(b.run('exam.questions[0].result'));b.run('exam.trial.confirmed={...testTemplate,version:2};');assert.deepEqual(json(b.run('exam.questions[0].result')),old);
 b.run('exam.trial.enabled=false');await b.run('examRun(exam.questions)');assert.equal(calls,2);assert.doesNotMatch(prompt,/同卷公共标准/);assert.equal(b.run('exam.questions[0].result.verdict'),'correct');
 b.run('exam.trial.enabled=true;exam.questions[0].group="20"');await b.run('examRun(exam.questions)');assert.equal(calls,2);assert.match(b.run('exam.message'),/题组/);
 b.run('exam.questions[0].group="19";exam.questions[0].result.student_answer="只修正本学生字迹";');b.c.api=()=>assert.fail('打开公共标准编辑不保存学生修正');await b.run('examTemplateAction("question",exam.questions[0].id)');assert.doesNotMatch(JSON.stringify(b.run('examTemplateUi.draft')),/只修正本学生/);
});
test('模板进度随当前账号保存；切换账号时丢弃迟到的旧账号恢复',async()=>{
 const b=browser();let release;b.c.restoreGate=new Promise(r=>release=r);b.c.savedDraft={pages:[],questions:[],trial:{enabled:true,confirmed:template()}};
 b.run(`examDatabase=async()=>({transaction:()=>({objectStore:()=>({get(){const req={};restoreGate.then(()=>{req.result=savedDraft;req.onsuccess()});return req}})})})`);
 const pending=b.run('examRestore("teacher")');await Promise.resolve();b.run('exam.owner="other";exam.trial={enabled:false,confirmed:null}');release();await pending;assert.equal(b.run('exam.trial.confirmed'),null);assert.equal(b.run('exam.owner'),'other');
});

test('缺解析题不参与读取、批改或重读；仅跳过不算零分，补齐后只继续未完成题',async()=>{
 const b=browser(),targets=[];b.c.ExamReading=require('../public/js/exam-reading.js');
 b.run(`exam.questions.push({...testQuestion,id:'q19(2)',no:'19(2)',regions:[{page:1,box:[.1,.8,.9,.95]}]});exam.trial={enabled:true,confirmed:testTemplate,skipped:[{...testTemplate.entries[0],no:'19(2)',answer:'',criteria:'',steps:[]}]}`);
 b.c.aiStream=async prompt=>{
  const read=prompt.startsWith('你只负责读取'),label=read?'目标：':'目标清单（坐标为相应整页左上起0至1000，仅供定位，须回看原图核实）：',start=prompt.indexOf(label)+label.length;
  const qs=JSON.parse(prompt.slice(start).split('\n')[0]);targets.push({read,nos:qs.map(q=>q.no)});
  return read?{answers:qs.map(q=>({id:q.id,no:q.no,student_answer:'2=x',legibility:'clear',source:'student_work',ambiguities:[],answer_page:1,answer_box:[200,200,400,300],checked_pages:[1]}))}:{questions:qs.map(q=>answer({id:q.id,no:q.no,student_answer:'2=x',legibility:'clear',source:'student_work',ambiguities:[],answer_page:1,answer_box:[200,200,400,300],report:{score:score({target_no:q.no})}}))};
 };
 assert.match(b.run('examGradePlanHtml()'),/待批 1 个小问/);assert.match(b.run('examQuestionHtml(exam.questions[1],1,[])'),/已跳过·解析待补充/);
 const untouched=json(b.run('exam.questions[1]'));await b.run('examRun(exam.questions)');assert.deepEqual(targets,[{read:false,nos:['19(1)']}]);assert.deepEqual(json(b.run('exam.questions[1]')),untouched);assert.match(b.run('exam.message'),/已跳过 1 题/);
 const summary=R.summarize(json(b.run('exam.questions')),{subject:'数学',grade:'高三'});assert.equal(summary.complete,false);assert.equal(summary.stats.unfinished,1);assert.equal(summary.rows[1].report.score.earned,null);assert.equal(summary.stats.wrong,0);
 await b.run('examRun([exam.questions[1]])');await b.run('examReread(exam.questions[1])');assert.equal(targets.length,1);assert.match(b.run('exam.message'),/不会发起 AI 请求/);
 const old=json(b.run('exam.questions[0].result'));b.run(`exam.trial.confirmed.entries.push({...testTemplate.entries[0],no:'19(2)'});exam.trial.skipped=[]`);await b.run('examRun(exam.questions.filter(q=>q.status!=="done"))');assert.deepEqual(targets.slice(1),[{read:false,nos:['19(2)']}]);assert.deepEqual(json(b.run('exam.questions[0].result')),old);
 // 全部跳过时连计划和接口校验都不执行，历史成绩保持原样。
 b.run('exam.trial.skipped_source={...exam.trial.confirmed};delete exam.trial.skipped_source.entries;exam.trial.skipped=exam.trial.confirmed.entries.map(e=>({...e,answer:"",criteria:""}));exam.trial.confirmed=null');const completed=json(b.run('exam.questions'));b.c.api=()=>assert.fail('全部跳过不写模板');await b.run('examRun(exam.questions)');await b.run('examReread(exam.questions[0])');assert.equal(targets.length,2);assert.deepEqual(json(b.run('exam.questions')),completed);
});

test('公共标准输入即时保留；保存才更新模板，沿用原版本不重复生成版本',async()=>{
 const b=browser(),draft=template();b.c.publicDraft=draft;b.run('examTemplateUi.draft=publicDraft');
 const input={dataset:{templateField:'answer'},value:'新的公共答案',closest:()=>({dataset:{templateIndex:'0'}})};
 for(const handler of b.listeners.input||[])handler({target:input});
 assert.equal(b.run('examTemplateUi.draft.entries[0].answer'),'新的公共答案');
 const unchanged=json(b.run('exam.questions'));let posts=0;
 b.c.api=async(method,url,body)=>{if(method==='GET')return {template:template()};posts++;return {template:{...body,id:draft.id,version:2}}};
 await b.run('examTemplateAction("apply")');assert.equal(posts,1);assert.equal(b.run('exam.trial.confirmed.version'),2);assert.deepEqual(json(b.run('exam.questions')),unchanged);
 b.run('examTemplateUi.draft=testTemplate');await b.run('examTemplateAction("apply")');assert.equal(posts,1);assert.equal(b.run('exam.trial.confirmed.version'),1);
 b.run('examTemplateUi.draft=null;examTemplateUi.selected=testTemplate.id');await b.run('examTemplateAction("load")');assert.equal(posts,1);assert.equal(b.run('examTemplateUi.draft'),null);assert.equal(b.run('exam.trial.confirmed.id'),draft.id);
});
