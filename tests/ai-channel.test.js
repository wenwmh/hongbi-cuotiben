"use strict";
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm'),http=require('node:http'),{EventEmitter}=require('node:events');
const root=path.resolve(__dirname,'..'),tick=()=>new Promise(r=>setImmediate(r));
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve}};
async function until(condition){const end=Date.now()+5000;while(!condition()){if(Date.now()>end)throw Error('等待模拟任务超时');await new Promise(r=>setTimeout(r,10))}}
function server(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hongbi-channel-test-'));
 const c=vm.createContext({require,__dirname:root,console,Buffer,URL,TextDecoder,AbortController,fetch:async()=>{throw Error('禁止真实模型请求')},setTimeout,clearTimeout,setInterval,clearInterval,process:{version:process.version,env:{DATA_DIR:dir,SECRET_KEY:'fake-test-only-key'},on(){}}});
 const source=fs.readFileSync(path.join(root,'server.js'),'utf8').split('const server = http.createServer')[0];
 vm.runInContext(source+`\nglobalThis.api={encrypt,routes,db,aiChannels,closeAIChannel};
 const originalReadBody=readBody;readBody=async(req,limit)=>req.body||originalReadBody(req,limit);
 requireTeacher=req=>{const u=req.user||{id:'teacher'};if(u.role==='student')throw new HttpError(403,'学生账号不能使用这个功能');return u};
 globalThis.usage=[];bumpUsage=(u,p,ok)=>usage.push({user:u.id,provider:p,ok});`,c);
 c.api.db.providers.push({id:'p',owner_id:'teacher',type:'openai',base_url:'https://example.invalid',model:'fake-model',vision:true,max_tokens:8192,api_key_enc:c.api.encrypt('fake-secret')});
 t.after(()=>{for(const ch of c.api.aiChannels.values())c.api.closeAIChannel(ch);fs.rmSync(dir,{recursive:true,force:true})});
 return {c,...c.api};
}
class Output extends EventEmitter {
 constructor(){super();this.chunks=[];this.writableEnded=false;this.writableLength=0}
 writeHead(){}write(chunk){this.chunks.push(chunk);return true}
 end(chunk){if(chunk)this.write(chunk);this.writableEnded=true;this.emit('close')}
 destroy(){this.writableEnded=true;this.emit('close')}
 events(){return this.chunks.join('').trim().split('\n').filter(Boolean).map(JSON.parse)}
}
async function call(h,method,url,body={},out=new Output(),user){
 const route=h.routes.find(r=>r.method===method&&r.re.test(url));assert.ok(route,url);
 const result=await route.fn({body,user},out,route.re.exec(url).groups||{});return {result,out};
}
async function channel(h,limit=26){
 const id=(await call(h,'POST','/api/ai/channel',{limit})).result.id;
 const {out}=await call(h,'GET',`/api/ai/channel/${id}/stream`);return {id,out,c:h.aiChannels.get(id),path:`/api/ai/channel/${id}/jobs`};
}
const job=id=>({id,provider_id:'p',prompt:id,images:[],effort:0,max_tokens:4096});
const sse=(value,usage={total_tokens:1})=>new Response('data: '+JSON.stringify({choices:[{delta:{content:JSON.stringify(value)}}]})+'\n\ndata: '+JSON.stringify({choices:[],usage})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
function model(h){
 const calls=[];h.c.fetch=async(url,o)=>{
  const gate=deferred(),entry={body:JSON.parse(o.body),signal:o.signal,gate};calls.push(entry);
  const aborted=new Promise((resolve,reject)=>{if(o.signal.aborted)reject(Error('cancelled'));else o.signal.addEventListener('abort',()=>reject(Error('cancelled')),{once:true})});
  return await Promise.race([gate.promise,aborted]);
 };return calls;
}
function browser(fetch){
 const c=vm.createContext({window:{addEventListener(){}},document:{addEventListener(){},querySelector(){return {addEventListener(){}}}},console,URL,TextDecoder,AbortController,setTimeout,clearTimeout,setInterval,clearInterval,fetch});
 for(const name of ['core','ai'])vm.runInContext(fs.readFileSync(path.join(root,'public/js',name+'.js'),'utf8'),c);
 vm.runInContext('providers=[{id:"p",vision:true}];me={prefs:{effort:4}};blobToDataUrl=async b=>b;',c);return c;
}
async function listen(t,h){
 const local=http.createServer(async(req,res)=>{
  const route=h.routes.find(r=>r.method===req.method&&r.re.test(req.url));
  try{if(!route){res.writeHead(404);res.end('{}');return}
   const result=await route.fn(req,res,route.re.exec(req.url).groups||{});
   if(result!==null){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(result))}
  }catch(e){if(!res.headersSent){res.writeHead(e.status||500,{'content-type':'application/json'});res.end(JSON.stringify({error:e.message}))}else res.destroy()}
 });
 await new Promise((resolve,reject)=>{local.once('error',reject);local.listen(0,'127.0.0.1',resolve)});
 t.after(()=>{local.closeAllConnections();local.close()});return `http://127.0.0.1:${local.address().port}`;
}

test('账号隔离、学生权限、未连结果流和非法配置在调用模型前阻止',async t=>{
 const h=server(t);let n=0;h.c.fetch=async()=>{n++;throw Error('不应调用')};
 for(const limit of [0,41,2.5,'40',null])await assert.rejects(call(h,'POST','/api/ai/channel',{limit}),e=>e.status===400);
 await assert.rejects(call(h,'POST','/api/ai/channel',{limit:26},undefined,{id:'student',role:'student'}),e=>e.status===403);
 const id=(await call(h,'POST','/api/ai/channel',{limit:26})).result.id,path=`/api/ai/channel/${id}`;
 await assert.rejects(call(h,'POST',path+'/jobs',job('a')),e=>e.status===409);
 for(const method of ['GET','DELETE','POST']){
  const url=method==='GET'?path+'/stream':method==='POST'?path+'/jobs':path;
  await assert.rejects(call(h,method,url,job('a'),undefined,{id:'other'}),e=>e.status===404);
 }
 await call(h,'GET',path+'/stream');
 for(const extra of [{id:'bad id'},{provider_id:'absent'},{effort:5},{max_tokens:32769},{deadline_ms:999},{deadline_ms:300001},{images:[{}]}])await assert.rejects(call(h,'POST',path+'/jobs',{...job('a'),...extra}),e=>e.status===400);
 assert.equal(n,0);
});
test('同一任务只调用一次；断开结果流会停止在途任务并丢弃排队任务',async t=>{
 const h=server(t),calls=model(h),ch=await channel(h,1);
 await call(h,'POST',ch.path,job('a'));await call(h,'POST',ch.path,job('b'));
 await assert.rejects(call(h,'POST',ch.path,job('a')),e=>e.status===409);assert.equal(calls.length,1);assert.equal(ch.c.queue.length,1);
 ch.out.emit('close');await tick();assert.ok(calls[0].signal.aborted);assert.equal(ch.c.queue.length,0);assert.equal(h.aiChannels.size,0);
 await assert.rejects(call(h,'POST',ch.path,job('c')),e=>e.status===404);assert.equal(calls.length,1);
});
test('持续输出思考的慢任务也受时限约束，释放同一连接里的并发槽',async t=>{
 const h=server(t),ch=await channel(h,1),requests=[];
 h.c.setTimeout=(callback,ms)=>setTimeout(callback,ms<=1000?10:ms);
 h.c.fetch=async(url,o)=>{
  const body=JSON.parse(o.body);
  requests.push(body);
  if(body.messages[0].content==='next')return sse({ok:true});
  const stream=new ReadableStream({start(controller){
   const chunk=Buffer.from('data: '+JSON.stringify({choices:[{delta:{reasoning_content:'思'.repeat(300)}}]})+'\n\n');
   controller.enqueue(chunk);
   o.signal.addEventListener('abort',()=>controller.error(o.signal.reason),{once:true});
  }});
  return new Response(stream,{headers:{'content-type':'text/event-stream'}});
 };
 await call(h,'POST',ch.path,{...job('slow'),deadline_ms:1000});
 await call(h,'POST',ch.path,job('next'));
 await until(()=>ch.out.events().some(e=>e.job==='next'&&e.t==='done'));
 assert.ok(ch.out.events().some(e=>e.job==='slow'&&e.t==='think'));
 assert.equal(ch.out.events().find(e=>e.job==='slow'&&e.t==='error')?.status,504);
 assert.equal(requests.length,2);
 assert.ok(requests.every(body=>body.deadline_ms===undefined));
});
test('服务端仅降低被限流接口，跳过受阻任务继续另一接口，排队不重试',async t=>{
 const h=server(t),calls=model(h),ch=await channel(h);h.db.providers.push({...h.db.providers[0],id:'b',model:'fake-model-b'});
 for(let i=0;i<30;i++)await call(h,'POST',ch.path,job('j'+i));
 assert.equal(calls.length,26);calls[0].gate.resolve(new Response('{"error":{"message":"rate limit"}}',{status:429,headers:{'content-type':'application/json'}}));
 await until(()=>ch.c.providers.get('p').limit===13&&ch.c.active===25);assert.equal(calls.length,26);
 await call(h,'POST',ch.path,{...job('other'),provider_id:'b'});assert.equal(calls.length,27);assert.equal(calls[26].body.model,'fake-model-b');assert.equal(ch.c.providers.get('b').limit,26);
 calls[26].gate.resolve(sse({ok:true}));await until(()=>ch.c.active===25);
 for(let i=1;i<=12;i++)calls[i].gate.resolve(sse({ok:true}));
 await until(()=>ch.c.active===13);assert.equal(calls.length,27);
 calls[13].gate.resolve(sse({ok:true}));await until(()=>calls.length===28);assert.equal(ch.c.active,13);
 const error=ch.out.events().find(x=>x.job==='j0'&&x.t==='error');assert.equal(error.status,429);
 ch.out.emit('close');await tick();assert.equal(calls.length,28);
});
test('两接口通过同一HTTP结果流并行40组，乱序、用量和单题429均不串题',async t=>{
 const h=server(t),calls=model(h),base=await listen(t,h),urls=[],c=browser((url,o)=>{urls.push({url,method:o.method||'GET'});return fetch(base+url,o)});
 h.db.providers.push({...h.db.providers[0],id:'b',model:'fake-model-b'});vm.runInContext('providers.push({id:"b",vision:true})',c);
 const transport=await vm.runInContext('aiOpenChannel({limit:40,multiProvider:true})',c);c.transport=transport;
 t.after(()=>transport.close());
 const usage=Array.from({length:40},()=>[]);c.track=(i,u)=>usage[i].push(u);
 const answers=Array.from({length:40},(_,i)=>vm.runInContext(`aiStream("题${i}",{provider:"${i%2?'b':'p'}",images:["data:image/jpeg;base64,FAKE"],effort:${i%5},maxTokens:4096,transport,onUsage:u=>track(${i},u)})`,c));
 const all=Promise.all(answers);all.catch(()=>{});
 await until(()=>calls.length===40);
 assert.equal(urls.filter(x=>x.method==='GET').length,1);assert.equal(urls.filter(x=>x.url.endsWith('/jobs')).length,40);
 for(let i=39;i>=0;i--){
  const entry=calls.find(x=>x.body.messages.at(-1).content.some(y=>y.type==='text'&&y.text.startsWith('题'+i+'\n')));
  assert.ok(entry);assert.equal(entry.body.model,i%2?'fake-model-b':'fake-model');assert.equal(entry.body.max_tokens,4096);entry.gate.resolve(sse({answer:i},{total_tokens:i+1}));
 }
 const result=await all;assert.deepEqual(result.map(x=>x.answer),Array.from({length:40},(_,i)=>i));
 assert.deepEqual(usage.map(x=>x[0].total_tokens),Array.from({length:40},(_,i)=>i+1));
 assert.equal(h.c.usage.length,40);assert.ok(h.c.usage.every(x=>x.ok));assert.equal(h.db.providers[0].max_tokens,8192);assert.equal(h.c.usage.filter(x=>x.provider==='b').length,20);
 c.used=[];
 const a=vm.runInContext('aiStream("a",{provider:"p",transport,onUsage:u=>used.push(u)})',c),b=vm.runInContext('aiStream("b",{provider:"b",transport})',c),settled=Promise.allSettled([a,b]);
 await until(()=>calls.length===42);
 calls[40].gate.resolve(new Response('data: {"usage":{"total_tokens":7}}\n\ndata: {"error":{"code":429,"message":"rate limit"}}\n\n',{headers:{'content-type':'text/event-stream'}}));
 calls[41].gate.resolve(sse({ok:true}));
 const extra=await settled;assert.equal(extra[0].reason.status,429);assert.equal(c.used[0].total_tokens,7);assert.equal(extra[1].value.ok,true);
 transport.close();await until(()=>h.aiChannels.size===0);assert.equal(calls.length,42);
});
test('浏览器停止会关闭整卷连接，断线不自动重连或重复提交',async t=>{
 for(const stopped of [true,false]){
  const h=server(t),calls=model(h),base=await listen(t,h),urls=[],c=browser((url,o)=>{urls.push(url);return fetch(base+url,o)});
  c.ctl=new AbortController();const transport=await vm.runInContext('aiOpenChannel({limit:26,signal:ctl.signal})',c);c.transport=transport;
  const tasks=Array.from({length:26},(_,i)=>vm.runInContext(`aiStream("题${i}",{provider:"p",transport,signal:ctl.signal})`,c));
  const settled=Promise.allSettled(tasks);await until(()=>calls.length===26);
  if(stopped)c.ctl.abort();else h.closeAIChannel([...h.aiChannels.values()][0]);
  const results=await settled;assert.ok(results.every(x=>x.status==='rejected'&&x.reason.code===(stopped?'cancelled':'network')));
  await until(()=>h.aiChannels.size===0);assert.ok(calls.every(x=>x.signal.aborted));
  assert.equal(urls.filter(x=>x.endsWith('/stream')).length,1);assert.equal(urls.filter(x=>x.endsWith('/jobs')).length,26);
 }
});
test('旧服务明确提示重启，普通流式调用仍独立可用',async()=>{
 const urls=[],c=browser(async(url,o)=>{urls.push(url);return new Response('{}',{status:404})});
 await assert.rejects(vm.runInContext('aiOpenChannel({limit:26})',c),e=>e.status===404&&/重启服务/.test(e.message));assert.deepEqual(urls,['/api/ai/channel']);
 c.fetch=async(url,o)=>{urls.push(url);return new Response('{"id":"old-channel"}')};
 await assert.rejects(vm.runInContext('aiOpenChannel({limit:26,multiProvider:true})',c),e=>e.status===409&&/重启服务/.test(e.message));assert.ok(!urls.some(url=>url.endsWith('/jobs')||url.endsWith('/stream')));
 c.fetch=async(url,o)=>new Response('{"t":"text","d":"{\\"ok\\":true}"}\n');
 assert.equal((await vm.runInContext('aiStream("普通批改",{provider:"p"})',c)).ok,true);
});
test('HTTP2及UND_ERR_INFO建立连接或传输中断均提示手动恢复，不自动重发且不判为密钥或地址错误',async t=>{
 for(const code of ['ERR_HTTP2_STREAM_ERROR','UND_ERR_INFO']){
 for(const stage of ['connect','stream']){
  const h=server(t);let calls=0;
  const error=Object.assign(Error('synthetic transport failure'),{code});
  h.c.fetch=async()=>{
   calls++;
   if(stage==='connect')throw Object.assign(Error('fetch failed'),{cause:error});
   return new Response(new ReadableStream({pull(c){c.error(error)}}),{headers:{'content-type':'text/event-stream'}});
  };
  let message;
  if(stage==='connect')await assert.rejects(call(h,'POST','/api/ai/stream',job('failed')),e=>{message=e.message;return e.status===502});
  else{
   const {out}=await call(h,'POST','/api/ai/stream',job('failed'));
   const events=out.events();assert.ok(!events.some(e=>e.t==='done'));
   message=events.find(e=>e.t==='error').message;
  }
  assert.ok(message.includes('连接中断（'+code+'）'));assert.match(message,/手动重试失败题/);
  assert.doesNotMatch(message,/地址|密钥|Key|额度/);assert.equal(calls,1);assert.equal(h.c.usage.length,1);assert.equal(h.c.usage[0].ok,false);
 }
 }
});
