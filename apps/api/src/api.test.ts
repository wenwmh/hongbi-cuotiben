import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { MemoryRepositories, PgRepositories } from '@hongbi/db';
import { hashPassword, LocalFsStorageAdapter, PyToolsClient, SecretBox, reviewGrade, verifyPassword } from '@hongbi/grading-core';
import { blindReadLock, gradeResult, question } from '@hongbi/schema';
import { BullDispatcher, bullWorker, InProcessWorkflowRunner, LocalEvents, modelFor, now, RedisEvents, RedisLimits, Workflow } from '@hongbi/worker';
import { buildApi } from './index.js';

const jpg=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9WQAAAAASUVORK5CYII=','base64');
const pw='synthetic-password', secret='synthetic-provider-key', standard=question.parse({id:'q1',no:'1',kind:'choice',stem:'Synthetic question',referenceAnswer:'A',maxScore:2,rubric:[{id:'r',description:'Observed answer',max:2}]});
const lock=blindReadLock.parse({answer_kind:'text',transcript:'B',legibility:'clear',answer_page:1,answer_bbox:[0,0,100,100],checked_pages:[1],uncertainties:[]});
const grade=gradeResult.parse({verdict:'wrong',earned_score:0,max_score:2,rubric_breakdown:[{item_id:'r',earned:0,max:2,evidence:'Observed B'}],explanation:'Expected A',hint:'',knowledge_points:[],review_needed:false,confidence:1});

it('runs authenticated teacher/student grading, review and exports with real HTTP SSE',async()=>{
  const root=await mkdtemp(join(tmpdir(),'hongbi-api-test-')),storage=new LocalFsStorageAdapter(root);
  const pg=process.env.TEST_DATABASE_URL?new PgRepositories(process.env.TEST_DATABASE_URL):undefined;
  const redisUrl=process.env.TEST_REDIS_URL,queue='hongbi-api-test-'+randomUUID();
  const redisEvents=redisUrl?new RedisEvents(redisUrl):undefined,limiter=redisUrl?new RedisLimits(redisUrl):undefined;
  const db=pg??new MemoryRepositories(),box=new SecretBox('a3'.repeat(32)),events=redisEvents??new LocalEvents(),providerCalls:{url:string;json:string;authorization?:string}[]=[];
  const providerHttp=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const x of req)chunks.push(x);
    const json=Buffer.concat(chunks).toString(),body=JSON.parse(json);providerCalls.push({url:req.url!,json,authorization:req.headers.authorization});
    const name=body.tools?.[0]?.function?.name;
    const result=name==='submit_test'?{ok:true}:name==='submit_similar'?{question:'Another synthetic question'}:name==='select_hint'?{strategy:'sign'}:name==='submit_template'?{title:'Synthetic',questions:[standard]}:{ok:true};
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify(req.url?.endsWith('/embeddings')?{data:[{embedding:[1,...Array(1535).fill(0)]}]}:{choices:[{message:{tool_calls:[{function:{name,arguments:JSON.stringify(result)}}]}}],usage:{prompt_tokens:12,completion_tokens:6}}));
  });
  await new Promise<void>(r=>providerHttp.listen(0,'127.0.0.1',r));const providerAddress=providerHttp.address();if(!providerAddress||typeof providerAddress==='string')throw new Error('No provider port');
  const py=new PyToolsClient(process.env.TEST_PY_URL??'http://127.0.0.1:1');
  if(!process.env.TEST_PY_URL){
    vi.spyOn(py,'render').mockResolvedValue({page_count:1,pages:[{page:1,width:1,height:1,rotation:0,matrix:[1,0,0,1,0,0],full:jpg.toString('base64'),preview:jpg.toString('base64')}]});
    vi.spyOn(py,'annotate').mockResolvedValue(Buffer.from('%PDF-synthetic'));
  }
  const workflow=new Workflow({db,storage,events,py,limiter,resolveModel:b=>modelFor(db,box,b.ownerId,b.providerId),layout:async()=>({items:[{questionId:'q1',no:'1',regions:[{page:1,bbox:[0,0,1000,1000]}]}]}),executor:{grade:async i=>({grade:reviewGrade('Synthetic uncertainty',2),lock,trace:{id:randomUUID(),attempt_id:i.attemptId,tier:'tier3_pi_agent',model:i.config.model,provider:i.config.provider,thinking_level:'off',duration_ms:25,token_usage:{input:3,output:2,reasoning:0,cost_usd:0},tool_calls:[],final_status:'review',final_verdict:'review'}})}});
  const runner=new InProcessWorkflowRunner(workflow), dispatcher=redisUrl?new BullDispatcher(redisUrl,queue):undefined;
  const worker=redisUrl&&limiter?bullWorker(redisUrl,workflow,limiter,2,queue):undefined;
  let blockHash='',entered!:()=>void,release!:()=>void;
  const started=new Promise<void>(r=>{entered=r;}),unblock=new Promise<void>(r=>{release=r;});
  const app=await buildApi({workflow,dispatcher:dispatcher??runner,box,passwordVerifier:async(pass,hash)=>{if(hash===blockHash){entered();await unblock;}return verifyPassword(pass,hash);}});
  async function waitForSubmission(id:string,status:string){
    await runner.drain();
    await vi.waitFor(async()=>expect((await db.get('submissions',id))?.status).toBe(status),{timeout:6000});
  }
  const base='/api/v2',tag=randomUUID().slice(0,8),adminName='admin-'+tag,teacherName='teacher-'+tag,studentName='student-'+tag,outsiderName='outside-'+tag;
  const call=async(method:'GET'|'POST'|'PUT'|'PATCH'|'DELETE',path:string,status:number,auth?:string,payload?:object)=>{
    const res=await app.inject({method,url:base+path,headers:auth?{cookie:auth}:undefined,payload});
    expect(res.statusCode,`${method} ${path}: ${res.headers['content-type']?.includes('json')?res.body:''}`).toBe(status);return res;
  };
  async function login(username:string){const r=await call('POST','/auth/login',200,undefined,{username,password:pw});const cookie=String(r.headers['set-cookie']);expect(cookie).toMatch(/HttpOnly/i);expect(cookie).toMatch(/Secure/i);expect(cookie).toMatch(/SameSite=Strict/i);expect(r.json()).not.toHaveProperty('passwordHash');return cookie.split(';')[0];}
  const streams=new AbortController();
  try{
    await db.put('users',{id:randomUUID(),username:adminName,role:'admin',createdAt:now(),passwordHash:await hashPassword(pw),prefs:{locale:'zh-CN'},disabled:false});
    await call('GET','/me',401);await call('POST','/auth/login',401,undefined,{username:adminName,password:'invalid'});
    expect((await app.inject({method:'POST',url:base+'/auth/login',headers:{origin:'https://other.example'},payload:{username:adminName,password:pw}})).statusCode).toBe(403);
    await worker?.waitUntilReady();
    const admin=await login(adminName);
    await call('POST','/admin/users',201,admin,{username:teacherName,password:pw,role:'teacher'});
    await call('POST','/admin/users',201,admin,{username:outsiderName,password:pw,role:'student'});
    const teacher=await login(teacherName),outsider=await login(outsiderName);
    await call('GET','/admin/users',403,teacher);
    const stale=(await call('POST','/admin/users',201,admin,{username:'stale-'+tag,password:pw,role:'student'})).json();
    const cookie=await login('stale-'+tag);
    await call('PATCH','/admin/users/'+stale.id,200,admin,{role:'teacher'});await call('GET','/me',401,cookie);
    blockHash=(await db.get('users',stale.id))!.passwordHash;
    const inFlight=app.inject({method:'POST',url:base+'/auth/login',payload:{username:'stale-'+tag,password:pw}});
    await started;
    try{await call('PATCH','/admin/users/'+stale.id,200,admin,{password:'new-synthetic-password'});}finally{release();}
    expect((await inFlight).statusCode).toBe(401);expect(await db.list('sessions',{userId:stale.id})).toEqual([]);
    const cfg={name:'Synthetic',apiKey:secret,baseUrl:`http://127.0.0.1:${providerAddress.port}/v1`,model:'synthetic',embeddingModel:'synthetic-embedding',shared:true};
    for(const baseUrl of [cfg.baseUrl,'https://127.0.0.1','https://[::1]','https://user@8.8.8.8'])await call('POST','/providers',400,teacher,{...cfg,baseUrl});
    await call('POST','/providers',400,admin,{...cfg,baseUrl:'http://169.254.169.254'});
    const p=(await call('POST','/providers',201,admin,cfg)).json();expect(p).not.toHaveProperty('apiKey');expect(p).not.toHaveProperty('encryptedKey');
    const stored=(await db.get('providers',p.id))!;expect(stored.encryptedKey).not.toContain(secret);expect(box.open(stored.encryptedKey,p.id)).toBe(secret);
    expect((await call('GET','/providers',200,teacher)).json()).toContainEqual(p);
    await call('PATCH',`/providers/${p.id}`,403,teacher,{name:'not owner'});
    const patchCfg=(await call('POST','/providers',201,admin,{...cfg,name:'Patch fixture',api:'anthropic-messages',inputCost:7,outputCost:11})).json();
    expect((await call('PATCH',`/providers/${patchCfg.id}`,200,admin,{name:'Renamed'})).json()).toMatchObject({api:'anthropic-messages',shared:true,inputCost:7,outputCost:11});
    await call('POST',`/providers/${p.id}/test`,200,teacher);expect(providerCalls.at(-1)).toMatchObject({url:'/v1/chat/completions',authorization:'Bearer '+secret});
    await call('PATCH','/me/prefs',200,teacher,{providerId:p.id});
    expect((await call('PATCH','/me/prefs',200,teacher,{locale:'en-US'})).json().prefs).toMatchObject({locale:'en-US',providerId:p.id});
    expect((await call('POST','/templates/parse',200,teacher,{text:'Synthetic standard'})).json().questions).toHaveLength(1);
    const cls=(await call('POST','/classes',201,teacher,{name:'Synthetic 8A'})).json();
    const learner=(await call('POST','/auth/student-register',201,undefined,{code:cls.code,username:studentName,password:pw})).json();
    const student=await login(studentName);await call('GET','/providers',403,student);await call('POST','/classes',403,student,{name:'Forbidden'});
    const draft={title:'Synthetic',questions:[standard],scaledTotal:100};
    const t=(await call('POST','/templates',201,teacher,draft)).json();
    const put=()=>app.inject({method:'PUT',url:base+'/templates/'+t.id,headers:{cookie:teacher},payload:{...draft,version:1}});
    const versions=await Promise.all([put(),put()]);expect(versions.map(r=>r.statusCode).sort()).toEqual([200,409]);
    await call('POST','/batches',409,teacher,{title:'Stale',classId:cls.id,templateId:t.id,templateVersion:1});
    const b=(await call('POST','/batches',201,teacher,{title:'Synthetic assignment',classId:cls.id,templateId:t.id,templateVersion:2,providerId:p.id})).json();
    await call('PUT','/templates/'+t.id,200,teacher,{...draft,questions:[{...standard,referenceAnswer:'C'}],version:2});
    expect((await call('GET',`/batches/${b.id}`,200,teacher)).json().template).toMatchObject({version:2,questions:[{referenceAnswer:'A'}]});
    expect((await call('GET',`/classes/${cls.id}/students`,200,teacher)).json()).toMatchObject([{id:learner.id}]);
    const assignments=(await call('GET',`/classes/${cls.id}/assignments`,200,student)).json();expect(assignments[0].batch).not.toHaveProperty('template');
    await call('GET',`/batches/${b.id}`,403,outsider);
    const sub=(await call('POST',`/batches/${b.id}/submissions`,201,student,{label:'=synthetic'})).json(), path='/submissions/'+sub.id;
    await call('GET',path,403,outsider);await call('POST',path+'/start',403,student);
    await call('POST',path+'/files',400,student,{mime:'application/pdf',data:jpg.toString('base64')});
    const uploaded=(await call('POST',path+'/files',201,student,{mime:'image/png',data:jpg.toString('base64')})).json();expect(uploaded.sources).toEqual([{mime:'image/png'}]);
    const url=await app.listen({port:0,host:'127.0.0.1'});
    const sse=await fetch(url+base+`/batches/${b.id}/progress`,{headers:{Cookie:teacher},signal:AbortSignal.any([streams.signal,AbortSignal.timeout(12000)])});
    expect(sse.headers.get('content-type')).toContain('text/event-stream');const reader=sse.body!.getReader(),decoder=new TextDecoder();let received='';
    try{
      received+=decoder.decode((await reader.read()).value);expect(received).toContain('event: snapshot');
      await call('POST',path+'/hand-in',200,student);await waitForSubmission(sub.id,'alignment');
      const a=(await call('GET',path+'/alignment',200,teacher)).json();expect(a.issues).toEqual([]);
      await call('POST',path+'/start',409,teacher);await call('PUT',path+'/alignment',409,teacher,{items:a.items,templateVersion:1});
      await call('PUT',path+'/alignment',422,teacher,{items:[{...a.items[0],regions:[{page:2,bbox:[0,0,100,100]}]}],templateVersion:2});
      await call('PUT',path+'/alignment',200,teacher,{items:a.items,templateVersion:2});
      expect((await call('GET',path+'/pages/1',200,student)).headers['content-type']).toBe('image/jpeg');
      await call('POST',path+'/start',200,teacher);await waitForSubmission(sub.id,'review');
      while(!received.includes('"stage":4')){const next=await reader.read();if(next.done)break;received+=decoder.decode(next.value);}
      expect(received).toContain('event: progress');expect(received).toContain('"stage":4,"status":"review","completed":1,"total":1');
    }finally{await reader.cancel();}
    const [attempt]=(await call('GET',`/batches/${b.id}/reviews`,200,teacher)).json();expect(attempt.grade.verdict).toBe('review');
    await call('GET',`/attempts/${attempt.id}/trace`,403,student);expect((await call('GET',`/attempts/${attempt.id}/trace`,200,teacher)).json()[0].final_status).toBe('review');
    const review=()=>app.inject({method:'POST',url:base+path+'/questions/q1/review',headers:{cookie:teacher},payload:{grade,lock,expectedVersion:attempt.reviewVersion,note:'Teacher verified'}});
    expect((await Promise.all([review(),review()])).map(v=>v.statusCode).sort()).toEqual([200,409]);
    expect(await db.list('feedback',{attemptId:attempt.id})).toMatchObject([{previous:{verdict:'review'},next:{verdict:'wrong'},note:'Teacher verified'}]);
    const pdf=await call('GET',path+'/export.pdf',200,teacher);expect(pdf.rawPayload.subarray(0,5).toString()).toBe('%PDF-');
    expect((await call('GET',`/batches/${b.id}/export/csv`,200,teacher)).body).toContain("'=synthetic");
    expect((await call('GET',`/batches/${b.id}/export/zip`,200,teacher)).rawPayload.subarray(0,2).toString()).toBe('PK');
    await call('GET',path+'/results',403,student);await call('GET',path+'/export.pdf',403,student);expect((await call('GET','/mistakes',200,student)).json()).toEqual([]);
    await call('PATCH',`/batches/${b.id}/publish`,200,teacher,{published:true,showAnswers:false});
    const restricted=(await call('GET',path+'/results',200,student)).json();expect(restricted.questions[0]).not.toHaveProperty('referenceAnswer');expect(restricted.attempts[0].grade).not.toHaveProperty('explanation');
    const [mistake]=(await call('GET','/mistakes?q=synthetic',200,student)).json();
    const topic=(await call('POST','/topics',201,student,{title:'Exercises'})).json();
    await call('PATCH','/mistakes/'+mistake.id,200,student,{topicIds:[topic.id],favorite:true});
    expect((await call('GET',`/mistakes?topicId=${topic.id}&favorite=true`,200,student)).json()).toHaveLength(1);
    expect((await call('PATCH','/mistakes/'+mistake.id,200,student,{title:'Updated title'})).json()).toMatchObject({topicIds:[topic.id],favorite:true});
    expect((await call('GET','/mistakes/'+mistake.id+'/hint',200,student)).json().source).toBe('fallback');
    await call('GET','/mistakes/'+mistake.id,403,outsider);
    expect((await call('POST',`/mistakes/${mistake.id}/corrections`,200,student,{answer:'A'})).json()).toMatchObject({correct:null});
    await call('PATCH','/me/prefs',200,student,{providerId:p.id});
    expect((await call('GET','/mistakes/'+mistake.id+'/hint',200,student)).json()).toMatchObject({source:'generated',hint:expect.stringContaining('符号')});
    expect(providerCalls.at(-1)?.json).not.toContain('Expected A');
    await call('POST',`/mistakes/${mistake.id}/embed`,200,student);
    expect((await call('GET','/mistakes?semantic=true&q=synthetic',200,student)).json()[0].id).toBe(mistake.id);
    expect((await call('POST',`/mistakes/${mistake.id}/similar`,200,student)).json()).toEqual({question:'Another synthetic question'});
    await call('PATCH',`/batches/${b.id}/publish`,200,teacher,{published:true,showAnswers:true});
    expect((await call('PATCH',`/batches/${b.id}/publish`,200,teacher,{published:false})).json()).toMatchObject({published:false,showAnswers:true});
    await call('PATCH',`/batches/${b.id}/publish`,200,teacher,{published:true});
    expect((await call('POST',`/mistakes/${mistake.id}/corrections`,200,student,{answer:'A'})).json()).toMatchObject({correct:true});
    await call('POST',path+'/questions/q1/regrade',200,teacher);await waitForSubmission(sub.id,'review');
    expect(await db.list('attempts',{submissionId:sub.id})).toHaveLength(2);
    await call('GET','/mistakes/'+mistake.id,403,student);
    await call('POST',path+'/questions/q1/review',200,teacher,{grade,lock,expectedVersion:3});
    expect((await call('GET','/mistakes/'+mistake.id,200,student)).json()).toMatchObject({favorite:true,topicIds:[topic.id],corrections:[{correct:null},{correct:true}]});
    // Hold a concurrent favorite/correction write while the real DELETE route
    // discovers the topic relation from the previously committed snapshot.
    if(pg){
      let unlock!:()=>void,locked!:()=>void,scanned!:()=>void;
      const released=new Promise<void>(r=>{unlock=r;}),held=new Promise<void>(r=>{locked=r;}),discovered=new Promise<void>(r=>{scanned=r;});
      const extra={answer:'concurrent',hint:'',correct:null,createdAt:now()};
      const edit=pg.transaction(async r=>{const row=(await r.lock('mistakes',mistake.id))!;locked();await released;await r.put('mistakes',{...row,favorite:false,corrections:[...row.corrections,extra]});});
      await held;
      const list=PgRepositories.prototype.list;
      const spy=vi.spyOn(PgRepositories.prototype,'list').mockImplementation(async function(this:PgRepositories,...args:Parameters<PgRepositories['list']>){const rows=await Reflect.apply(list,this,args);if(args[0]==='mistakes')scanned();return rows;});
      const deletion=call('DELETE','/topics/'+topic.id,204,student);
      try{await Promise.race([discovered,deletion]);}finally{unlock();spy.mockRestore();}
      await Promise.all([edit,deletion]);
      expect(await pg.get('mistakes',mistake.id)).toMatchObject({favorite:false,topicIds:[],corrections:[{correct:null},{correct:true},extra]});
    }
    const ad=(await call('POST','/batches',201,teacher,{title:'Ad hoc'})).json();
    const adSub=(await call('POST','/batches/'+ad.id+'/submissions',201,teacher,{label:'Synthetic'})).json();
    const adPath='/submissions/'+adSub.id,draftAd=(await db.get('submissions',adSub.id))!;
    await db.put('submissions',{...draftAd,sources:[{key:'synthetic/source',mime:'application/pdf',bytes:32_000_000}]});
    await call('POST',adPath+'/files',413,teacher,{mime:'image/png',data:jpg.toString('base64')});
    expect((await db.get('submissions',adSub.id))?.sources).toHaveLength(1);
    await db.put('submissions',{...draftAd,stage:1,status:'alignment'});
    await db.put('pages',{...(await db.list('pages',{submissionId:sub.id}))[0],id:randomUUID(),submissionId:adSub.id});
    const adHoc=[standard,{...standard,id:'q3',no:'3'}],items=adHoc.map((q,i)=>({questionId:q.id,no:q.no,regions:[{page:1,bbox:[i*500,0,i*500+300,300]}]}));
    await call('PUT',adPath+'/alignment',422,teacher,{adHoc,items});
    const waiver={issue:'题号不连续',reason:'题号 2 为不计分示例'};
    const aligned=(await call('PUT',adPath+'/alignment',200,teacher,{adHoc,items,waivedIssues:[waiver]})).json();expect(aligned).toMatchObject({confirmed:true,issues:['题号不连续'],waivedIssues:[{...waiver,teacherId:expect.any(String)}]});
    const nested=adHoc.map((q,i)=>({...q,no:i?'1(3)':'1(1)'})).concat({...standard,id:'extra',no:'附加题'});
    const boxes=nested.map((q,i)=>({questionId:q.id,no:q.no,regions:[{page:1,bbox:[i*300,0,i*300+200,300]}]}));
    const renumber={code:'discontinuous_numbering',group:'1',reason:'第 (2) 问为示范'};
    const extra={code:'non_numeric_label',questionId:'extra',reason:'确认附加题标题'};
    const pending=(await call('PUT',adPath+'/alignment',200,teacher,{adHoc:nested,items:boxes,confirmed:false})).json();
    expect(pending.waivableIssues).toEqual(expect.arrayContaining([{code:'discontinuous_numbering',group:'1',message:'题号不连续（1）：1, 3'},{code:'non_numeric_label',questionId:'extra',message:'题号需确认：附加题'}]));
    await call('PUT',adPath+'/alignment',422,teacher,{adHoc:nested,items:boxes,waivedIssues:[renumber]});
    await call('PUT',adPath+'/alignment',400,teacher,{adHoc:nested,items:boxes,waivedIssues:[renumber,{issue:'题号不连续（1）：1, 3',reason:'Duplicate selector'},extra]});
    await call('PUT',adPath+'/alignment',422,teacher,{adHoc:nested.slice(0,2),items:boxes,waivedIssues:[renumber,extra]});
    await call('PUT',adPath+'/alignment',422,teacher,{adHoc:nested,items:[{...boxes[0],regions:[...boxes[0].regions,...boxes[0].regions]},...boxes.slice(1)],waivedIssues:[renumber,extra]});
    await call('PUT',adPath+'/alignment',422,teacher,{adHoc:nested,items:[{...boxes[0],regions:[{...boxes[0].regions[0],page:2}]},...boxes.slice(1)],waivedIssues:[renumber,extra]});
    const confirmed=(await call('PUT',adPath+'/alignment',200,teacher,{adHoc:nested,items:boxes,waivedIssues:[renumber,{issue:'题号需确认：附加题',reason:extra.reason}]})).json();
    expect(confirmed).toMatchObject({confirmed:true,waivedIssues:[{identifier:{code:renumber.code,group:'1'}},{identifier:{code:extra.code,questionId:'extra'}}]});
    const doc=(await call('GET','/openapi.json',200)).json();expect(doc.openapi).toBe('3.1.0');expect(doc.components.securitySchemes.cookieAuth.name).toBe('hongbi_session');
    expect(doc.paths['/api/v2/batches/{id}/progress']).toHaveProperty('get');expect(doc.paths['/api/v2/templates/{id}']).toHaveProperty('put');expect(doc.paths['/api/v2/submissions/{id}/results'].get.responses['200']).toHaveProperty('content');
    await call('POST','/auth/logout',204,teacher);await call('GET','/me',401,teacher);
  }finally{
    streams.abort();await runner.drain();await app.close();await worker?.close();await dispatcher?.close();redisEvents?.close();limiter?.close();await pg?.close();providerHttp.closeAllConnections();await new Promise<void>(r=>providerHttp.close(()=>r()));await rm(root,{recursive:true,force:true});
  }
},25000);
