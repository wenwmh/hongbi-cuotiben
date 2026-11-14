"use strict";
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm');
const S=require('../public/js/exam-scan.js'),E=require('../public/js/exam-core.js'),R=require('../public/js/exam-report.js');
const root=path.resolve(__dirname,'..'),pages=[1,2,3,4].map(n=>({n,blob:'image'+n}));
const raw=(no,extra={})=>({head:'new',readable:true,questions:[{no,group:'19',section:'解答题',question:'定位摘要',box:[100,200,900,800],...extra}]});
const json=v=>JSON.parse(JSON.stringify(v));
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve}};
function browser(){
 const c=vm.createContext({ExamReport:R,window:{addEventListener(){}},document:{addEventListener(){},querySelector(){return {addEventListener(){}}}},console,URL,TextDecoder,AbortController,setTimeout,clearTimeout,setInterval,clearInterval,Response});
 for(const n of ['core','ai'])vm.runInContext(fs.readFileSync(path.join(root,'public/js',n+'.js'),'utf8'),c);
 vm.runInContext('providers=[{id:"p",vision:true}];me={prefs:{effort:4}};',c);return c;
}
function server(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hongbi-scan-test-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const c=vm.createContext({require,__dirname:root,console,Buffer,URL,TextDecoder,AbortController,fetch:async()=>{throw Error('禁止真实网络调用')},setTimeout,clearTimeout,setInterval:()=>({unref(){}}),process:{version:process.version,env:{DATA_DIR:dir,SECRET_KEY:'fake-test-only-key'},on(){}}});
 const source=fs.readFileSync(path.join(root,'server.js'),'utf8').split('const server = http.createServer')[0];
 vm.runInContext(source+'\nglobalThis.api={requestProvider,buildAIRequest,streamAI,callAI,encrypt,routes,db};requireTeacher=()=>({id:"teacher"});readBody=async req=>req.body;bumpUsage=()=>{};',c);
 const p={id:'p',owner_id:'teacher',type:'openai',base_url:'https://api.deepseek.com',model:'fake-model',vision:true,max_tokens:12345,api_key_enc:c.api.encrypt('fake-secret')};
 c.api.db.providers.push(p);return {c,p,...c.api};
}
function res(){return {chunks:[],writableEnded:false,on(){},writeHead(){},write(s){this.chunks.push(s)},end(s){if(s)this.write(s);this.writableEnded=true},destroy(){this.writableEnded=true},events(){return this.chunks.join('').trim().split('\n').filter(Boolean).map(JSON.parse)}}}
const sse=(chunks)=>new Response(chunks.map(j=>'data: '+JSON.stringify(j)+'\n\n').join('')+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});

test('定位首扫只附当前页小图，固定关闭思考、限长与低强度新题',async()=>{
 assert.deepEqual(S.context(pages,1).map(p=>p.n),[1]);assert.deepEqual(S.context(pages,3).map(p=>p.n),[3]);
 const calls=[],records=await S.run({pages,targets:[pages[2]],provider:'p',id:()=> 'q',ask:async(prompt,o)=>{calls.push({prompt,o});return raw('19(2)',{question:'长'.repeat(200),stem:'不应保存的全文',suggested_effort:4})}});
 assert.equal(calls[0].o.effort,0);assert.equal(calls[0].o.maxTokens,32768);assert.deepEqual(calls[0].o.images,['image3']);
 assert.match(calls[0].prompt,/不解题.*不推导答案/);assert.match(calls[0].prompt,/不要为定档实际求解/);assert.match(calls[0].prompt,/全部选项/);
 assert.equal(records[0].questions[0].effort,1);assert.equal(records[0].questions[0].stem,'');assert.ok(records[0].questions[0].question.length<=80);
});
test('扫描最多四页并发，乱序返回仍按页排序且续题合并正确',async()=>{
 let active=0,peak=0;const gate=deferred(),seen=[];
 const records=await S.run({pages,targets:pages,concurrency:9,id:()=>Math.random().toString(),ask:async(prompt,o)=>{
  active++;peak=Math.max(peak,active);const n=Number(o.images.at(-1).slice(5));seen.push(n);if(n===4)gate.resolve();await gate.promise;active--;
  return raw(n<=2?'19(2)':String(n),{continuation:n===2});
 }});
 assert.equal(peak,4);assert.deepEqual(seen.slice(0,2),[1,2]);assert.deepEqual(records.map(r=>r.page),[1,2,3,4]);
 const merged=E.mergeScans([],records.flatMap(r=>r.questions));assert.deepEqual(merged[0].regions.map(r=>r.page),[1,2]);assert.equal(merged.length,3);
});
test('尊重单页并发，取消后不再派发新页，保留已完成页',async()=>{
 const ctl=new AbortController(),sent=[];
 const records=await S.run({pages,targets:pages,concurrency:1,signal:ctl.signal,id:()=> 'q',ask:async(p,o)=>{sent.push(o.images.at(-1));ctl.abort();return raw('1')}});
 assert.deepEqual(sent,['image1']);assert.equal(records.length,1);assert.equal(records[0].success,true);
 const none=await S.run({pages,targets:pages,signal:ctl.signal,ask:()=>assert.fail('取消后不应请求')});assert.equal(none.length,0);
});
test('首次和手动重试均直接使用32768上限，用量缺失不当0，失败不自动循环',async()=>{
 assert.equal(S.usage({}),null);assert.deepEqual(S.usage({input_tokens:20,output_tokens:3}),{input:20,output:3,total:23,reasoning:null});
 let count=0;const records=await S.run({pages,targets:[pages[0]],retry:true,id:()=> 'q',ask:async(p,o)=>{count++;assert.equal(o.maxTokens,32768);o.onUsage({prompt_tokens:20,completion_tokens:5,total_tokens:25,completion_tokens_details:{reasoning_tokens:0}});throw {code:'invalid_json'}}});
 assert.equal(count,1);assert.equal(records[0].success,false);assert.equal(records[0].retry,true);assert.equal(records[0].usage.total,25);assert.equal(records[0].usage.reasoning,0);assert.match(records[0].error,/重试此页/);
});
test('共用条件隔多页仍附同组最早页，追加续题不更改已批改区域',()=>{
 const [a]=E.scanItems(raw('19(1)'),pages,1,()=> 'a'),[b]=E.scanItems(raw('19(2)'),pages,4,()=> 'b');
 assert.deepEqual(E.contextPages(b,pages,[a,b]).map(p=>p.n),[1,3,4]);
 a.result={verdict:'correct'};const [c]=E.scanItems(raw('19(1)',{continuation:true}),pages,2,()=> 'c');
 assert.equal(E.mergeScans([a],[c]).length,2);assert.deepEqual(a.regions.map(r=>r.page),[1]);
});
test('网页流式与404兼容路径均发送独立输出上限，并回调实际用量',async()=>{
 const c=browser(),sent=[],received=[];c.received=received;
 c.fetch=async(url,o)=>{sent.push(JSON.parse(o.body));return new Response(JSON.stringify({t:'text',d:'{"ok":true}'})+'\n'+JSON.stringify({t:'usage',usage:{prompt_tokens:9,completion_tokens:2,total_tokens:11}})+'\n')};
 await vm.runInContext('aiStream("定位",{provider:"p",effort:0,maxTokens:32768,onUsage:u=>received.push(u)})',c);
 assert.equal(sent[0].effort,0);assert.equal(sent[0].max_tokens,32768);assert.equal(received[0].total_tokens,11);
 c.fetch=async(url,o)=>{sent.push(JSON.parse(o.body));return url.endsWith('/stream')?new Response('',{status:404}):new Response(JSON.stringify({text:'{"ok":true}',usage:{total_tokens:13}}))};
 await vm.runInContext('aiStream("重试",{provider:"p",effort:0,maxTokens:32768,onUsage:u=>received.push(u)})',c);
 assert.deepEqual(sent.slice(1).map(x=>[x.effort,x.max_tokens]),[[0,32768],[0,32768]]);assert.equal(received[1].total_tokens,13);
});
test('请求覆盖严格验证且不污染保存配置，关闭思考与输出上限到达实际请求',t=>{
 const h=server(t),pp=h.requestProvider(h.p,{effort:0,max_tokens:4096}),b=h.buildAIRequest(pp,'定位',[],true).body;
 assert.equal(b.max_tokens,4096);assert.equal(b.thinking.type,'disabled');assert.equal(b.reasoning_effort,undefined);assert.equal(h.p.max_tokens,12345);assert.equal(h.p.effort,undefined);
 assert.equal(h.requestProvider(h.p,{}).max_tokens,12345);
 for(const max_tokens of [null,0,-1,127,32769,1.2,'4096'])assert.throws(()=>h.requestProvider(h.p,{max_tokens}),/输出长度/);
 for(const effort of [null,-1,5,'0',0.5])assert.throws(()=>h.requestProvider(h.p,{effort}),/思考强度/);
});
test('服务端转发最后仅usage的块，忽略思考参数的兼容重试仍保留输出上限',async t=>{
 const h=server(t),sent=[],out=res();let n=0;
 h.c.fetch=async(url,o)=>{sent.push(JSON.parse(o.body));if(n++===0)return new Response(JSON.stringify({error:{message:'unsupported thinking parameter'}}),{status:400,headers:{'content-type':'application/json'}});
  return sse([{choices:[{delta:{content:'{"questions":[]}'}}]},{choices:[],usage:{prompt_tokens:10,completion_tokens:4,total_tokens:14}}]);};
 assert.equal(await h.streamAI(h.requestProvider(h.p,{effort:1,max_tokens:4096}),'普通请求',[],out),true);
 assert.deepEqual(sent.map(x=>x.max_tokens),[4096,4096]);assert.equal(out.events().find(x=>x.t==='usage').usage.total_tokens,14);assert.equal(out.events().at(-1).t,'done');
});
test('DeepSeek拒绝关闭思考时直接报错，不移除参数后重新开启思考',async t=>{
 const h=server(t);let n=0;h.c.fetch=async()=>{n++;return new Response(JSON.stringify({error:{message:'unsupported thinking parameter'}}),{status:400,headers:{'content-type':'application/json'}})};
 const p=h.requestProvider(h.p,{effort:0,max_tokens:4096});
 await assert.rejects(h.streamAI(p,'定位',[],res()),/thinking/);assert.equal(n,1);
 await assert.rejects(h.callAI(p,'定位',[]),/thinking/);assert.equal(n,2);
});
test('达到上限即使JSON完整也标失败，仍保留已返回的用量',async t=>{
 const h=server(t),out=res();h.c.fetch=async()=>sse([{choices:[{delta:{content:'{"questions":[]}'},finish_reason:'length'}],usage:{total_tokens:4096}}]);
 assert.equal(await h.streamAI(h.requestProvider(h.p,{max_tokens:4096}),'定位',[],out),false);
 assert.equal(out.events().find(x=>x.t==='usage').usage.total_tokens,4096);assert.equal(out.events().at(-1).t,'error');
 const c=browser(),received=[];c.received=received;c.fetch=async()=>new Response(out.chunks.join(''));
 await assert.rejects(vm.runInContext('aiStream("定位",{provider:"p",onUsage:u=>received.push(u)})',c),e=>e.code==='ai');assert.equal(received[0].total_tokens,4096);
});
test('两条实际服务路由都使用请求上限，普通JSON返回也转发usage',async t=>{
 const h=server(t),sent=[];h.c.fetch=async(url,o)=>{sent.push(JSON.parse(o.body));return new Response(JSON.stringify({choices:[{message:{content:'{"questions":[]}'}}],usage:{prompt_tokens:8,completion_tokens:3,total_tokens:11}}),{headers:{'content-type':'application/json'}})};
 for(const endpoint of ['/api/ai/stream','/api/ai/chat']){
  const out=res(),result=await h.routes.find(r=>r.re.test(endpoint)).fn({body:{provider_id:'p',prompt:'定位',effort:0,max_tokens:32768}},out);
  assert.equal(endpoint.endsWith('stream')?out.events().find(x=>x.t==='usage').usage.total_tokens:result.usage.total_tokens,11);
 }
 assert.deepEqual(sent.map(x=>[x.max_tokens,x.thinking.type]),[[32768,'disabled'],[32768,'disabled']]);assert.equal(h.p.max_tokens,12345);
});
test('乱序扫描逐页保存后再合并，取消、失败、重试记录均保留',async()=>{
 const c=browser(),gate=deferred(),next=deferred();c.ExamCore=E;c.ExamScan=S;c.testPages=pages.slice(0,2);c.gate=gate;c.next=next;
 vm.runInContext(fs.readFileSync(path.join(root,'public/js/exam.js'),'utf8'),c);
 vm.runInContext('renderExam=()=>{};examStatus=()=>{};examPersistSoon=()=>{};Object.assign(exam,{pages:testPages,owner:"teacher"});',c);
 c.aiStream=async(prompt,o)=>{if(o.images.at(-1)==='image1'){await gate.promise;return raw('19(2)')}next.resolve();return raw('19(2)',{continuation:true})};
 const scan=vm.runInContext('examScan(false)',c);await next.promise;await new Promise(r=>setImmediate(r));
 assert.equal(vm.runInContext('exam.scanRuns.length',c),2);assert.equal(vm.runInContext('exam.scanned.has(2)',c),true);
 gate.resolve();await scan;assert.equal(vm.runInContext('exam.questions.length',c),1);assert.deepEqual(json(vm.runInContext('exam.questions[0].regions.map(r=>r.page)',c)),[1,2]);
 c.aiStream=async()=>{throw {code:'invalid_json'}};vm.runInContext('exam.scanned.delete(2);',c);await vm.runInContext('examScan(false)',c);
 c.aiStream=async()=>raw('20');await vm.runInContext('examScan(true)',c);
 assert.equal(vm.runInContext('exam.scanRuns.length',c),5);assert.equal(vm.runInContext('exam.scanRuns.at(-1).outputLimit',c),32768);
 const html=vm.runInContext('examScanUsageHtml()',c);assert.match(html,/服务商未返回用量/);assert.match(html,/重试/);
});

const compact=(extra={})=>({head:'new',readable:true,questions:[{n:'19(2)',g:'19',s:'解答题',b:[100,200,900,800],e:2,r:'常规多步运算'}],...extra});
const tick=()=>new Promise(r=>setImmediate(r));
test('紧凑字段恢复题号、分组、选项框、强度建议，兼容旧字段并丢弃全文',()=>{
 const short=S.normalize(compact({head:'continuation',questions:[{n:'19(2)',s:'解答题',b:[100,100,700,700],o:[{l:'D',b:[100,700,900,900]}],c:1,e:3,r:'多条件综合证明',w:'注意续题',stem:'不能保存'}]}));
 const [q]=E.scanItems(short,pages,2,()=> 'q');assert.equal(q.no,'19(2)');assert.equal(q.group,'19');assert.equal(q.continuation,true);assert.equal(q.suggested_effort,3);assert.equal(q.effort,1);assert.equal(q.stem,'');assert.equal(q.question,'');assert.equal(q.option_regions.length,1);assert.deepEqual(q.regions[0].box,[.1,.1,.9,.9]);
 assert.equal(S.normalize(raw('1',{stem:'全文'})).questions[0].stem,'');
 assert.equal(S.normalize(compact({questions:[{n:'1',e:null,suggested_effort:4}]})).questions[0].suggested_effort,null);
 for(const bad of [null,{},[],{questions:[null]},{questions:[[]]},{questions:[true]}])assert.throws(()=>S.normalize(bad),e=>e.code==='invalid_json');
});
test('完整新题只发当前页一次，页首续题才补前页且只提交最终清单',async()=>{
 const requests=[],saved=[],attempts=[];let n=0;
 const records=await S.run({pages,targets:[pages[1]],id:()=> 'q',onRecord:r=>saved.push(r),onRequest:r=>attempts.push(r),ask:async(p,o)=>{
  requests.push(o);o.onUsage({input_tokens:10,output_tokens:2});
  return n++===0?compact({head:'continuation',questions:[{n:'?',b:[100,0,900,800]}]}):compact({head:'continuation',questions:[{n:'19(2)',s:'解答题',b:[100,0,900,800],c:1,e:3,r:'综合证明'}]});
 }});
 assert.deepEqual(requests.map(o=>o.images),[['image2'],['image1','image2']]);assert.equal(requests[1].image.maxDim,1800);assert.equal(saved.length,1);assert.equal(saved[0].questions.length,1);assert.equal(saved[0].questions[0].no,'19(2)');assert.equal(saved[0].questions[0].continuation,true);
 assert.deepEqual(attempts.map(r=>[r.phase,r.contextPages,r.usage.total]),[['scan',[2],12],['context',[1,2],12]]);assert.equal(records[0].usage.total,24);assert.equal(records[0].attempts.length,2);
});
test('前页提供共用条件，本页新小问保持独立，不误合并成续题',async()=>{
 let n=0;const [r]=await S.run({pages,targets:[pages[1]],id:()=> 'q',ask:async()=>compact({head:'continuation',questions:[{n:n++?'19(2)':'?',g:'19',s:'解答题',b:[100,0,900,800],e:null,r:'共用条件未见完整'}]})});
 const [previous]=E.scanItems(raw('19(1)'),pages,1,()=> 'p');const merged=E.mergeScans([previous],r.questions);
 assert.equal(merged.length,2);assert.equal(merged[1].continuation,false);assert.equal(merged[1].no,'19(2)');
});
test('看不清时使用清晰发送副本，边界字段缺失保守补前页，不影响原图',async()=>{
 for(const first of [compact({readable:false}),{questions:raw('19(2)').questions},compact({head:'uncertain'})]){
  const calls=[];await S.run({pages,targets:[pages[1]],id:()=> 'q',ask:async(p,o)=>{calls.push(o);return calls.length===1?first:compact()}});
  assert.equal(calls.length,2);assert.equal(calls[0].image.maxDim,1800);
  const unclear=first.readable!==true;assert.equal(calls[1].image.maxDim,unclear?2600:1800);
  assert.deepEqual(calls[1].images,['image1','image2']);
 }
 assert.deepEqual(pages.map(p=>p.blob),['image1','image2','image3','image4']);
});
test('不完整题号或矛盾续题标记触发补前页，最终仍无法确认则显式标记',async()=>{
 for(const q of [{n:'(2)'},{n:'19(2)',c:1},{n:'?'}]){
  let calls=0;const [r]=await S.run({pages,targets:[pages[1]],id:()=> 'q',ask:async()=>{calls++;return compact({questions:[{...q,b:[100,0,900,900]}]})}});
  assert.equal(calls,2);if(q.n!=='19(2)'){assert.equal(r.questions[0].no,'?');assert.match(r.questions[0].scan_warning,/完整题号未确认/)}
 }
 let calls=0;const [r]=await S.run({pages,targets:[pages[0]],id:()=> 'q',ask:async()=>{calls++;return compact({head:'continuation'})}});
 assert.equal(calls,1);assert.match(r.questions[0].scan_warning,/缺少前页/);
});
test('清晰空白页可完成，不确定的空清单不误标成功；补充请求失败只保留用量',async()=>{
 const [blank]=await S.run({pages,targets:[pages[0]],id:()=> 'q',ask:async()=>compact({questions:[]})});assert.equal(blank.success,true);assert.equal(blank.questions.length,0);
 let count=0;const [unknown]=await S.run({pages,targets:[pages[1]],id:()=> 'q',ask:async()=>{count++;return compact({head:'uncertain',questions:[]})}});assert.equal(count,2);assert.equal(unknown.success,false);assert.match(unknown.error,/页首/);
 count=0;const attempts=[],[failed]=await S.run({pages,targets:[pages[1]],id:()=> 'q',onRequest:r=>attempts.push(r),ask:async(p,o)=>{o.onUsage({total_tokens:++count});if(count===2)throw {code:'invalid_json'};return compact({head:'continuation'})}});
 assert.equal(count,2);assert.equal(failed.success,false);assert.equal(failed.questions,undefined);assert.deepEqual(attempts.map(r=>r.success),[true,false]);assert.equal(failed.usage.total,3);
});
test('在首扫后停止不发补充请求；开始前取消也不生成用量记录',async()=>{
 const ctl=new AbortController(),attempts=[];let count=0;
 const [r]=await S.run({pages,targets:[pages[1]],signal:ctl.signal,id:()=> 'q',onRequest:r=>attempts.push(r),ask:async()=>{count++;ctl.abort();return compact({head:'continuation'})}});
 assert.equal(count,1);assert.equal(attempts.length,1);assert.equal(r.success,false);assert.equal(r.cancelled,true);assert.equal(r.questions,undefined);
 const none=await S.run({pages,targets:pages,signal:ctl.signal,onRequest:()=>assert.fail(),ask:()=>assert.fail()});assert.equal(none.length,0);
});
test('按账号设置尊重1至4的并发；默认3，配置过大仍最多4',async()=>{
 for(const [setting,expected] of [[1,1],[2,2],[3,3],[4,4],[8,4],[undefined,3]]){
  let active=0,peak=0;await S.run({pages,targets:pages,concurrency:setting,id:()=> 'q',ask:async()=>{active++;peak=Math.max(peak,active);await tick();active--;return compact()}});assert.equal(peak,expected);
 }
});
test('明确429后减少尚未发出的请求并发，不自动重试失败页',async()=>{
 const ps=Array.from({length:8},(_,i)=>({n:i+1,blob:'image'+(i+1)})),gates=new Map(),calls=[],progress=[];
 const running=S.run({pages:ps,targets:ps,concurrency:4,id:()=> 'q',onProgress:p=>progress.push(p),ask:async(p,o)=>{
  const n=Number(o.images.at(-1).slice(5));calls.push(n);return await new Promise((resolve,reject)=>gates.set(n,{resolve:()=>resolve(compact()),reject}));
 }});
 assert.deepEqual(calls,[1,2,3,4]);gates.get(1).reject({status:429,message:'限流'});await tick();assert.deepEqual(calls,[1,2,3,4]);assert.equal(progress.at(-1).concurrency,2);
 gates.get(2).resolve();await tick();assert.equal(calls.length,4);gates.get(3).resolve();await tick();assert.deepEqual(calls,[1,2,3,4,5]);
 for(let n=4;n<=8;n++){await tick();gates.get(n).resolve()}
 const result=await running;assert.equal(calls.length,8);assert.equal(result[0].success,false);assert.equal(result[0].attempts[0].rateLimited,true);assert.ok(result.slice(4).every(r=>r.attempts[0].concurrency===2));
});
test('普通网络或JSON错误不会降并发或重发，缺失用量保留未知',async()=>{
 let count=0;const result=await S.run({pages,targets:pages,concurrency:3,id:()=> 'q',ask:async(p,o)=>{count++;if(o.images[0]==='image1')throw {code:'network',message:'网络中断'};if(o.images[0]==='image2')throw {code:'invalid_json'};return compact()}});
 assert.equal(count,4);assert.ok(result.every(r=>r.attempts[0].concurrency===3));assert.equal(result[2].usage,null);
 let calls=0;const [r]=await S.run({pages,targets:[pages[1]],id:()=> 'q',ask:async(p,o)=>{if(calls++===0)o.onUsage({total_tokens:12});return compact({head:'continuation'})}});assert.equal(r.usage.total,null);assert.equal(r.attempts[0].usage.total,12);assert.equal(r.attempts[1].usage,null);
});
test('图片按用途隔离缓存，维持比例且不放大；流式和兼容路径都用定位尺寸',async()=>{
 const c=browser(),sent=[],sizes=[],blobs=[{width:2200,height:3000},{width:600,height:800}];c.testBlobs=blobs;
 c.decodeImage=async b=>b;c.document.createElement=()=>({width:0,height:0,getContext(){return {fillRect(){},drawImage(){}}},toDataURL(type,q){sizes.push([this.width,this.height,q]);return `data:image/jpeg;base64,${this.width}x${this.height}q${q}`}});
 vm.runInContext(fs.readFileSync(path.join(root,'public/js/files.js'),'utf8'),c);c.decodeImage=async b=>b;
 const small=await vm.runInContext('prepImage(testBlobs[0],{maxDim:1800,quality:.86})',c),full=await vm.runInContext('prepImage(testBlobs[0])',c);
 assert.deepEqual([small.w,small.h],[1320,1800]);assert.deepEqual([full.w,full.h],[1907,2600]);assert.notEqual(small.url,full.url);
 await vm.runInContext('Promise.all([prepImage(testBlobs[0],{maxDim:1800,quality:.86}),prepImage(testBlobs[0])])',c);assert.equal(sizes.length,2);
 const tiny=await vm.runInContext('prepImage(testBlobs[1],{maxDim:1800,quality:.86})',c);assert.deepEqual([tiny.w,tiny.h],[600,800]);
 c.fetch=async(url,o)=>{sent.push(JSON.parse(o.body));return url.endsWith('/stream')?new Response('',{status:404}):new Response(JSON.stringify({text:'{"ok":true}'}))};
 await vm.runInContext('aiStream("定位",{provider:"p",images:[testBlobs[0]],image:{maxDim:1800,quality:.86},effort:0,maxTokens:32768})',c);
 assert.deepEqual(sent.map(s=>s.images[0]),[small.url,small.url]);assert.equal(blobs[0].width,2200);assert.equal(blobs[0].height,3000);
 c.fetch=async(url,o)=>{sent.push(JSON.parse(o.body));return new Response('{"t":"text","d":"{\\"ok\\":true}"}\n')};
 await vm.runInContext('aiStream("批改",{provider:"p",images:[testBlobs[0]]})',c);assert.equal(sent.at(-1).images[0],full.url);
});
test('服务商HTTP和流内限流都保留429；浏览器流式错误不丢状态',async t=>{
 const h=server(t);h.c.fetch=async()=>new Response(JSON.stringify({error:{message:'Rate limit exceeded'}}),{status:429,headers:{'content-type':'application/json'}});
 await assert.rejects(h.streamAI(h.p,'定位',[],res()),e=>e.status===429);await assert.rejects(h.callAI(h.p,'定位',[]),e=>e.status===429);
 const out=res();h.c.fetch=async()=>sse([{error:{type:'api_error',code:'rate_limit_exceeded',message:'Rate limited'}}]);assert.equal(await h.streamAI(h.p,'定位',[],out),false);assert.equal(out.events().at(-1).status,429);
 const c=browser();c.fetch=async()=>new Response(out.chunks.join(''));await assert.rejects(vm.runInContext('aiStream("定位",{provider:"p"})',c),e=>e.status===429);
});
test('界面逐次保存补充用量且不合入中间题目；新旧记录均可展示',async()=>{
 const c=browser();c.ExamCore=E;c.ExamScan=S;c.testPages=pages.slice(0,2);
 vm.runInContext(fs.readFileSync(path.join(root,'public/js/exam.js'),'utf8'),c);
 vm.runInContext('renderExam=()=>{};examStatus=()=>{};examPersistSoon=()=>{};Object.assign(exam,{pages:testPages,scanned:new Set([1])});',c);
 let count=0;c.aiStream=async(p,o)=>{o.onUsage({total_tokens:++count});return compact({head:'continuation',questions:[{n:count===1?'?':'19(2)',g:'19',s:'解答题',b:[100,0,900,900],c:1,e:3,r:'综合证明'}]})};
 await vm.runInContext('examScan(false)',c);assert.equal(vm.runInContext('exam.questions.length',c),1);assert.equal(vm.runInContext('exam.questions[0].no',c),'19(2)');assert.equal(vm.runInContext('exam.scanRuns.length',c),2);assert.equal(vm.runInContext('exam.scanned.has(2)',c),true);
 vm.runInContext('exam.scanRuns.push({page:1,success:false,retry:true,seconds:3,usage:null})',c);const html=vm.runInContext('examScanUsageHtml()',c);assert.match(html,/3 次请求/);assert.match(html,/3 tokens/);assert.match(html,/补充核对/);assert.match(html,/图片页 1、2/);assert.match(html,/最多 4 页/);assert.match(html,/服务商未返回用量/);
});
test('每次请求分别记录时长与用量，补充图不混入首扫用量',async()=>{
 let clock=0,count=0;const attempts=[],c=vm.createContext({ExamReport:R,ExamCore:E,Date:{now:()=>clock}});
 vm.runInContext(fs.readFileSync(path.join(root,'public/js/exam-scan.js'),'utf8'),c);
 const [r]=await c.ExamScan.run({pages,targets:[pages[1]],id:()=> 'q',onRequest:r=>attempts.push(r),ask:async(p,o)=>{
  count++;clock+=count===1?1200:3000;o.onUsage({prompt_tokens:count*10});o.onUsage({completion_tokens:count*2,total_tokens:count*12});return compact({head:'continuation'});
 }});
 assert.deepEqual(attempts.map(r=>[r.seconds,r.usage.input,r.usage.output,r.usage.total]),[[1.2,10,2,12],[3,20,4,24]]);assert.equal(r.seconds,4.2);assert.equal(r.usage.total,36);
});

test('首扫分值在补充定位后仍保留，乱序页共用记录可供后页批改且重读不清空旧记录',async()=>{
 const c=browser();c.ExamCore=E;c.ExamScan=S;c.testPages=[{n:3,blob:'image3'},{n:8,blob:'image8'}];
 vm.runInContext(fs.readFileSync(path.join(root,'public/js/exam.js'),'utf8'),c);
 vm.runInContext('renderExam=()=>{};examStatus=()=>{};examPersistSoon=()=>{};Object.assign(exam,{pages:testPages});',c);
 let third=0;c.aiStream=async(p,o)=>{
  if(o.images.at(-1)==='image3'){await tick();return compact({readable:++third>1,scores:third===1?[{n:'24',m:12,b:'第23、24题每题12分'}]:[],questions:[{n:'17(1)',b:[100,100,900,900]}]})}
  return compact({questions:[1,2,3].map(n=>({n:'24('+n+')',g:'24',s:'解答题',b:[100,100*n,900,100*n+90]}))});
 };
 await vm.runInContext('examScan(false)',c);
 assert.equal(vm.runInContext('exam.scoreRules[0].max',c),12);assert.equal(vm.runInContext('exam.scoreRules[0].page',c),3);
 vm.runInContext('examSaveScoreRules({page:3,success:true,scoreRules:[]})',c);assert.equal(vm.runInContext('exam.scoreRules.length',c),1);
 const shared=vm.runInContext('exam.scoreRules',c),qs=json(vm.runInContext('exam.questions.filter(q=>q.group==="24")',c)).map(q=>({...q,status:'done',result:{verdict:'correct'}}));
 assert.equal(R.summarize(qs,{scoreRules:shared}).max,12);
 c.ExamGrade=require('../public/js/exam-grade.js');c.GRADING_READ_RULES='';c.LEVEL_RULE=()=>'';c.MATH_RULE='';c.job={questions:qs,pages:[{n:8}]};
 assert.match(vm.runInContext('examGradePrompt(job)',c),/"target_no":"24","max":12/);
});
test('补充分值只更新共享记录，保留已批题与页核对；失败只手动重试对应页，取消不重发',async()=>{
 assert.throws(()=>S.normalize({readable:true},true),e=>e.code==='invalid_json');
 const c=browser();c.ExamCore=E;c.ExamScan=S;c.hasAI=()=>true;c.testPages=pages.slice(0,2);
 vm.runInContext(fs.readFileSync(path.join(root,'public/js/exam.js'),'utf8'),c);
 vm.runInContext('renderExam=()=>{};examStatus=()=>{};examPersistSoon=()=>{};Object.assign(exam,{pages:testPages,scanned:new Set([1,2]),questions:[1,2,3].map(n=>({id:String(n),no:"24("+n+")",status:"done",result:{verdict:"correct",explanation:"原解法"}}))});',c);
 const saved=vm.runInContext('JSON.stringify(exam.questions)',c),sent=[];
 c.aiStream=async(p,o)=>{sent.push(o.images.at(-1));assert.match(p,/不解题、不批改/);assert.equal(o.effort,0);assert.equal(o.image.maxDim,2600);o.onUsage({total_tokens:11});if(o.images.at(-1)==='image2')throw Error('网络暂时中断');return {readable:true,scores:[{n:'24',m:12,b:'第24题（本题12分）'}]}};
 await vm.runInContext('examSupplementScores()',c);assert.equal(vm.runInContext('JSON.stringify(exam.questions)',c),saved);
 assert.equal(vm.runInContext('exam.scanned.size',c),2);assert.equal(vm.runInContext('Object.keys(exam.scanErrors).length',c),0);assert.equal(vm.runInContext('exam.scanRuns.length',c),2);
 assert.equal(vm.runInContext('ExamReport.summarize(exam.questions,exam).max',c),12);
 // 即使已读页足够补分，失败页也保留提示；下一次可复用现有分值而不重复请求。
 await vm.runInContext('examSupplementScores()',c);assert.equal(sent.length,2);
 vm.runInContext('exam.questions.push({id:"new",no:"25",status:"done",result:{verdict:"correct"}})',c);
 c.aiStream=async(p,o)=>{sent.push(o.images.at(-1));return {readable:true,scores:[{n:'25',m:5,b:'第25题（5分）'}]}};
 await vm.runInContext('examSupplementScores()',c);assert.deepEqual(sent,['image1','image2','image2']);assert.equal(vm.runInContext('ExamReport.summarize(exam.questions,exam).max',c),17);
 vm.runInContext('exam.scoreRules=[];exam.scoreErrors={};',c);c.aiStream=async()=>{vm.runInContext('exam.controller.abort()',c);return {readable:true,scores:[]}};
 await vm.runInContext('examSupplementScores()',c);assert.equal(vm.runInContext('exam.busy',c),false);assert.match(vm.runInContext('exam.message',c),/已停止/);
});
