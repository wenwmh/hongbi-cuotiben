"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const Q=require("../public/js/grading-quality.js");
const item=(no,page,verdict="correct",extra={})=>({no,page,verdict,question:`计算第 ${no} 题的结果 x+2y`,student_answer:"5",correct_answer:"5",...extra});

test("看不清或无效判定不再默认为错题",()=>{
  for(const x of [item("1",1,"wrong",{review_needed:true}),item("2",1,"unknown"),item("3",1,"review")]){
    const q=Q.normalizeGradingQuestion(x);assert.equal(q.verdict,"review");assert.equal(Q.isGradedWrong(q),false);assert.ok(q.review_reason);
  }
  assert.equal(Q.normalizeGradingQuestion(item("1",1,"wrong",{review_needed:"false"})).verdict,"wrong");
});
test("待核对单列，已判分母不会包含未确定的结论",()=>{
  assert.deepEqual(Q.gradingStats([item("1",1),item("2",1,"wrong"),item("3",1,"review")]),{correct:1,total:3,graded:2,pending:1,wrong:1});
  assert.equal(Q.gradingStats([item("1",1,"review")]).graded,0);
});
test("格式归一不能抹掉正负号和不等号",()=>{
  assert.notEqual(Q.gradingText("$x^{2m+n}$"),Q.gradingText("$x^{2m-n}$"));
  assert.notEqual(Q.gradingText("a<b"),Q.gradingText("a>b"));
  assert.notEqual(Q.gradingText("(1,23)"),Q.gradingText("(12,3)"));
  assert.notEqual(Q.gradingText("1.2"),Q.gradingText("12"));
  assert.equal(Q.gradingNo("第 ２４（１）题"),"24(1)");
});
test("重拍页数学步骤相同而排版不同不会制造待核对",()=>{
  const a=item("24(1)",6,"correct",{student_answer:"解：原式 $=x+1=3$，所以 $x=2$",correct_answer:"2"});
  const b=item("24(1)",8,"correct",{student_answer:"解：(1)原式 $x+1=3$，所以 $x=2$",correct_answer:"答案为 $2$"});
  const r=Q.reconcileGrading([a,item("24(2)",6),b,item("24(2)",8)],{merge:true});
  assert.equal(r.questions.length,2);assert.equal(r.questions[0].verdict,"correct");
});
test("第8页与第9页之间保留跨页上下文，所有请求最多8页",()=>{
  const pages=Array.from({length:12},(_,i)=>({n:i+1}));
  for(const focus of [8,9]){const ns=Q.gradingContext(pages,focus).map(p=>p.n);assert.ok(ns.includes(8)&&ns.includes(9));assert.ok(ns.length<=8)}
  assert.deepEqual(Q.gradingContext(pages,99),[]);
});
test("重拍同一页时合并计数并保留来源",()=>{
  const qs=[item("24(1)",6),item("24(2)",6),item("24(1)",8),item("24(2)",8)];
  const r=Q.reconcileGrading(qs,{merge:true});assert.equal(r.questions.length,2);assert.equal(r.notes.length,1);
  assert.deepEqual(r.questions[0].source_pages,[6,8]);assert.equal(r.questions[0].verdict,"correct");
});
test("重拍页抄错一个符号造成不同结论时不靠投票强判",()=>{
  const qs=[item("24(1)",6,"wrong",{question:"若 x²+y²-6x-8y+25=0，求 x+2y",correct_answer:"11"}),item("24(2)",6),
    item("24(1)",8,"correct",{question:"若 x²+y²+6x-8y+25=0，求 x+2y",correct_answer:"5"}),item("24(2)",8)];
  const r=Q.reconcileGrading(qs,{merge:true});assert.equal(r.questions.length,2);assert.equal(r.questions[0].verdict,"review");
  assert.equal(r.questions[0].review_candidates.length,2);assert.equal(Q.gradingStats(r.questions).pending,1);
});
test("不同学生作答或独立作业不会被静默合并",()=>{
  const a=[item("1",1),item("2",1),item("1",2,"wrong",{student_answer:"C"}),item("2",2,"wrong",{student_answer:"A"})];
  assert.equal(Q.reconcileGrading(a,{merge:true}).questions.length,4);
  assert.equal(Q.reconcileGrading([item("1",1),item("2",1),item("1",2),item("2",2)],{merge:false}).questions.length,4);
});
test("单个相同题号不足以判断整页重复",()=>{
  assert.equal(Q.reconcileGrading([item("6",1),item("6",2)],{merge:true}).questions.length,2);
});
test("未知题号不会被当成相同题合并",()=>{
  assert.equal(Q.reconcileGrading([item("?",1),item("?",1),item("?",2),item("?",2)],{merge:true}).questions.length,4);
});

function browserCode(){
  const listeners=[];const context=vm.createContext({document:{addEventListener:(name,fn)=>listeners.push([name,fn])},window:{},setTimeout,clearTimeout,setInterval,clearInterval,URL,AbortController,TextDecoder,console});
  for(const name of ["core","grading-quality","ai","grade"])vm.runInContext(fs.readFileSync(path.join(__dirname,"../public/js",name+".js"),"utf8"),context,{filename:name+".js"});
  return context;
}
test("参考题图随学生作答进入实际批改请求，并标清用途",async()=>{
  const c=browserCode();c.sent=[];
  vm.runInContext('prepImage=async()=>({w:1950,h:2600});aiStream=async(prompt,o)=>{sent.push({prompt,images:o.images});return {questions:[{no:"1",question:"题目",verdict:"wrong",review_needed:true,review_reason:"字母不清"}]}}',c);
  const result=await vm.runInContext('gradeFocusPage({pages:[{n:2,blob:"student"}],focus:2,text:"作答",opts:{merge:true,grade:"初二",teacherText:"完成第1题"},references:[{blob:"teacher"}],prov:"p"})',c);
  assert.deepEqual(Array.from(c.sent[0].images),["student","teacher"]);assert.match(c.sent[0].prompt,/教师题目参考图/);assert.match(c.sent[0].prompt,/完成第1题/);
  assert.equal(result.questions[0].verdict,"review");assert.equal(result.questions[0].page,2);
});
test("续批恢复完整题并按规范化题号去重",async()=>{
  const c=browserCode();c.calls=0;
  vm.runInContext('prepImage=async()=>({w:1950,h:2600});aiStream=async()=>{calls++;if(calls===1)throw {code:"invalid_json",raw:\'{"questions":[{"no":"第 １ 题","question":"甲","verdict":"correct"},{\'};return {questions:[{no:"1",question:"甲","verdict":"correct"},{no:"2",question:"乙","verdict":"wrong"}]}}',c);
  const r=await vm.runInContext('gradeFocusPage({pages:[{n:1,blob:"student"}],focus:1,text:"",opts:{merge:false},prov:"p"})',c);
  assert.equal(r.questions.length,2);assert.equal(r.partial,false);assert.equal(c.calls,2);
});
test("超过图片上限明确报错，不静默丢参考题",async()=>{
  const c=browserCode();await assert.rejects(vm.runInContext('gradeFocusPage({pages:Array.from({length:8},(_,i)=>({n:i+1})),references:Array.from({length:13},()=>({})),focus:1,opts:{}})',c),e=>e.code==="images");
});
test("待核对题不能通过手动加入按钮绕过保护收入错题本",async()=>{
  const c=browserCode();assert.equal(await vm.runInContext('addToBook({verdict:"review"},{},false)',c),false);
});
