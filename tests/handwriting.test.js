"use strict";
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const H=require('../public/js/handwriting.js');
const first='$C(\\frac{\\sqrt{5}-1}{2},-1)$',second='$C(\\frac{\\sqrt{5}+1}{2},-1)$';
const item=()=>({no:'16(2)',page:1,verdict:'wrong',question:'点 C 的坐标',student_answer:first,correct_answer:second,box:[.08,.48,.94,.65],error_box:[.27,.57,.6,.61]});
const page={n:1,w:1000,h:1500,blob:'original'};
const reading=(extra={})=>({no:'16(2)',student_answer:second,legibility:'clear',ambiguities:[],answer_box:[290,670,600,710],...extra});
const options=(extra={})=>({q:item(),pages:[page],provider:'p',effort:3,makeCrop:async()=>'closeup',...extra});

test('手写复核只针对近似短答案，正负号与指数结构不能被归一化抹掉',()=>{
 assert.equal(H.shouldReview(item()),true);assert.equal(H.shouldReview({...item(),student_answer:'A',correct_answer:'B'}),false);
 assert.equal(H.shouldReview({...item(),student_answer:'这份证明只写了一半'}),false);
 assert.notEqual(H.key('x^{2+1}'),H.key('x^2+1'));assert.notEqual(H.key('(1,23)'),H.key('(12,3)'));
 assert.equal(H.key('√5+1'),H.key('\\sqrt{5}+1'));
});
test('独立复读不传旧作答、标准答案、教师答案图，改读后才重新批改',async()=>{
 const calls=[];const q=item(),o=options({q,opts:{key:'TEACHER_ANSWER_SENTINEL'},references:[{blob:'teacher'}],ask:async(prompt,opt)=>{
  calls.push({prompt,opt});return calls.length===1?reading():{questions:[{no:q.no,verdict:'correct',question:q.question,student_answer:second,correct_answer:second}]};
 }});
 const r=await H.verify(o);
 assert.equal(calls.length,2);assert.ok(!calls[0].prompt.includes(first));assert.ok(!calls[0].prompt.includes(second));assert.ok(!calls[0].prompt.includes('TEACHER_ANSWER_SENTINEL'));
 assert.deepEqual(calls[0].opt.images,['original','closeup']);assert.ok(calls[1].opt.images.includes('teacher'));assert.equal(calls[1].opt.effort,3);
 assert.equal(r.verdict,'correct');assert.equal(r.student_answer,second);assert.equal(r.error_box,null);assert.equal(r.reading_review.status,'corrected');assert.equal(q.student_answer,first);
 assert.equal(r.box[3],.71);assert.deepEqual(r.answer_box,[.29,.67,.6,.71]);
});
test('复读确认原识别时保留真实错题并修正作答位置',async()=>{
 let calls=0;const r=await H.verify(options({ask:async()=>{calls++;return reading({student_answer:first})}}));
 assert.equal(calls,1);assert.equal(r.verdict,'wrong');assert.equal(r.reading_review.status,'confirmed');assert.deepEqual(r.error_box,[.29,.67,.6,.71]);
});
test('手动重新识别绕过旧复核与自动复核开关，相同作答也重新判定并替换旧报告',async()=>{
 const q={...item(),verdict:'review',review_needed:true,reading_review:{status:'failed'},report:{old:true}},calls=[];
 const r=await H.verify(options({q,force:true,opts:{reviewHandwriting:false},ask:async(prompt,opt)=>{
  calls.push({prompt,opt});return calls.length===1?reading({student_answer:first}):{questions:[{no:q.no,student_answer:first,correct_answer:first,verdict:'correct',report:{fresh:true}}]};
 }}));
 assert.equal(calls.length,2);assert.ok(!calls[0].prompt.includes(first));assert.ok(!calls[0].prompt.includes(second));
 assert.equal(calls[0].opt.effort,1);assert.equal(calls[1].opt.effort,3);assert.equal(r.verdict,'correct');assert.equal(r.review_needed,false);
 assert.deepEqual(r.report,{fresh:true});assert.equal(q.verdict,'review');assert.equal(q.reading_review.status,'failed');
});
test('符号含糊、题号或位置未确认时待核对，不凭正确答案改字',async()=>{
 for(const raw of [reading({legibility:'uncertain',ambiguities:['+ 或 -']}),reading({ambiguities:['有涂改']}),reading({answer_box:null}),reading({no:'16(1)'})]){
  let calls=0;const r=await H.verify(options({ask:async()=>{calls++;return raw}}));assert.equal(r.verdict,'review');assert.equal(calls,1);assert.equal(r.error_box,null);
 }
});
test('重新批改仍读成别的作答时保留分歧，不强判正确',async()=>{
 let calls=0;const r=await H.verify(options({ask:async()=>++calls===1?reading():{questions:[{no:'16(2)',verdict:'correct',student_answer:first,correct_answer:second}]}}));
 assert.equal(r.verdict,'review');assert.equal(r.reading_review.status,'conflict');assert.equal(r.student_answer,first);
});
test('关闭选项、纯文字、已复读题均不增加请求；网络失败转待核对，取消仍传播',async()=>{
 let calls=0;const ask=async()=>{calls++;throw Error('network')};
 assert.equal(await H.verify(options({opts:{reviewHandwriting:false},ask})).then(x=>x.verdict),'wrong');
 await H.verify(options({pages:[],ask}));await H.verify(options({q:{...item(),reading_review:{status:'confirmed'}},ask}));assert.equal(calls,0);
 assert.equal((await H.verify(options({ask}))).verdict,'review');
 const ctl=new AbortController();await assert.rejects(H.verify(options({signal:ctl.signal,ask:async()=>{ctl.abort();throw {code:'cancelled'}}})),e=>e.code==='cancelled');
});
test('班级与普通按页批改的实际共用流程接入手写复核',async()=>{
 const sent=[],responses=[{questions:[item()]},reading(),{questions:[{...item(),verdict:'correct',student_answer:second}]}];
 const context=vm.createContext({window:{},document:{addEventListener(){},createElement(){return {getContext:()=>({fillRect(){},drawImage(){}})}}},URL,TextDecoder,AbortController,setTimeout,clearTimeout,setInterval,clearInterval,console});
 for(const name of ['core','grading-quality','ai','handwriting','grade'])vm.runInContext(fs.readFileSync(path.join(__dirname,'../public/js',name+'.js'),'utf8'),context);
 context.sent=sent;context.responses=responses;
 vm.runInContext('prepImage=async()=>({w:1000,h:1500});decodeImage=async()=>({width:1000,height:1500});toBlob=async()=>"closeup";aiStream=async(prompt,o)=>{sent.push({prompt,effort:o.effort});return responses.shift()};',context);
 const result=await vm.runInContext('gradeFocusPage({pages:[{n:1,blob:"original"}],focus:1,text:"",opts:{grade:"初二"},prov:"p"})',context);
 assert.equal(result.questions[0].verdict,'correct');assert.equal(result.questions[0].student_answer,second);assert.equal(sent.length,3);
});
