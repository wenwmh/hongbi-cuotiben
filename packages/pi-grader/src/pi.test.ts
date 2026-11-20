import { createServer } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { AssistantMessage, JsonObject } from '@earendil-works/pi-ai';
import { question } from '@hongbi/schema';
import { LocalFsStorageAdapter, PyToolsClient } from '@hongbi/grading-core';
import { CallStopped, GradingExecutor, PiGraderNode, withHardTimeout } from './index.js';
import type { GradingInput } from './index.js';
const dirs:string[]=[];
afterEach(async()=>{for(const d of dirs.splice(0))await rm(d,{recursive:true,force:true});});
const locked={transcript:'A',answer_kind:'text',legibility:'clear',answer_page:1,answer_bbox:[0,0,200,200],checked_pages:[1],uncertainties:[]};
const valid={verdict:'correct',earned_score:1,max_score:1,rubric_breakdown:[{item_id:'r',max:1,earned:1,evidence:'Observed A'}],hint:'',explanation:'',knowledge_points:[],confidence:0.99,review_needed:false};
async function input():Promise<GradingInput>{const dir=await mkdtemp(join(tmpdir(),'hongbi-pi-test-'));dirs.push(dir);const jpeg='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC';const storage=new LocalFsStorageAdapter(dir);await storage.put('one.jpg',Buffer.from(jpeg,'base64'));
return {attemptId:'attempt',submissionId:'s',config:{provider:'fake',model:'synthetic',baseUrl:'https://example.com',api:'openai-completions',key:'synthetic',admin:false,inputCost:0,outputCost:0},question:question.parse({id:'q',no:'1',kind:'written',stem:'solve',referenceAnswer:'SECRET_TEACHER_A',maxScore:1,rubric:[{id:'r',max:1,description:'test'}]}),regions:[{page:1,bbox:[0,0,200,200]}],pages:[{id:'p',submissionId:'s',page:1,width:1,height:1,previewKey:'one.jpg',fullKey:'one.jpg',rotation:0,matrix:[1,0,0,1,0,0],sourceIndex:0,sourcePage:1}],storage,py:new PyToolsClient('http://127.0.0.1:1'),vision:async()=>({type:'image',mimeType:'image/png',data:jpeg}),timeoutMs:8000};}
function mock(turns:[string,JsonObject,string?][][],check?:(names:string[],ctx:string,turn:number)=>void){let n=0;return new PiGraderNode((m,c)=>{
  const stream=createAssistantMessageEventStream(),current=n++,tools=turns[current]??[];
  check?.(c.messages.flatMap(m=>m.role==='system'?(m.toolsAdded??[]).map(t=>t.name):[]),JSON.stringify(c.messages),current);
  const message:AssistantMessage={role:'assistant',content:tools.map(([name,args,id],i)=>({type:'toolCall',id:id??'call_'+current+'_'+i,name,arguments:args})),api:m.api,provider:m.provider,model:m.id,timestamp:Date.now(),usage:{input:10,output:5,cacheRead:0,cacheWrite:0,totalTokens:15,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:tools.length?'toolUse':'stop'};
  queueMicrotask(()=>{stream.push({type:'start',partial:message});stream.push({type:'done',reason:tools.length?'toolUse':'stop',message});stream.end();});return stream;
});}
it('loads the actual SDK, blocks both Phase B state tools, then exchanges a real MCP image and submits after lock',async()=>{
 const inspections:{names:string[];context:string}[]=[];
 const node=mock([[['get_question_rubric',{}],['submit_grade',valid]],[['mcp__grading__view_page',{page:1}]],[['lock_student_work',locked]],[['get_question_rubric',{}]],[['submit_grade',valid]]],(names,context)=>inspections.push({names,context}));
 const result=await node.grade({...await input(),instructions:'PHASE_B_TEACHER_INSTRUCTIONS'});
 expect(result.trace).toMatchObject({final_verdict:'correct',token_usage:{input:50,output:25}});
 expect(inspections[0].names.sort()).toEqual(['get_question_rubric','lock_student_work','mcp__grading__compare_visual','mcp__grading__crop_and_zoom','mcp__grading__enhance_crop','mcp__grading__run_sympy_check','mcp__grading__verify_math_equivalence','mcp__grading__view_page','submit_grade'].sort());
 expect(result.trace.tool_calls.slice(0,2).every(t=>t.blocked)).toBe(true);
 expect(inspections[3].context).not.toContain('SECRET_TEACHER_A');expect(inspections[4].context).toContain('SECRET_TEACHER_A');expect(inspections[3].context).not.toContain('PHASE_B_TEACHER_INSTRUCTIONS');expect(inspections[4].context).toContain('PHASE_B_TEACHER_INSTRUCTIONS');
 expect(result.trace.tool_calls.find(t=>t.tool==='view_page')?.result).toMatchObject({width:1});
 expect(inspections[2].context).toContain('image/jpeg');expect(JSON.stringify(result.trace)).not.toContain('base64');
});
it('uses the actual SDK compatibility stream and runtime credential injection against HTTP',async()=>{
 const i=await input();const requests:{auth?:string;body:{messages:unknown[];stream:boolean}}[]=[];
 let rateLimited=false,emptyUsage=false;
 const server=createServer(async(req,res)=>{
   const chunks:Buffer[]=[];for await(const c of req)chunks.push(c);
   const body=JSON.parse(Buffer.concat(chunks).toString()),turn=requests.length;requests.push({auth:req.headers.authorization,body});
   if(rateLimited){res.writeHead(429,{'Content-Type':'application/json','Retry-After':'601'}).end('{"error":{"message":"synthetic rate limit"}}');return;}
   const [name,args]=[['lock_student_work',locked],['get_question_rubric',{}],['submit_grade',valid]][turn]??['submit_grade',valid];
   res.writeHead(200,{'Content-Type':'text/event-stream'});
   const chunk={id:'response-'+turn,object:'chat.completion.chunk',created:1700000000,model:'synthetic'};
   const send=(extra:object)=>res.write('data: '+JSON.stringify({...chunk,...extra})+'\n\n');
   send({choices:[{index:0,delta:{role:'assistant',tool_calls:[{index:0,id:'call_'+turn,type:'function',function:{name,arguments:JSON.stringify(args)}}]},finish_reason:null}]});
   send({choices:[{index:0,delta:{},finish_reason:'tool_calls'}]});
   send({choices:[],usage:emptyUsage?{prompt_tokens:15}:{prompt_tokens:15,completion_tokens:7}});res.end('data: [DONE]\n\n');
 });
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const addr=server.address();if(!addr||typeof addr==='string')throw new Error('No HTTP port');
 const config={...i.config,baseUrl:`http://127.0.0.1:${addr.port}/v1`,admin:true,inputCost:1,outputCost:1};
 try{
   const grader=new PiGraderNode();const out=await grader.grade({...i,config});
   expect(out.trace).toMatchObject({final_verdict:'correct',token_usage:{input:45,output:21}});expect(out.trace.token_usage.cost_usd).toBeCloseTo(.000066);
   expect(requests.every(r=>r.body.stream&&r.auth==='Bearer '+config.key)).toBe(true);
   expect(JSON.stringify(requests[0].body.messages)).not.toContain('SECRET_TEACHER_A');
   expect(JSON.stringify(requests[2].body.messages)).toContain('SECRET_TEACHER_A');
   rateLimited=true;const blocked=await grader.grade({...i,config});expect(blocked).toMatchObject({retryAfterMs:601000,grade:{verdict:'review'}});
   expect(requests).toHaveLength(4);expect(blocked.trace.deliveredRegions).toEqual([]);
   rateLimited=false;emptyUsage=true;const unknown=await grader.grade({...i,config});expect(unknown.trace).toMatchObject({usageMissing:true,final_status:'budget_exceeded',rounds:[{usage:null}]});expect(requests).toHaveLength(5);
 }finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}
});
it('routes objective and symbolic work without showing the key, and upgrades a sign near-miss',async()=>{
 const i=await input();const pi=mock([[['lock_student_work',locked]],[['get_question_rubric',{}]],[['submit_grade',valid]]]);const upgrade=vi.spyOn(pi,'grade');
 const read:ConstructorParameters<typeof GradingExecutor>[1]=async(_config,prompt,_images,schema)=>{
   expect(prompt).not.toContain('SECRET_TEACHER_A');expect(prompt).not.toContain('Expected');
   return {data:schema.parse(locked),usage:{input:12,output:5,reasoning:0,cost_usd:.01}};
 };
 const executor=new GradingExecutor(pi,read);
 const objective=await executor.grade({...i,question:{...i.question,kind:'choice',referenceAnswer:'A'}});
 expect(objective.trace).toMatchObject({tier:'tier1_objective',final_verdict:'correct'});expect(upgrade).not.toHaveBeenCalled();
 const equivalence=vi.spyOn(i.py,'equivalence').mockResolvedValueOnce({equivalent:true,simplified_student:'x',simplified_reference:'x'}).mockResolvedValueOnce({equivalent:false,simplified_student:'x',simplified_reference:'-x'});
 const numeric={...i,question:{...i.question,kind:'short_math' as const,referenceAnswer:'A'}};
 const identical=await executor.grade(numeric);expect(identical.trace).toMatchObject({tier:'tier2_symbolic',final_verdict:'correct'});
 const near=await executor.grade({...numeric,question:{...numeric.question,referenceAnswer:'-A'}});
 expect(equivalence).toHaveBeenCalledTimes(3);expect(upgrade).toHaveBeenCalledOnce();
 expect(near.trace.tool_calls.map(t=>t.tool)).toEqual(['lock_student_work','verify_math_equivalence','tier_upgrade','lock_student_work','get_question_rubric','submit_grade','verify_math_equivalence']);
 expect(near.grade.verdict).toBe('review');
 expect(near.trace.token_usage).toMatchObject({input:42,output:20,cost_usd:.01});
});
it('enforces max_turns and hard timeout',async()=>{
 const i=await input();const node=mock([[['get_question_rubric',{}]],[['lock_student_work',locked]]]);
 const out=await node.grade({...i,maxTurns:1});expect(out.trace.final_status).toBe('budget_exceeded');expect(out.grade.verdict).toBe('review');expect(out.trace.tool_calls).toHaveLength(1);
 expect((await node.grade({...i,maxInput:10})).trace.final_status).toBe('budget_exceeded');
 const noImage=await mock([]).grade({...i,timeoutMs:250,vision:()=>new Promise(()=>{})});expect(noImage.trace.final_status).toBe('timeout');
 let aborted=false;await expect(withHardTimeout(()=>new Promise(()=>{}),20,()=>{aborted=true;})).rejects.toThrow('Hard timeout');expect(aborted).toBe(true);
});
it('rejects a fabricated second-page blank check and accepts actual second-page delivery',async()=>{
 const i=await input();i.pages.push({...i.pages[0],id:'p2',page:2,sourcePage:2});i.regions.push({...i.regions[0],page:2});
 const blank={transcript:'',answer_kind:'blank',legibility:'blank',checked_pages:[1,2],uncertainties:[]};
 const refused=await mock([[['lock_student_work',blank]],[['get_question_rubric',{}]]]).grade(i);
 expect(refused.lock).toBeUndefined();expect(refused.trace.deliveredPages).toEqual([]);expect(refused.trace.deliveredRegions?.map(r=>r.page)).toEqual([1]);
 expect(refused.trace.tool_calls[0].result).toEqual(expect.arrayContaining([expect.stringContaining('宿主送达')]));expect(refused.trace.tool_calls[1].blocked).toBe(true);
 const sameTurn=await mock([[['mcp__grading__view_page',{page:2}],['lock_student_work',blank]]]).grade(i);expect(sameTurn.lock).toBeUndefined();
 const delivered=await mock([[['mcp__grading__view_page',{page:2}]],[['lock_student_work',blank]]]).grade(i);
 expect(delivered.lock).toMatchObject({answer_kind:'blank'});expect(delivered.trace.deliveredPages).toEqual([2]);
});
it('records Pi unknown-tool / invalid argument events without confusing no-grade or provider failures',async()=>{
 const i=await input();const out=await mock([[['unknown_tool',{}],['mcp__grading__view_page',{page:'not-page'}]]]).grade(i);
 expect(out.trace.tool_calls.map(c=>[c.tool,c.call_id,c.validation_error])).toEqual([['unknown_tool','call_0_0',true],['view_page','call_0_1',true]]);
 expect(out.trace.final_status).toBe('tool_validation_error');expect(out.trace.rounds?.map(r=>r.usage?.input)).toEqual([10,10]);
 expect((await mock([]).grade(i)).trace.final_status).toBe('no_grade_submitted');
});
it('stops escalation on pause or unknown usage and shares one deadline',async()=>{
 const i=await input();i.question={...i.question,kind:'short_math',referenceAnswer:'-A'};
 const pi=mock([]),escalate=vi.spyOn(pi,'grade');
 let paused=false;
 const reader:NonNullable<ConstructorParameters<typeof GradingExecutor>[1]>=async(_cfg,_prompt,_images,schema,_name,_signal,maxTokens)=>{
  expect(maxTokens).toBe(9);paused=true;return {data:schema.parse(locked),usage:{input:2,output:1,reasoning:0,cost_usd:.01}};
 };
 vi.spyOn(i.py,'equivalence').mockResolvedValue({equivalent:false,simplified_student:'A',simplified_reference:'-A'});
 const out=await new GradingExecutor(pi,reader).grade({...i,maxOutput:9,beforePaid:async()=>{if(paused)throw new CallStopped();}});
 expect(out.trace).toMatchObject({final_status:'aborted',token_usage:{input:2,output:1}});expect(escalate).not.toHaveBeenCalled();
 const missing=await new GradingExecutor(pi,async(...args)=>({...await reader(...args),usageMissing:true})).grade({...i,maxOutput:9});
 expect(missing.trace).toMatchObject({usageMissing:true,rounds:[{usage:null}],final_status:'budget_exceeded'});expect(escalate).not.toHaveBeenCalled();
 const start=Date.now();const timeout=await new GradingExecutor(pi,reader).grade({...i,maxOutput:9,timeoutMs:60,vision:()=>new Promise(()=>{})});
 expect(timeout.trace.final_status).toBe('timeout');expect(Date.now()-start).toBeLessThan(500);
});
it.skipIf(!process.env.TEST_PY_URL)('does not turn an unsafe real-domain match into full credit after Pi escalation',async()=>{
 const i=await input(),py=new PyToolsClient(process.env.TEST_PY_URL!),work={...locked,transcript:'x/x'};
 const pi=mock([[['lock_student_work',work]],[['get_question_rubric',{}]],[['submit_grade',valid]]]);
 const read:NonNullable<ConstructorParameters<typeof GradingExecutor>[1]>=async(_cfg,_prompt,_images,schema)=>({data:schema.parse({...work,uncertainties:['Inspect notation']}),usage:{input:5,output:3,reasoning:0,cost_usd:.01}});
 const out=await new GradingExecutor(pi,read).grade({...i,py,question:{...i.question,kind:'short_math',referenceAnswer:'1'}});
 expect(out.grade.verdict).toBe('review');expect(out.trace).toMatchObject({initial_tier:'tier2_symbolic',final_tier:'tier3_pi_agent',escalated:true});
 expect(out.trace.tool_calls.at(-1)).toMatchObject({tool:'verify_math_equivalence',result:{equivalent:false}});
});

it.each(['wrong','partial'] as const)('checks real symbolic equivalence against Pi %s',async verdict=>{
  const i=await input(),work={...locked,transcript:'1+1'},earned=verdict==='wrong'?0:.5;
  const py=new PyToolsClient(process.env.TEST_PY_URL??'http://127.0.0.1:1');
  if(!process.env.TEST_PY_URL)vi.spyOn(py,'equivalence').mockResolvedValue({equivalent:true,simplified_student:'2',simplified_reference:'2'});
  const node=mock([[['lock_student_work',work]],[['get_question_rubric',{}]],[['submit_grade',{...valid,verdict,earned_score:earned,rubric_breakdown:[{...valid.rubric_breakdown[0],earned}]}]]]);
  const out=await node.grade({...i,py,question:{...i.question,kind:'short_math',referenceAnswer:'2'}});
  expect(out.grade).toMatchObject({verdict:'review',review_reason:expect.stringContaining('等价性证明冲突')});
});

it.skipIf(!process.env.TEST_PY_URL).each([
  ['correct','6','review',false],['correct','cannot verify','review',null],['wrong','6*x','review',true],['partial','6x','partial',true],['correct','6*x','correct',true],
] as const)('cross-checks multi-rubric short_math %s vs %s',async(kind,reference,expected,equivalent)=>{
  const i=await input(),py=new PyToolsClient(process.env.TEST_PY_URL!),work={...locked,transcript:'2x\\sqrt{9}'};
  const rubric=[{id:'steps',max:.5,description:'steps'},{id:'answer',max:.5,description:'answer'}];
  const earned=kind==='wrong'?0:kind==='partial'?.5:1;
  const grade={...valid,verdict:kind,earned_score:earned,rubric_breakdown:rubric.map((r,j)=>({item_id:r.id,max:r.max,earned:kind==='correct'||kind==='partial'&&j===1?r.max:0,evidence:'Synthetic'}))};
  const pi=mock([[['lock_student_work',work]],[['get_question_rubric',{}]],[['submit_grade',grade]]]);
  const out=await new GradingExecutor(pi).grade({...i,py,question:{...i.question,kind:'short_math',referenceAnswer:reference,rubric}});
  expect(out.grade.verdict).toBe(expected);
  expect(out.trace.tool_calls.at(-1)).toMatchObject({tool:'verify_math_equivalence',result:{equivalent}});
});

it('does not allow Phase B to skip the rubric; instructions route objective work through Pi',async()=>{
  const i=await input(),read=vi.fn();let sawInstructions=false;
  const node=mock([[['lock_student_work',locked]],[['submit_grade',valid]],[['get_question_rubric',{}]],[['submit_grade',valid]]],(_,ctx,n)=>{if(n===3)sawInstructions=ctx.includes('TEACHER_CONSTRAINT');});
  const out=await new GradingExecutor(node,read).grade({...i,question:{...i.question,kind:'choice',referenceAnswer:'A'},instructions:'TEACHER_CONSTRAINT'});
  expect(read).not.toHaveBeenCalled();expect(sawInstructions).toBe(true);expect(out.grade.verdict).toBe('correct');
  expect(out.trace.tool_calls[1].result).toEqual(expect.arrayContaining([expect.stringContaining('读取评分标准')]));
});

it.each(['repeat','blank'] as const)('rejects %s visual tool IDs before either parallel call runs',async kind=>{
  const i=await input();i.pages.push({...i.pages[0],id:'p2',page:2});
  const node=mock([[['mcp__grading__view_page',{page:1},'same'],['mcp__grading__view_page',{page:2},kind==='repeat'?'same':'']]]);
  const out=await node.grade(i);
  expect(out.trace).toMatchObject({final_status:'tool_validation_error',deliveredPages:[],tool_calls:[],rounds:[{validation_error:true}]});
  expect(out.grade.review_reason).toContain('toolCallId');
});

it('cannot use a tiny second-page crop to prove a whole region blank',async()=>{
  const i=await input();i.pages.push({...i.pages[0],id:'p2',page:2});i.regions.push({...i.regions[0],page:2});
  const out=await mock([[['mcp__grading__crop_and_zoom',{page:2,bbox:[0,0,10,10]}]],[['lock_student_work',{transcript:'',answer_kind:'blank',legibility:'blank',checked_pages:[1,2],uncertainties:[]}]]]).grade(i);
  expect(out.trace.deliveredRegions).toEqual([{page:1,bbox:[0,0,200,200]},{page:2,bbox:[0,0,10,10]}]);
  expect(out.lock).toBeUndefined();
});

async function localModel(i:GradingInput,handler:import('node:http').RequestListener,run:(config:GradingInput['config'])=>Promise<void>){
  const server=createServer(handler);await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  try{const address=server.address();if(!address||typeof address==='string')throw new Error('No port');await run({...i.config,admin:true,baseUrl:'http://127.0.0.1:'+address.port+'/v1'});}
  finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}
}

it.each(['pause','429','network'] as const)('does not commit undelivered images on %s before/after visual tools',async failure=>{
  for(const failRound of [0,1]){
    const i=await input();i.pages.push({...i.pages[0],id:'p2',page:2});i.regions.push({...i.regions[0],page:2});let requests=0;
    await localModel(i,async(req,res)=>{
      for await(const _ of req){/* drain */}
      const n=requests++;
      if(n===failRound){if(failure==='network')req.socket.destroy();else res.writeHead(429,{'Retry-After':'1'}).end('{}');return;}
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      const base={id:'r',object:'chat.completion.chunk',created:1700000000,model:'synthetic'};
      for(const value of [{choices:[{index:0,delta:{role:'assistant',tool_calls:[{index:0,id:'page-two',type:'function',function:{name:'mcp__grading__view_page',arguments:'{"page":2}'}}]},finish_reason:'tool_calls'}]},{choices:[],usage:{prompt_tokens:10,completion_tokens:2}}])res.write('data: '+JSON.stringify({...base,...value})+'\n\n');
      res.end('data: [DONE]\n\n');
    },async config=>{
      const out=await new PiGraderNode().grade({...i,config,beforePaid:async()=>{if(failure==='pause'&&requests===failRound)throw new CallStopped();}});
      expect(requests).toBe(failRound+Number(failure!=='pause'));
      expect(out.trace.deliveredPages).toEqual([]);
      expect(out.trace.deliveredRegions?.map(r=>r.page)).toEqual(failRound?[1]:[]);
      if(failRound)expect(out.trace.tool_calls[0].tool).toBe('view_page');
    });
  }
});

it.each(['duplicate_id','same_delta','next_chunk','valid_fragment','valid_fragment_cr'] as const)('audits OpenAI wire tool identity: %s',async variant=>{
  const i=await input();i.pages.push({...i.pages[0],id:'p2',page:2});
  const eol=variant==='valid_fragment_cr'?'\r':'\n',isValid=variant==='valid_fragment'||variant==='valid_fragment_cr';
  await localModel(i,async(req,res)=>{
    for await(const _ of req){/* drain */}
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const base={id:'r',object:'chat.completion.chunk',created:1700000000,model:'synthetic'};
    const first={index:0,id:'duplicate',type:'function',function:{name:'mcp__grading__view_page'}};
    const next={...first,index:variant==='duplicate_id'?1:0,function:{...first.function,arguments:'{"page":2}'}};
    const batches=variant==='next_chunk'?[[first],[next]]:isValid?[[first],[{index:0,function:{arguments:next.function.arguments}}]]:[[first,next]];
    for(const [idx,tool_calls] of batches.entries())res.write('data: '+JSON.stringify({...base,choices:[{index:0,delta:{role:'assistant',tool_calls},finish_reason:idx===batches.length-1?'tool_calls':null}]})+eol+eol);
    res.write('data: '+JSON.stringify({...base,choices:[],usage:{prompt_tokens:10,completion_tokens:2}})+eol+eol);
    res.end('data: [DONE]'+eol+eol);
  },async config=>{
    let rounds=0;
    const out=await new PiGraderNode().grade({...i,config,beforePaid:async()=>{if(++rounds>1)throw new CallStopped();}});
    if(isValid){
      expect(out.trace.tool_calls).toMatchObject([{tool:'view_page'}]);
      expect(out.trace.tool_calls[0].blocked).not.toBe(true);
      expect(out.trace).toMatchObject({usageMissing:false,token_usage:{input:10,output:2}});
    } else expect(out.trace).toMatchObject({final_status:'tool_validation_error',deliveredPages:[],tool_calls:[],rounds:[{validation_error:true}]});
  });
});

it.each([{prompt_tokens:20},{prompt_tokens:20,completion_tokens:0,prompt_cache_hit_tokens:21}])('stops paying when the last SDK usage is incomplete or mismatched: %j',async usage=>{
  const i=await input();let requests=0;
  await localModel(i,async(req,res)=>{
    for await(const _ of req){/* drain */}requests++;
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const base={id:'r',object:'chat.completion.chunk',created:1700000000,model:'synthetic'};
    const calls=[{index:0,id:'lock',type:'function',function:{name:'lock_student_work',arguments:JSON.stringify(locked)}}];
    for(const chunk of [{choices:[],usage:{prompt_tokens:10,completion_tokens:4}},{choices:[{index:0,delta:{role:'assistant',tool_calls:calls},finish_reason:'tool_calls',usage}]}])res.write('data: '+JSON.stringify({...base,...chunk})+'\n\n');
    res.end('data: [DONE]\n\n');
  },async config=>{
    const out=await new PiGraderNode().grade({...i,config});
    expect(out.grade.verdict).toBe('review');expect(requests).toBe(1);
    expect(out.trace).toMatchObject({final_status:'budget_exceeded',usageMissing:true,rounds:[{usage:null}]});
  });
});

it('clamps the actual Anthropic high-thinking HTTP payload to 128 tokens',async()=>{
  const i=await input();let sent:Record<string,unknown>|undefined;
  await localModel(i,async(req,res)=>{
    const chunks=[];for await(const c of req)chunks.push(c);sent=JSON.parse(Buffer.concat(chunks).toString());
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const emit=(type:string,data:object)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n');
    emit('message_start',{message:{id:'m',type:'message',role:'assistant',model:'synthetic',content:[],stop_reason:null,usage:{input_tokens:10,output_tokens:0}}});
    emit('message_delta',{delta:{stop_reason:'end_turn'},usage:{output_tokens:2}});
    emit('message_stop',{});res.end();
  },async config=>{
    const out=await new PiGraderNode().grade({...i,config:{...config,api:'anthropic-messages'},thinking:'high',maxOutput:128});
    expect(sent).toMatchObject({max_tokens:128});expect(sent).not.toHaveProperty('thinking');
    expect(out.trace).toMatchObject({usageMissing:false,token_usage:{input:10,output:2}});
  });
});

it('records an HTTP 200 non-JSON fast response as a decode failure round',async()=>{
  const i=await input();
  await localModel(i,async(req,res)=>{for await(const _ of req){/* drain */}res.writeHead(200,{'Content-Type':'text/html'}).end('<html>not JSON</html>');},async config=>{
    const out=await new GradingExecutor().grade({...i,config,question:{...i.question,kind:'choice',referenceAnswer:'A'}});
    expect(out.trace).toMatchObject({final_status:'tool_validation_error',usageMissing:true,rounds:[{usage:null,decode_error:true,validation_error:true}]});
  });
});
