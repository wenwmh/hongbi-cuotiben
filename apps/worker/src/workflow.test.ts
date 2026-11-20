import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import sharp from 'sharp';
import { GradingExecutor } from '@hongbi/pi-grader';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { MemoryRepositories, PgRepositories } from '@hongbi/db';
import { LocalFsStorageAdapter, PyToolsClient, reviewGrade } from '@hongbi/grading-core';
import { blindReadLock, question, gradeResult } from '@hongbi/schema';
import type { ProgressEvent } from '@hongbi/schema';
import type { GradingInput, GradingOutput } from '@hongbi/pi-grader';
import { BullDispatcher, bullWorker, RedisEvents, RedisLimits } from './transport.js';
import { InProcessWorkflowRunner, LocalEvents, LocalProviderLimiter, mistakeSync, now, Workflow } from './workflow.js';
import type { Events, ProviderLimiter } from './workflow.js';

const questions=['1','2','3'].map(no=>question.parse({id:'q'+no,no,kind:'choice',stem:'Synthetic '+no,referenceAnswer:'B',maxScore:2,rubric:[{id:'r',description:'answer',max:2}]}));
const answer=blindReadLock.parse({answer_kind:'text',transcript:'A',legibility:'clear',answer_page:1,answer_bbox:[0,0,100,100],checked_pages:[1],uncertainties:[]});
const grade=gradeResult.parse({verdict:'wrong',earned_score:0,max_score:2,rubric_breakdown:[{item_id:'r',earned:0,max:2,evidence:'Observed A'}],explanation:'Mismatch',hint:'',knowledge_points:[],review_needed:false,confidence:1});
const result=(i:GradingInput,retryAfterMs?:number):GradingOutput=>({grade:retryAfterMs?reviewGrade('Synthetic rate limit',2):grade,lock:answer,retryAfterMs,trace:{id:randomUUID(),attempt_id:i.attemptId,tier:'tier1_objective',provider:i.config.provider,model:i.config.model,thinking_level:'off',duration_ms:10,token_usage:{input:12,output:3,reasoning:0,cost_usd:0.01},tool_calls:[],final_status:retryAfterMs?'failed':'completed',final_verdict:retryAfterMs?'review':'wrong'}});
const pdf=Buffer.from('%PDF-synthetic');
const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(r=>{resolve=r;});return {promise,resolve};};
async function httpFixture(f:Awaited<ReturnType<typeof fixtureWithDb>>,hold?:{entered:ReturnType<typeof deferred>;release:ReturnType<typeof deferred>;invalid?:boolean}){
  const image=await sharp({create:{width:100,height:80,channels:3,background:'white'}}).jpeg().toBuffer();
  f.render.mockResolvedValue({page_count:1,pages:[{page:1,width:100,height:80,rotation:0,matrix:[1,0,0,1,0,0],full:image.toString('base64'),preview:image.toString('base64')}]});
  let sends=0;const sendTimes:number[]=[];
  const server=createServer(async(req,res)=>{
    for await(const _ of req){/* drain */}
    sendTimes.push(Date.now());if(++sends===1&&hold){hold.entered.resolve();await hold.release.promise;}
    res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({choices:[{message:{tool_calls:[{function:{name:'lock_student_work',arguments:JSON.stringify(hold?.invalid?{...answer,checked_pages:[]}:answer)}}]}}],usage:{prompt_tokens:10,completion_tokens:2}}));
  });
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  const address=server.address();if(!address||typeof address==='string')throw new Error('No HTTP port');
  return {sends:()=>sends,sendTimes,deps:{...f.workflow.deps,resolveModel:async()=>({...((await f.workflow.deps.resolveModel((await f.db.get('batches',f.batchId))!))!),provider:f.id,admin:true,baseUrl:'http://127.0.0.1:'+address.port+'/v1',inputCost:1,outputCost:1})},close:async()=>{hold?.release.resolve();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}};
}

async function fixture(events:Events=new LocalEvents(),limiter:ProviderLimiter=new LocalProviderLimiter()){
  const db=new MemoryRepositories();return fixtureWithDb(db,events,limiter);
}
async function fixtureWithDb(db:MemoryRepositories|PgRepositories,events:Events,limiter:ProviderLimiter){
  const root=await mkdtemp(join(tmpdir(),'hongbi-workflow-')),storage=new LocalFsStorageAdapter(root),tag=randomUUID().slice(0,8),teacher='teacher-'+tag,student='student-'+tag;
  const id=randomUUID(),batchId=randomUUID(),source='originals/'+id;
  await storage.put(source,pdf);
  for(const [uid,role] of [[teacher,'teacher'],[student,'student']] as const)await db.put('users',{id:uid,username:uid,role,passwordHash:'',createdAt:now(),prefs:{locale:'zh-CN'},disabled:false});
  const template={id:'template',ownerId:teacher,version:3,title:'Synthetic',questions,scaledTotal:100};
  await db.put('batches',{id:batchId,ownerId:teacher,title:'Synthetic',template,createdAt:now(),instructions:'',published:false,showAnswers:false});
  await db.put('submissions',{id,batchId,studentId:student,label:'Synthetic',sources:[{key:source,mime:'application/pdf'}],status:'queued',generation:1,stage:0,createdAt:now()});
  const py=new PyToolsClient('http://127.0.0.1:1');
  const render=vi.spyOn(py,'render').mockResolvedValue({page_count:1,pages:[{page:1,width:100,height:80,rotation:0,matrix:[1,0,0,1,0,0],full:'eA==',preview:'eA=='}]});
  const annotate=vi.spyOn(py,'annotate').mockResolvedValue(pdf);
  const layout=vi.fn(async()=>({items:questions.map((q,index)=>({questionId:q.id,no:q.no,regions:[{page:1,bbox:[index*200,0,index*200+100,100] as [number,number,number,number]}]}))}));
  const execute=vi.fn(async(i:GradingInput)=>result(i));
  const workflow=new Workflow({db,storage,py,events,limiter,layout,executor:{grade:execute},resolveModel:async()=>({provider:'mock',model:'mock',api:'openai-completions',baseUrl:'https://example.com',key:'not-a-key',admin:false,inputCost:0,outputCost:0})});
  async function confirm(){await db.transaction(async r=>{const a=(await r.get('alignments',id))!,s=(await r.get('submissions',id))!;expect(a.issues).toEqual([]);await r.put('alignments',{...a,confirmed:true});await r.put('submissions',{...s,generation:2,status:'queued'});});}
  return {root,db,id,batchId,student,storage,workflow,render,layout,execute,annotate,confirm};
}

it('runs all stages, pauses in flight, persists paid work and resumes without rebilling',async()=>{
  const events=new LocalEvents(),f=await fixture(events),runner=new InProcessWorkflowRunner(f.workflow),seen:ProgressEvent[]=[];
  const unsub=events.subscribe(f.batchId,e=>seen.push(e)),once=deferred(),release=deferred();
  try{
    await runner.enqueue({id:f.id,generation:1});await runner.drain();
    expect(await f.db.get('submissions',f.id)).toMatchObject({stage:1,status:'alignment'});expect(f.execute).not.toHaveBeenCalled();await f.confirm();
    f.execute.mockImplementationOnce(async i=>i.paidCall!(async(_id,dispatch)=>dispatch(async()=>{once.resolve();await release.promise;return result(i);}),v=>({ok:true,usage:v.trace.token_usage})));
    await runner.enqueue({id:f.id,generation:2});await once.promise;
    const live=(await f.db.get('submissions',f.id))!;await f.db.put('submissions',{...live,status:'paused'});await f.workflow.report({...live,status:'paused'});
    release.resolve();await runner.drain();expect(f.execute).toHaveBeenCalledTimes(1);
    const [paid]=await f.db.list('attempts',{submissionId:f.id});expect(paid).toMatchObject({questionId:'q1',status:'review'});
    await f.db.put('submissions',{...(await f.db.get('submissions',f.id))!,status:'queued',generation:3});
    await runner.enqueue({id:f.id,generation:2});await runner.enqueue({id:f.id,generation:3});await runner.drain();
    expect(f.execute.mock.calls.map(([i])=>i.question.id)).toEqual(['q1','q2','q3']);
    expect(f.render).toHaveBeenCalledTimes(1);expect(f.layout).toHaveBeenCalledTimes(1);
    expect(await f.db.list('mistakes',{ownerId:f.student})).toHaveLength(2);
    expect(await f.db.get('submissions',f.id)).toMatchObject({status:'review',stage:4});
    expect(seen.map(e=>e.stage)).toEqual(expect.arrayContaining([0,1,2,3,4]));expect(seen.at(-1)).toMatchObject({completed:3,total:3,status:'review'});
    expect(f.annotate.mock.calls[0][2]).toHaveLength(4);
    expect(await f.workflow.exportBatch(f.batchId,'csv')).toEqual(expect.any(Buffer));
    expect((await f.workflow.exportBatch(f.batchId,'zip')).subarray(0,2).toString()).toBe('PK');
  } finally {release.resolve();await runner.drain();unsub();await rm(f.root,{recursive:true,force:true});}
});

it('recovers interrupted charges as review and enforces 429 cooldown on the next provider call',async()=>{
  const f=await fixture();
  try{
    await f.workflow.run({id:f.id,generation:1});await f.confirm();
    await f.db.put('attempts',{id:'interrupted',submissionId:f.id,questionId:'q1',revision:1,status:'running',startedAt:now()});
    let ended=0, gap=0;
    f.execute.mockImplementationOnce(async i=>i.paidCall!(async(_id,dispatch)=>dispatch(async()=>{ended=Date.now();return result(i);}),v=>({ok:false,usage:v.trace.token_usage,retryAfterMs:125}))).mockImplementationOnce(async i=>i.paidCall!(async(_id,dispatch)=>dispatch(async()=>{gap=Date.now()-ended;return result(i);}),v=>({ok:true,usage:v.trace.token_usage})));
    await new Workflow(f.workflow.deps).run({id:f.id,generation:2});
    expect(f.execute.mock.calls.map(([i])=>i.question.id)).toEqual(['q2','q3']);expect(gap).toBeGreaterThanOrEqual(125);
    expect(await f.db.list('traces',{attempt_id:'interrupted'})).toMatchObject([{final_status:'interrupted',final_verdict:'review'}]);
    expect(await f.db.get('submissions',f.id)).toMatchObject({status:'review',stage:4});
  }finally{await rm(f.root,{recursive:true,force:true});}
});

it('does not replay paid page alignment when its checkpoint was interrupted',async()=>{
  const f=await fixture();try{
    const s=(await f.db.get('submissions',f.id))!;
    await f.db.put('submissions',{...s,stage:1,status:'rendering'});
    await f.db.put('alignments',{id:s.id,submissionId:s.id,confirmed:false,items:[],issues:[],layoutPending:true,templateVersion:3});
    await f.workflow.run({id:f.id,generation:1});
    expect(f.layout).not.toHaveBeenCalled();expect((await f.db.get('alignments',s.id))?.issues.join()).toContain('不自动重发');
    expect(await f.db.get('submissions',s.id)).toMatchObject({status:'alignment'});
  }finally{await rm(f.root,{recursive:true,force:true});}
});

it.each([408,413,422])('retries Stage 0 for read timeout but not terminal HTTP %s',async status=>{
  const f=await fixture();
  try{
    f.render.mockRejectedValueOnce(Object.assign(new Error('synthetic py-tools error'),{status}));
    await f.workflow.run({id:f.id,generation:1});
    expect(f.render).toHaveBeenCalledTimes(status===408?2:1);
    expect(await f.db.get('submissions',f.id)).toMatchObject(status===408?{status:'alignment',stage:1}:{status:'failed',stage:0});
  }finally{await rm(f.root,{recursive:true,force:true});}
});

it('keeps one millipoint visible in both PDF and CSV export',async()=>{
  const f=await fixture();
  try{
    const b=(await f.db.get('batches',f.batchId))!,q=question.parse({...questions[0],maxScore:.001,rubric:[{id:'r',description:'answer',max:.001}]});
    await f.db.put('batches',{...b,template:{...b.template!,scaledTotal:undefined,questions:[q]}});
    f.layout.mockResolvedValueOnce({items:[{questionId:q.id,no:q.no,regions:[{page:1,bbox:[0,0,100,100]}]}]});
    f.execute.mockImplementationOnce(async i=>({...result(i),grade:gradeResult.parse({...grade,verdict:'correct',earned_score:.001,max_score:.001,rubric_breakdown:[{item_id:'r',earned:.001,max:.001,evidence:'answer'}]})}));
    await f.workflow.run({id:f.id,generation:1});await f.confirm();await f.workflow.run({id:f.id,generation:2});
    expect(f.annotate.mock.calls[0][2]).toMatchObject([{text:'总分 0.001/0.001'},{text:'✓ 1 0.001/0.001'}]);
    expect((await f.workflow.exportBatch(f.batchId,'csv')).toString()).toContain('"0.001","0.001","0","0.001","0.001"');
  }finally{await rm(f.root,{recursive:true,force:true});}
});

it('keeps reviewed grades and allows on-demand export when PDF pre-generation fails',async()=>{
  const f=await fixture();try{
    await f.workflow.run({id:f.id,generation:1});await f.confirm();f.annotate.mockRejectedValueOnce(new Error('temporary renderer failure'));
    await f.workflow.run({id:f.id,generation:2});
    expect(await f.db.get('submissions',f.id)).toMatchObject({status:'completed',stage:4,error:expect.stringContaining('导出')});
    expect((await f.workflow.exportPdf(f.id)).equals(pdf)).toBe(true);expect(f.execute).toHaveBeenCalledTimes(3);
  }finally{await rm(f.root,{recursive:true,force:true});}
});

it.skipIf(!process.env.TEST_REDIS_URL)('recovers and runs jobs through real BullMQ with Redis Pub/Sub and distributed cooldown',async()=>{
  const name='hongbi-workflow-test-'+randomUUID(),url=process.env.TEST_REDIS_URL!,events=new RedisEvents(url),limits=new RedisLimits(url,1),other=new RedisLimits(url,1),dispatcher=new BullDispatcher(url,name),f=await fixture(events,limits);
  const worker=bullWorker(url,f.workflow,limits,2,name),seen:ProgressEvent[]=[];
  const unsub=await events.subscribe(f.batchId,e=>seen.push(e));
  const provider=randomUUID();
  try{
    await worker.waitUntilReady();await events.publish({batchId:f.batchId,submissionId:f.id,stage:0,status:'queued',completed:0,total:0,at:now()});
    await vi.waitFor(()=>expect(seen).toHaveLength(1),{timeout:1500});await dispatcher.recover(f.db);
    await vi.waitFor(async()=>expect(await f.db.get('submissions',f.id)).toMatchObject({stage:1,status:'alignment'}),{timeout:5000});
    await vi.waitFor(()=>expect(seen).toEqual(expect.arrayContaining([expect.objectContaining({stage:1,status:'alignment'})])),{timeout:5000});await f.confirm();
    await dispatcher.recover(f.db);await dispatcher.enqueue({id:f.id,generation:2});
    await vi.waitFor(()=>expect(seen.at(-1)).toMatchObject({stage:4,status:'completed',completed:3}),{timeout:5000});
    expect(f.execute).toHaveBeenCalledTimes(3);
    const start=Date.now();await limits.slow(provider,120);const elapsed=await other.run(provider,async()=>Date.now()-start);expect(elapsed).toBeGreaterThanOrEqual(120);
  }finally{unsub();await worker.close();await dispatcher.close();limits.close();other.close();events.close();await rm(f.root,{recursive:true,force:true});}
},20000);

it.skipIf(!process.env.TEST_REDIS_URL)('fails closed when recording the provider cooldown fails',async()=>{
  const url=process.env.TEST_REDIS_URL!,limit=new RedisLimits(url,1),other=new RedisLimits(url,1),redis=new Redis(url),provider=randomUUID(),called=vi.fn();
  const f=await fixture(new LocalEvents(),limit),otherProcess=new Workflow({...f.workflow.deps,limiter:other});
  const evalCommand=Redis.prototype.eval;
  const fail=vi.spyOn(Redis.prototype,'eval').mockImplementation(function(this:Redis,...args:Parameters<Redis['eval']>){
    if(String(args[0]).includes('PTTL')&&args.includes('hongbi:cooldown:'+provider))return Promise.reject(new Error('synthetic backend write error'));
    return Reflect.apply(evalCommand,this,args);
  });
  try{await redis.ping();await limit.run(provider,async()=>{});
    await expect(f.workflow.outbound(provider,async()=>{throw Object.assign(new Error('Rate limited'),{status:429,retryAfterMs:10*60_000});})).rejects.toThrow('blocking this provider');
    expect(await redis.exists('hongbi:cooldown:'+provider)).toBe(0);
    await expect(otherProcess.outbound(provider,async(_slot,dispatch)=>dispatch(async()=>{called();}),AbortSignal.timeout(150))).rejects.toThrow();expect(called).not.toHaveBeenCalled();
    expect(await f.db.providerCooldown(provider)).toBeGreaterThan(Date.now()+590_000);
  }finally{fail.mockRestore();limit.close();other.close();redis.disconnect();await rm(f.root,{recursive:true,force:true});}
});

it.skipIf(!process.env.TEST_REDIS_URL||!process.env.TEST_DATABASE_URL)('fences a Redis lease loss across two workers and attaches the paid late response in PostgreSQL',async()=>{
  const url=process.env.TEST_REDIS_URL!,db=new PgRepositories(process.env.TEST_DATABASE_URL!),redis=new Redis(url),limits=new RedisLimits(url,2,480),second=new RedisLimits(url,2,480),events=new LocalEvents();
  const f=await fixtureWithDb(db,events,limits),sent=deferred(),release=deferred(),finished=deferred();
  let first:Promise<void>|undefined,firstSignal:AbortSignal|undefined,requestId:string|undefined,traceId:string|undefined;
  try{
    await f.workflow.run({id:f.id,generation:1});await f.confirm();
    const original=f.execute.mockImplementationOnce(async i=>{
      const out=await i.paidCall!(async (id,dispatch)=>dispatch(async()=>{requestId=id;sent.resolve();await release.promise;const out=result(i);traceId=out.trace.id;return out;}),v=>({ok:true,usage:v.trace.token_usage,response:v}));
      await expect(i.paidCall!(async(_id,dispatch)=>dispatch(async()=>{throw new Error('unexpected paid retry');}),()=>({ok:true,usage:null}))).rejects.not.toThrow('unexpected paid retry');
      finished.resolve();return out;
    });
    first=limits.exclusive('submission:'+f.id,s=>{firstSignal=s;return f.workflow.run({id:f.id,generation:2},s,480);});
    await sent.promise;
    const [old]=await db.latestAttempts(f.id,'q1');expect(old.status).toBe('running');
    const next=new Workflow({...f.workflow.deps,limiter:second});
    await next.run({id:f.id,generation:2});expect((await db.get('attempts',old.id))?.status).toBe('running');
    await redis.del('hongbi:lease:submission:'+f.id);
    await vi.waitFor(()=>expect(firstSignal?.aborted).toBe(true),{timeout:1800});
    await vi.waitFor(async()=>expect(Date.parse((await db.get('submissions',f.id))!.lease!.expiresAt)).toBeLessThanOrEqual(Date.now()),{timeout:1800});
    await second.exclusive('submission:'+f.id,s=>next.run({id:f.id,generation:2},s,480));
    expect((await db.get('attempts',old.id))?.grade?.verdict).toBe('review');
    expect((await db.get('requests',requestId!))?.status).toBe('unknown');
    release.resolve();await first;await finished.promise;
    expect(original.mock.calls.map(([i])=>i.question.id)).toEqual(['q1','q2','q3']);
    const [audit]=await db.list('traces',{attempt_id:old.id});
    expect(await db.get('attempts',old.id)).toMatchObject({status:'review',traceId:audit.id});
    expect(await db.get('requests',requestId!)).toMatchObject({status:'returned',attemptId:old.id,traceId:expect.any(String),usage:{input:12,output:3,cost_usd:.01},response:{grade:{verdict:'wrong'}}});
    expect(audit).toMatchObject({id:expect.any(String),final_status:'interrupted',final_verdict:'review',token_usage:{input:12,output:3},late_reconciled:true});
    expect(await db.get('traces',traceId!)).toBeUndefined();expect(await db.list('traces',{attempt_id:old.id})).toHaveLength(1);
  }finally{release.resolve();await first?.catch(()=>{});second.close();limits.close();redis.disconnect();await db.close();await rm(f.root,{recursive:true,force:true});}
},15000);

it.skipIf(!process.env.TEST_REDIS_URL)('recovers a retained failed BullMQ job and records terminal exhaustion',async()=>{
  const url=process.env.TEST_REDIS_URL!,u=new URL(url),name='hongbi-failure-test-'+randomUUID(),connection={host:u.hostname,port:Number(u.port),db:Number(u.pathname.slice(1)||0),maxRetriesPerRequest:null};
  const queue=new Queue(name,{connection}),dispatcher=new BullDispatcher(url,name),f=await fixture(),worker=new (await import('bullmq')).Worker(name,async job=>{await job.discard();throw new Error('synthetic queue failure');},{connection});
  worker.on('error',()=>{});
  try{
    const job=await queue.add('submission',{id:f.id,generation:1},{jobId:f.id+'-1',attempts:1});
    await vi.waitFor(async()=>expect(await job.getState()).toBe('failed'));
    await dispatcher.recover(f.db);
    const secondId=f.id+'-1-1';
    await vi.waitFor(async()=>expect(await (await queue.getJob(secondId))?.getState()).toBe('failed'));
    expect(await f.db.get('submissions',f.id)).toMatchObject({generation:1,deliverySeq:1});
    await dispatcher.recover(f.db);
    expect(await f.db.get('submissions',f.id)).toMatchObject({status:'failed',error:expect.stringContaining('队列重试耗尽')});
  }finally{await worker.close();await dispatcher.close();await queue.obliterate({force:true});await queue.close();await rm(f.root,{recursive:true,force:true});}
});

it('uses raw tentative numerator and denominator when a scaled report has unresolved questions',async()=>{
  const f=await fixture();try{await f.workflow.run({id:f.id,generation:1});await f.confirm();
   f.execute.mockImplementationOnce(async i=>{const out=result(i);return {...out,grade:reviewGrade('pending',2),trace:{...out.trace,final_status:'review'}};});
   await f.workflow.run({id:f.id,generation:2});
   expect((await f.workflow.scores(f.id)).total).toMatchObject({earned:0,max:6,final:null,finalMax:6,pending:1});
   expect(f.annotate.mock.calls[0][2][0].text).toBe('待核对，暂计 0/6');
  }finally{await rm(f.root,{recursive:true,force:true});}
});

it.skipIf(!process.env.TEST_DATABASE_URL).each([false,true])('reconciles late real HTTP usage and schema evidence without replacing manual grades (invalid=%s)',async invalid=>{
  const db=new PgRepositories(process.env.TEST_DATABASE_URL!),f=await fixtureWithDb(db,new LocalEvents(),new LocalProviderLimiter());
  const hold={entered:deferred(),release:deferred(),invalid},model=await httpFixture(f,hold),lost=new AbortController();
  const workflow=new Workflow({...model.deps,executor:new GradingExecutor()});let work:Promise<void>|undefined;
  try{
    await workflow.run({id:f.id,generation:1});await f.confirm();
    work=workflow.run({id:f.id,generation:2},lost.signal);await hold.entered.promise;
    const [attempt]=await db.latestAttempts(f.id,'q1'),[entry]=await db.list('requests',{attemptId:attempt.id});
    expect(entry.status).toBe('dispatched');lost.abort(new Error('synthetic lease loss'));
    await work;
    const interim=(await db.get('attempts',attempt.id))!,traceId=interim.traceId!;
    expect(interim.status).toBe('review');expect(await db.get('traces',traceId)).toMatchObject({usageMissing:true,rounds:[{requestId:entry.id,usage:null}]});
    const manual=gradeResult.parse({...grade,verdict:'correct',earned_score:2,rubric_breakdown:[{item_id:'r',max:2,earned:2,evidence:'Manual review'}]});
    await db.put('attempts',{...interim,grade:manual,status:'completed',reviewVersion:interim.reviewVersion+1});
    hold.release.resolve();
    await vi.waitFor(async()=>{
      const request=(await db.get('requests',entry.id))!,trace=(await db.get('traces',traceId))!;
      expect(request).toMatchObject({status:'returned',traceId,usage:{input:10,output:2}});
      expect(trace).toMatchObject({token_usage:request.usage,usageMissing:false,late_reconciled:true,rounds:[{requestId:entry.id,usage:request.usage,response_summary:invalid?'Invalid structured model response':'blind read: text',late_reconciled:true}]});
      expect(request.validation_error).toBe(invalid?true:undefined);expect(request.decode_error).toBeUndefined();
      expect(trace.rounds?.[0].validation_error).toBe(invalid?true:undefined);expect(trace.rounds?.[0].decode_error).toBeUndefined();
    });
    expect(await db.get('attempts',attempt.id)).toMatchObject({status:'completed',grade:manual,reviewVersion:interim.reviewVersion+1});expect(model.sends()).toBe(1);
  }finally{hold.release.resolve();await work?.catch(()=>{});await model.close();await db.close();await rm(f.root,{recursive:true,force:true});}
});

it('keeps an unsent real fast-channel attempt pending when paused at wire preflight and sends once after resume',async()=>{
  const f=await fixture(),model=await httpFixture(f),real=new GradingExecutor();let guard=0;
  const workflow=new Workflow({...model.deps,executor:{grade:i=>real.grade({...i,beforePaid:async()=>{
    if(++guard===2){const s=(await f.db.get('submissions',f.id))!;await f.db.put('submissions',{...s,status:'paused'});}
    await i.beforePaid?.();
  }})}});
  try{
    await workflow.run({id:f.id,generation:1});await f.confirm();await workflow.run({id:f.id,generation:2});
    const [attempt]=await f.db.latestAttempts(f.id,'q1');expect(attempt.status).toBe('pending');expect(model.sends()).toBe(0);
    expect(await f.db.list('requests',{attemptId:attempt.id})).toEqual([]);expect(await f.db.list('traces',{attempt_id:attempt.id})).toEqual([]);
    await f.db.put('submissions',{...(await f.db.get('submissions',f.id))!,generation:3,status:'queued'});
    await workflow.run({id:f.id,generation:3});
    expect(await f.db.get('attempts',attempt.id)).toMatchObject({status:'completed',grade:{verdict:'wrong'}});
    expect(await f.db.list('requests',{attemptId:attempt.id})).toHaveLength(1);expect(model.sends()).toBe(3);
  }finally{await model.close();await rm(f.root,{recursive:true,force:true});}
});

it.skipIf(!process.env.TEST_DATABASE_URL)('cancels a reservation when the deadline expires during the dispatch write; resume sends once',async()=>{
  const db=new PgRepositories(process.env.TEST_DATABASE_URL!),f=await fixtureWithDb(db,new LocalEvents(),new LocalProviderLimiter()),model=await httpFixture(f),real=new GradingExecutor();
  const controller=new AbortController();let work:Promise<void>|undefined;
  const put=PgRepositories.prototype.put;
  const hook=vi.spyOn(PgRepositories.prototype,'put').mockImplementation(async function(this:PgRepositories,...args:Parameters<PgRepositories['put']>){
    const value=await Reflect.apply(put,this,args);
    if(args[0]==='requests'&&'status' in value&&value.status==='dispatched'&&!controller.signal.aborted){
      controller.abort(new DOMException('Shortened deadline','TimeoutError'));
    }
    return value;
  });
  try{
    const workflow=new Workflow({...model.deps,executor:{grade:i=>real.grade({...i,signal:AbortSignal.any([i.signal!,controller.signal])})}});
    await workflow.run({id:f.id,generation:1});await f.confirm();work=workflow.run({id:f.id,generation:2});await work;
    const [attempt]=await db.latestAttempts(f.id,'q1');expect(attempt.status).toBe('pending');expect(model.sends()).toBe(0);
    expect(await db.list('requests',{attemptId:attempt.id})).toMatchObject([{status:'cancelled_before_send',usage:null}]);
    expect((await db.list('requests',{attemptId:attempt.id}))[0].sentAt).toBeUndefined();
    expect(await db.list('traces',{attempt_id:attempt.id})).toEqual([]);
    await db.put('submissions',{...(await db.get('submissions',f.id))!,generation:3,status:'queued'});
    await new Workflow({...model.deps,executor:real}).run({id:f.id,generation:3});
    expect(await db.get('attempts',attempt.id)).toMatchObject({status:'completed',grade:{verdict:'wrong'}});
    expect((await db.list('requests',{attemptId:attempt.id})).map(x=>x.status).sort()).toEqual(['cancelled_before_send','returned']);
    expect(model.sends()).toBe(3);
  }finally{hook.mockRestore();await work?.catch(()=>{});await model.close();await db.close();await rm(f.root,{recursive:true,force:true});}
});

it.skipIf(!process.env.TEST_DATABASE_URL||!process.env.TEST_REDIS_URL)('does not send from slot A after slot B writes a 2s cooldown during the reservation insert',async()=>{
  const db=new PgRepositories(process.env.TEST_DATABASE_URL!),peer=new PgRepositories(process.env.TEST_DATABASE_URL!),url=process.env.TEST_REDIS_URL!;
  const first=new RedisLimits(url,2),second=new RedisLimits(url,2),f=await fixtureWithDb(db,new LocalEvents(),first),model=await httpFixture(f);
  const redis=new Redis(url),entered=deferred(),release=deferred();let held=false,work:Promise<void>|undefined;
  const put=PgRepositories.prototype.put;
  const hook=vi.spyOn(PgRepositories.prototype,'put').mockImplementation(async function(this:PgRepositories,...args:Parameters<PgRepositories['put']>){
    const value=await Reflect.apply(put,this,args);
    if(!held&&args[0]==='requests'&&'status' in value&&value.status==='reserved'){held=true;entered.resolve();await release.promise;}
    return value;
  });
  const limiter=new Workflow({...model.deps,db:peer,limiter:second});
  const rateLimit=createServer(async(req,res)=>{for await(const _ of req){/* drain */}res.writeHead(429,{'Retry-After':'2'}).end('{}');});
  await new Promise<void>(resolve=>rateLimit.listen(0,'127.0.0.1',resolve));
  const addr=rateLimit.address();if(!addr||typeof addr==='string')throw new Error('No HTTP port');
  try{
    const {provider}=await model.deps.resolveModel();
    const {providerJSON}=await import('@hongbi/grading-core');
    const workflow=new Workflow({...model.deps,executor:new GradingExecutor()});
    const fetchSpy=vi.spyOn(db,'withProviderAdmission');
    redis.on('error',()=>{});
    await workflow.run({id:f.id,generation:1});await f.confirm();work=workflow.run({id:f.id,generation:2});await entered.promise;
    await expect(limiter.outbound(provider,(signal,dispatch)=>providerJSON('http://127.0.0.1:'+addr.port,'fixture',{admin:true,signal,dispatch,headers:{}}))).rejects.toMatchObject({status:429});
    const until=await peer.providerCooldown(provider);expect(until-Date.now()).toBeGreaterThan(1750);
    expect(await redis.pttl('hongbi:cooldown:'+provider)).toBeGreaterThan(1750);
    release.resolve();await vi.waitFor(()=>expect(fetchSpy).toHaveBeenCalled());
    expect(model.sends()).toBe(0);
    while(Date.now()<until-100){expect(model.sends()).toBe(0);await new Promise(r=>setTimeout(r,100));}
    await work;expect(model.sends()).toBe(3);expect(model.sendTimes[0]).toBeGreaterThanOrEqual(until);
  }finally{release.resolve();await work?.catch(()=>{});hook.mockRestore();redis.disconnect();first.close();second.close();await model.close();rateLimit.closeAllConnections();await new Promise<void>(r=>rateLimit.close(()=>r()));await peer.close();await db.close();await rm(f.root,{recursive:true,force:true});}
},10000);

it.skipIf(!process.env.TEST_DATABASE_URL||!process.env.TEST_REDIS_URL)('checks cooldown after the layout lease preflight rather than sending from a stale slot',async()=>{
  const db=new PgRepositories(process.env.TEST_DATABASE_URL!),peer=new PgRepositories(process.env.TEST_DATABASE_URL!),url=process.env.TEST_REDIS_URL!;
  const first=new RedisLimits(url,2),second=new RedisLimits(url,2),f=await fixtureWithDb(db,new LocalEvents(),first),model=await httpFixture(f);
  const peerWorkflow=new Workflow({...model.deps,db:peer,limiter:second}),entered=deferred(),release=deferred();let work:Promise<void>|undefined,calls=0;
  const live=db.activeLease.bind(db),hook=vi.spyOn(db,'activeLease').mockImplementation(async(owner,lock)=>{
    const current=await live(owner,lock);
    // Three untransactional checks: Stage 0 source/render plus layout's first check.
    // The fifth is the check inside structured's transport preflight.
    if(++calls===5){entered.resolve();await release.promise;}
    return current;
  });
  try{
    const {provider}=await model.deps.resolveModel();
    work=new Workflow({...model.deps,layout:undefined}).run({id:f.id,generation:1});await entered.promise;
    await expect(peerWorkflow.outbound(provider,async(_signal,dispatch)=>dispatch(async()=>{throw Object.assign(new Error('synthetic 429'),{status:429,retryAfterMs:500});}))).rejects.toMatchObject({status:429});
    const until=await peer.providerCooldown(provider);release.resolve();
    await work;expect(model.sendTimes).toHaveLength(1);expect(model.sendTimes[0]).toBeGreaterThanOrEqual(until);
  }finally{release.resolve();hook.mockRestore();await work?.catch(()=>{});first.close();second.close();await model.close();await peer.close();await db.close();await rm(f.root,{recursive:true,force:true});}
});

it.skipIf(!process.env.TEST_DATABASE_URL||!process.env.TEST_REDIS_URL)('rechecks shared cooldown in a slot acquired before a different slot returns 429',async()=>{
  const db=new PgRepositories(process.env.TEST_DATABASE_URL!),first=new RedisLimits(process.env.TEST_REDIS_URL!,2),second=new RedisLimits(process.env.TEST_REDIS_URL!,2);
  const f=await fixtureWithDb(db,new LocalEvents(),first),other=new Workflow({...f.workflow.deps,limiter:second}),gotSlot=deferred(),continueSend=deferred();
  const provider=randomUUID(),sent=vi.fn();
  const pending=f.workflow.outbound(provider,async(_signal,dispatch)=>{gotSlot.resolve();await continueSend.promise;await dispatch(async()=>sent(Date.now()));});
  try{
    await gotSlot.promise;
    await expect(other.outbound(provider,async()=>{throw Object.assign(new Error('synthetic 429'),{status:429,retryAfterMs:350});})).rejects.toThrow('429');
    const until=await db.providerCooldown(provider);continueSend.resolve();
    await new Promise(r=>setTimeout(r,60));expect(sent).not.toHaveBeenCalled();
    await pending;expect(sent.mock.calls[0][0]).toBeGreaterThanOrEqual(until);
  }finally{continueSend.resolve();await pending.catch(()=>{});first.close();second.close();await db.close();await rm(f.root,{recursive:true,force:true});}
});

it.skipIf(!process.env.TEST_DATABASE_URL)('syncs a regrade against the locked mistake row, including concurrent corrections and favorite',async()=>{
  const db=new PgRepositories(process.env.TEST_DATABASE_URL!),f=await fixtureWithDb(db,new LocalEvents(),new LocalProviderLimiter());
  const entered=deferred(),release=deferred(),discovered=deferred();let edit:Promise<void>|undefined,sync:Promise<void>|undefined;
  try{
    await f.workflow.run({id:f.id,generation:1});await f.confirm();await f.workflow.run({id:f.id,generation:2});
    const sub=(await db.get('submissions',f.id))!,[original]=await db.latestAttempts(f.id,'q1');
    const [mistake]=await db.list('mistakes',{ownerId:f.student,attemptId:original.id});
    const next=await db.put('attempts',{...original,id:randomUUID(),revision:2});
    const correction={answer:'synthetic revision',hint:'',correct:null,createdAt:now()};
    edit=db.transaction(async r=>{const live=(await r.lock('mistakes',mistake.id))!;entered.resolve();await release.promise;await r.put('mistakes',{...live,favorite:true,corrections:[correction]});});
    await entered.promise;
    sync=db.transaction(r=>{
      const watched=new Proxy(r,{get(target,key){if(key==='list')return async (...args:Parameters<typeof r.list>)=>{const rows=await Reflect.apply(r.list,r,args);if(args[0]==='mistakes'&&rows.length)discovered.resolve();return rows;};const method=Reflect.get(target,key);return typeof method==='function'?method.bind(target):method;}});
      return mistakeSync(watched,next,sub,questions[0]);
    });
    await Promise.race([sync,discovered.promise]);release.resolve();await Promise.all([edit,sync]);
    expect(await db.get('mistakes',mistake.id)).toMatchObject({attemptId:next.id,favorite:true,corrections:[correction]});
  }finally{release.resolve();await Promise.allSettled([edit,sync]);await db.close();await rm(f.root,{recursive:true,force:true});}
});

it('retries Stage 0 transient 503 and formats fractional pending totals in the PDF mark',async()=>{
  const f=await fixture();try{
    f.render.mockRejectedValueOnce(Object.assign(new Error('busy'),{status:503}));
    await f.workflow.run({id:f.id,generation:1});await f.confirm();expect(f.render).toHaveBeenCalledTimes(2);
    const batch=(await f.db.get('batches',f.batchId))!,qs=questions.map((q,i)=>({...q,maxScore:[.1,.2,.3][i],rubric:[{...q.rubric[0],max:[.1,.2,.3][i]}]}));
    await f.db.put('batches',{...batch,template:{...batch.template!,questions:qs}});
    for(const q of qs.slice(0,2))await f.db.put('attempts',{id:randomUUID(),submissionId:f.id,questionId:q.id,revision:1,status:'completed',startedAt:now(),grade:{...grade,verdict:'correct',earned_score:q.maxScore,max_score:q.maxScore,rubric_breakdown:[{item_id:'r',earned:q.maxScore,max:q.maxScore,evidence:'synthetic'}]}});
    await f.workflow.exportPdf(f.id);expect(f.annotate.mock.calls.at(-1)?.[2][0].text).toBe('待核对，暂计 0.3/0.6');
  }finally{await rm(f.root,{recursive:true,force:true});}
});

it('serializes pause transactions against final transport handoff so committed pauses never send HTTP',async()=>{
  const f=await fixture(),model=await httpFixture(f);
  const handoffEntered=deferred(),releaseClock=deferred();
  let pauseCommitted=false,sawReserved=false,pausedInHandoff=false;
  const origPut=MemoryRepositories.prototype.put,origClock=MemoryRepositories.prototype.clockMs;
  const putSpy=vi.spyOn(MemoryRepositories.prototype,'put').mockImplementation(async function(this:MemoryRepositories,k,v){
    const saved=await origPut.call(this,k,v);
    if(k==='requests'&&(v as {status?:string}).status==='reserved')sawReserved=true;
    return saved;
  });
  const clockSpy=vi.spyOn(MemoryRepositories.prototype,'clockMs').mockImplementation(async function(this:MemoryRepositories){
    const t=await origClock.call(this);
    if(sawReserved&&!pausedInHandoff&&(this as unknown as {inside?:boolean}).inside){
      pausedInHandoff=true;handoffEntered.resolve();await releaseClock.promise;
    }
    return t;
  });
  try{
    await f.workflow.run({id:f.id,generation:1});await f.confirm();
    const run=new Workflow({...model.deps,executor:new GradingExecutor()}).run({id:f.id,generation:2});
    await handoffEntered.promise;
    // Start a concurrent pause transaction (matching API pause) while the handoff lock is held.
    const pauseTx=f.db.withSubmissionHandoff(f.id,hr=>hr.transaction(async r=>{const live=(await r.lock('submissions',f.id))!;await r.put('submissions',{...live,status:'paused'});})).then(()=>{pauseCommitted=true;});
    await new Promise(r=>setTimeout(r,30));
    // Pause must remain blocked until the handoff tx finishes (strict serialization).
    expect(pauseCommitted).toBe(false);
    releaseClock.resolve();
    await Promise.all([pauseTx,run]);
    expect(pauseCommitted).toBe(true);
    // Because handoff serialized before pause, only that 1 in-flight question ran; q2/q3 saw paused and sent 0.
    expect(model.sends()).toBe(1);
  }finally{releaseClock.resolve();putSpy.mockRestore();clockSpy.mockRestore();await model.close();await rm(f.root,{recursive:true,force:true});}
});

it('publishes 429 cooldown as soon as headers arrive even while the 429 response body stalls',async()=>{
  const dc=await import('node:diagnostics_channel');
  const {connectionTest,PiGraderNode}=await import('@hongbi/pi-grader');
  for(const mode of ['providerJSON','piGuardedFetch'] as const){
    const f=await fixture(),provider=randomUUID(),releaseBody=deferred();
    const arrivedAt:number[]=[];let requests=0,secondStarted=false,secondPromise:Promise<unknown>|undefined,t429=0;
    const server=createServer((req,res)=>{
      req.resume();const n=++requests;arrivedAt.push(Date.now());
      if(n===1){
        res.writeHead(429,{'Retry-After':'1','Content-Type':'application/json'});
        res.flushHeaders();
        void releaseBody.promise.then(()=>{if(!res.destroyed)res.end('{"error":"rate_limited"}');});
        return;
      }
      res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({choices:[{message:{tool_calls:[{function:{name:'submit_result',arguments:JSON.stringify({ok:true})}}]}}],usage:{prompt_tokens:5,completion_tokens:2}}));
    });
    await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
    const address=server.address();if(!address||typeof address==='string')throw new Error('No port');
    const cfg={provider,model:'synthetic',api:'openai-completions' as const,baseUrl:'http://127.0.0.1:'+address.port+'/v1',key:'k',admin:true,inputCost:0,outputCost:0};
    const onHeaders=(msg:unknown)=>{
      const status=(msg as {response?:{statusCode?:number}}).response?.statusCode;
      if(status===429&&!secondStarted){
        secondStarted=true;t429=Date.now();
        // Start the second same-provider call immediately inside undici:request:headers without awaiting first or body EOF.
        secondPromise=f.workflow.outbound(provider,(signal,dispatch)=>connectionTest(cfg,signal,dispatch));
      }
    };
    dc.subscribe('undici:request:headers',onHeaders);
    try{
      const first=mode==='providerJSON'
        ?f.workflow.outbound(provider,(signal,dispatch)=>connectionTest(cfg,signal,dispatch)).catch(e=>e)
        :f.workflow.outbound(provider,(signal,dispatch)=>new PiGraderNode().grade({
            attemptId:'a',submissionId:f.id,question:questions[0],pages:[{id:'p',submissionId:f.id,page:1,width:10,height:10,previewKey:'x',fullKey:'x',rotation:0,matrix:[1,0,0,1,0,0],sourceIndex:0,sourcePage:1}],
            regions:[{page:1,bbox:[0,0,100,100]}],config:cfg,storage:f.storage,py:new PyToolsClient('http://127.0.0.1:1'),
            vision:async()=>({type:'image',mimeType:'image/jpeg',data:'/9j/2Q=='}),signal,
            paidCall:async(send,record)=>send('req1',dispatch).then(v=>{record(v);return v;}),
            onRateLimit:ms=>f.workflow.outbound(provider,async()=>{throw Object.assign(new Error('429'),{status:429,retryAfterMs:ms});}).catch(()=>{}),
            onRateLimitHeader:dispatch.onRateLimitHeader,
          }));
      await first;
      expect(secondStarted).toBe(true);
      await secondPromise;
      expect(arrivedAt).toHaveLength(2);
      expect(arrivedAt[1]-t429).toBeGreaterThanOrEqual(900);
    }finally{
      dc.unsubscribe('undici:request:headers',onHeaders);
      releaseBody.resolve();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await rm(f.root,{recursive:true,force:true});
    }
  }
});
