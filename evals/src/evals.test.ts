import { createServer } from 'node:http';
import { execFile as exec } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { blindReadLock, executionTrace, gradeResult } from '@hongbi/schema';
import { diff, evaluate, gateCheck, groundTruth, manifest, matchTranscript, METRICS_VERSION, report } from './index.js';
import { runV1 } from './v1.js';
import { question } from '@hongbi/schema';
import type { Sample } from './index.js';

const execFile=promisify(exec);
const verified={mode:'live',adapter:'v2-workflow',endpoint_host:'fixture.example',model:'synthetic',api:'openai-completions',config_digest:'a'.repeat(64),fixture_digest:null} as const;
const textLock=(transcript:string)=>blindReadLock.parse({answer_kind:'text',legibility:'clear',transcript,answer_page:1,answer_bbox:[0,0,100,100],checked_pages:[1],uncertainties:[]});
const blank=blindReadLock.parse({answer_kind:'blank',legibility:'blank',transcript:'',checked_pages:[1,2],uncertainties:[]});
const grade=(verdict:'wrong'|'correct'|'review')=>gradeResult.parse({verdict,earned_score:verdict==='review'?null:verdict==='correct'?2:0,max_score:2,rubric_breakdown:verdict==='review'?[]:[{item_id:'r',earned:verdict==='correct'?2:0,max:2,evidence:'Synthetic'}],hint:'',explanation:'<script>synthetic</script>',knowledge_points:[],review_needed:verdict==='review',review_reason:verdict==='review'?'unclear':undefined});
const trace=(tier:string,final_status:string,final_verdict:string,cost_usd:number)=>executionTrace.parse({id:'trace',attempt_id:'attempt',tier,provider:'synthetic',model:'model',duration_ms:20,token_usage:{input:10,output:2,reasoning:0,cost_usd},tool_calls:[{seq:1,tool:'crop_and_zoom',args:{page:1},artifact_key:'crop.jpg',duration_ms:10,validation_error:final_status==='schema_error'}],final_status,final_verdict});
const truth=(no:string,verdict_truth:'wrong'|'correct'|'blank',student_answer_truth:string,overrides={})=>({no,pages:[1],answer_kind:verdict_truth==='blank'?'blank':'text',student_answer_truth,verdict_truth,earned_truth:verdict_truth==='correct'?2:0,max_score:2,must_review:false,rubric_truth:[{item_id:'r',earned:verdict_truth==='correct'?2:0}],...overrides});
const dataset=[{id:'paper',submissions:[{id:'dev1',split:'dev'},{id:'dev2',split:'dev'},{id:'reserved',split:'holdout'}]}];
const samples:Sample[]=[{
  truth:groundTruth.parse({submission_id:'dev1',split:'dev',tags:['scan'],questions:[truth('1','correct','2',{pages:[1,2],kind:'short_math',difficulty_tags:['cross_page']}),truth('2','wrong','-3'),truth('3','blank','',{must_review:true})]}),
  predictions:[{no:'1',pages:[1],lock:textLock('1+1'),grade:grade('wrong'),trace:trace('tier1_objective','completed','wrong',0.01),questionImage:'artifacts/page.jpg',cropImages:['artifacts/crop.jpg','https://example.com/private.jpg']},{no:'2',pages:[1],lock:blank,grade:grade('correct'),trace:trace('tier2_symbolic','completed','correct',0.02)},{no:'3',pages:[1],lock:blank,grade:grade('review'),trace:trace('tier3_pi_agent','budget','review',0.03)},{no:'3',pages:[1]},{no:'extra',pages:[1]}],durationMs:100,stageCostUsd:0.04,
},{truth:groundTruth.parse({submission_id:'dev2',split:'dev',questions:[truth('1','correct','1'),truth('2','wrong','9',{must_review:true}),truth('3','wrong','4')]}),predictions:[{no:'1',pages:[1],lock:textLock('1'),grade:grade('correct'),trace:trace('tier1_objective','completed','correct',0.01)},{no:'3',pages:[1],grade:grade('review'),trace:trace('tier3_pi_agent','schema_error','review',0.01)}],durationMs:300}];

it('validates Golden manifests, identity, pages, scores and rubric sums',()=>{
  expect(manifest.safeParse({version:'v0',exams:dataset}).success).toBe(true);
  expect(manifest.safeParse({version:'v0',exams:[...dataset,...dataset]}).success).toBe(false);
  expect(manifest.safeParse({version:'v0',exams:[{id:'../escape',submissions:dataset[0].submissions}]}).success).toBe(false);
  for(const q of [truth('1','correct','1',{pages:[1,1]}),truth('1','blank','answered'),truth('1','wrong','1',{earned_truth:1}),truth('1','wrong','1',{rubric_truth:[{item_id:'r',earned:2}]})])expect(groundTruth.safeParse({submission_id:'one',split:'dev',questions:[q]}).success).toBe(false);
});

it('computes all five layers, compares regressions/fixes, and renders escaped offline bad cases',async()=>{
  const r=await evaluate(samples,async(a,b)=>a==='1+1'&&b==='2',7.5);
  expect(r.metrics.L1).toEqual({question_recall:5/6,missing_rate:1/6,extra_rate:1/6,duplicate_rate:1/6,cross_page_accuracy:0});
  expect(r.metrics.L2).toEqual({transcript_equivalence:2/5,blank_error_rate:1/4,false_blanks:1,invented_answers:0,missing_reads:2});
  expect(r.metrics.L3).toEqual({fnr:1/2,fpr:1,score_mae:1,all_score_mae:4/3,rubric_accuracy:1/3});
  expect(r.metrics.L4).toEqual({coverage:1/2,selective_accuracy:1/3,must_review_recall:1/2});
  expect(r.metrics.L5).toMatchObject({p50_ms:100,p95_ms:300,tier1:.4,tier2:.2,tier3:.4,mean_tools:1,circuit_break_rate:.2,schema_failure_rate:.2});
  expect(r.metrics.L5.mean_cost_usd).toBeCloseTo(.06);expect(r.metrics.L5.mean_cost_cny).toBeCloseTo(.45);
  const identity={dataset_fingerprint:'0'.repeat(64),split:'dev',metrics_version:METRICS_VERSION} as const;
  const comparable={...r,...identity,provenance:verified};
  const compatible={...identity,provenance:verified,metrics:{L1:{question_recall:1}},outcome:{...r.outcome,'dev1/1':'ok','dev2/1':'bad'} as const};
  const delta=diff(comparable,compatible);
  expect(()=>diff(comparable,{...compatible,split:'holdout'})).toThrow('split');
  expect(()=>diff(comparable,{...compatible,dataset_fingerprint:'1'.repeat(64)})).toThrow('fingerprint');
  expect(()=>diff(comparable,{...compatible,outcome:{}})).toThrow('question keys');
  expect(r.slices.cross_page).toMatchObject({questions:1,fnr:1,initial:{tier1_objective:1},schema_failure_rate:0});
  expect(gateCheck(r).passed).toBe(false);
  expect(delta.regressed).toEqual(['dev1/1']);expect(delta.fixed).toEqual(['dev2/1']);expect(delta.metrics.L1.question_recall.delta).toBeCloseTo(-1/6);
  const html=report(r,delta,'<unsafe>');expect(html).toContain('与基线对比');expect(html).toContain('artifacts/crop.jpg');expect(html).toContain('完整工具轨迹');expect(html).toContain('&lt;unsafe&gt;');expect(html).not.toContain('<script>');expect(html).not.toContain('https://example.com');
});

it('runs the built CLI with isolated dev data, baseline, and private static artifacts',async()=>{
  const root=await mkdtemp(join(tmpdir(),'hongbi-evals-'));
  const cli=fileURLToPath(new URL('../dist/cli.js',import.meta.url));
  const save=(name:string,value:unknown)=>writeFile(join(root,name),JSON.stringify(value));
  try{
    await save('manifest.json',{version:'synthetic-v0',exams:dataset});
    for(const s of samples){const dir=join('exams','paper','submissions',s.truth.submission_id);await mkdir(join(root,dir),{recursive:true});await save(join(dir,'ground_truth.json'),s.truth);}
    await mkdir(join(root,'artifacts'));const jpeg=Buffer.from([255,216,255,217]);for(const name of ['page','crop'])await writeFile(join(root,'artifacts',name+'.jpg'),jpeg);
    await save('predictions.json',samples.map(s=>({submission_id:s.truth.submission_id,predictions:s.predictions.map(p=>({...p,cropImages:p.cropImages?.filter(x=>x.startsWith('artifacts/'))})),durationMs:s.durationMs,stageCostUsd:s.stageCostUsd})));
    await save('profile.json',{mode:'predictions',path:join(root,'predictions.json'),pyUrl:process.env.TEST_PY_URL});
    await expect(execFile(process.execPath,[cli,'--suite','holdout','--data',root,'--config','profile.json'],{cwd:root})).rejects.toThrow('Holdout requires --allow-holdout');
    const args=[cli,'--suite','dev','--data',root,'--config','profile.json'];
    await expect(execFile(process.execPath,[...args,'--output',fileURLToPath(new URL('../../public/eval-runs',import.meta.url))],{cwd:root})).rejects.toThrow('--output must be outside');
    const r=await execFile(process.execPath,args,{cwd:root});expect(r.stdout).toContain('Report:');
    const [run]=await readdir(join(root,'eval-runs'));const out=join(root,'eval-runs',run);
    const card=JSON.parse(await readFile(join(out,'scorecard.json'),'utf8'));expect(card).toMatchObject({split:'dev',dataset:'synthetic-v0',metrics:{L4:{coverage:.5}},gate:{passed:false}});
    expect(await readdir(join(out,'artifacts'))).toHaveLength(2);
    expect(card.provenance).toEqual({mode:'predictions',unverified_provenance:true});
    await expect(execFile(process.execPath,[...args,'--strict-gate'],{cwd:root})).rejects.toMatchObject({code:2,stdout:expect.stringContaining('unverified_provenance')});
    await save('baseline.json',{...card,outcome:{...card.outcome,'dev1/1':'ok'}});
    await expect(execFile(process.execPath,[...args,'--baseline','baseline.json'],{cwd:root})).rejects.toMatchObject({code:1,stderr:expect.stringContaining('unverified_provenance')});
    expect((await Promise.all((await readdir(join(root,'eval-runs'))).map(d=>readdir(join(root,'eval-runs',d))))).filter(files=>files.includes('scorecard.json'))).toHaveLength(2);
    expect((await readFile(join(out,'report.html'),'utf8'))).toMatch(/<img loading="lazy" src="artifacts\//);
    const saved=JSON.parse(await readFile(join(out,'predictions.json'),'utf8'));
    const upstream={mode:'live',adapter:'v2-workflow',endpoint_host:'fixture.example:443',model:'synthetic',api:'openai-completions',config_digest:'a'.repeat(64),fixture_digest:'b'.repeat(64)};
    saved.provenance=upstream;
    const profile={mode:'predictions',path:join(root,'predictions.json'),assetRoot:out};
    await save('profile.json',profile);await save('predictions.json',saved);
    const again=join(root,'reimport');await execFile(process.execPath,[...args,'--output',again],{cwd:root});
    const [folder]=await readdir(again);
    for(const file of ['predictions.json','scorecard.json'])expect(JSON.parse(await readFile(join(again,folder,file),'utf8')).provenance).toEqual(upstream);
    await save('baseline.json',{...card,provenance:upstream,metrics:{...card.metrics,L3:{fpr:null}}});
    const baselineArgs=[...args,'--baseline','baseline.json'];
    const strictArgs=[...baselineArgs,'--strict-gate'];
    await expect(execFile(process.execPath,strictArgs,{cwd:root})).rejects.toMatchObject({code:2,stdout:expect.stringContaining('baseline.fnr')});
    const comparable={...card,provenance:upstream};
    for(const [patch,reason] of [[{provenance:undefined},'unverified_provenance'],[{dataset_fingerprint:'f'.repeat(64)},'dataset_fingerprint'],[{split:'holdout'},'split'],[{metrics_version:'999'},'metrics_version'],[{outcome:{}},'question keys']] as const){
      await save('baseline.json',{...comparable,...patch});
      await expect(execFile(process.execPath,baselineArgs,{cwd:root})).rejects.toMatchObject({code:1,stderr:expect.stringContaining(reason),stdout:''});
    }
    await save('baseline.json',comparable);
    await expect(execFile(process.execPath,baselineArgs,{cwd:root})).resolves.toMatchObject({stdout:expect.stringContaining('Report:')});
    await save('predictions.json',{...saved,predictions:saved.predictions.map((p:object)=>({...p,stageCostUnknown:1}))});
    await expect(execFile(process.execPath,[...args,'--strict-gate'],{cwd:root})).rejects.toMatchObject({code:2,stdout:expect.stringContaining('"name": "cost_unknown"')});
    await save('predictions.json',{...saved,dataset_fingerprint:'f'.repeat(64)});
    await expect(execFile(process.execPath,[...args,'--strict-gate'],{cwd:root})).rejects.toThrow('Incompatible predictions identity');
    await save('predictions.json',{...saved,predictions:[...saved.predictions,{submission_id:'not-in-dataset',durationMs:0,predictions:[]}]});
    await expect(execFile(process.execPath,[...args,'--strict-gate'],{cwd:root})).rejects.toThrow('Incompatible predictions submission set');
    saved.predictions[0].predictions[0].questionImage='../escape.jpg';
    await save('predictions.json',saved);await expect(execFile(process.execPath,args,{cwd:root})).rejects.toThrow('Invalid prediction image path');
  }finally{await rm(root,{recursive:true,force:true});}
},30000);
it('fails the strict CLI gate if four automatic grades lose traces while the review keeps its trace',async()=>{
  const root=await mkdtemp(join(tmpdir(),'hongbi-cost-gate-')),cli=fileURLToPath(new URL('../dist/cli.js',import.meta.url));
  const save=(file:string,value:unknown)=>writeFile(join(root,file),JSON.stringify(value));
  try{
    const caseDir='exams/paper/submissions/case';await mkdir(join(root,caseDir),{recursive:true});
    await save('manifest.json',{version:'synthetic',exams:[{id:'paper',submissions:[{id:'case',split:'dev'}]}]});
    const rows=[truth('1','correct','A'),truth('2','correct','B'),truth('3','wrong','C'),truth('4','wrong','D'),truth('5','wrong','E',{must_review:true})];
    await save(caseDir+'/ground_truth.json',{submission_id:'case',split:'dev',questions:rows});
    const predictions=rows.map((t,i)=>{const v=i===4?'review':t.verdict_truth==='correct'?'correct':'wrong';return {no:t.no,pages:[1],lock:textLock(t.student_answer_truth),grade:grade(v),trace:trace('tier1_objective','completed',v,0)};});
    const data=[{submission_id:'case',durationMs:5,predictions}];
    await save('profile.json',{mode:'predictions',path:'predictions.json'});await save('predictions.json',data);
    const args=[cli,'--data',root,'--config','profile.json'];
    async function run(name:string,strict:boolean){
      const out=join(root,name),command=execFile(process.execPath,[...args,'--output',out,...strict?['--strict-gate']:[]],{cwd:root});
      if(name==='missing'||name==='empty-usage'||name==='review-zero-usage')await expect(command).rejects.toMatchObject({code:2});else await command;
      const [r]=await readdir(out);return JSON.parse(await readFile(join(out,r,'scorecard.json'),'utf8'));
    }
    const identity=await run('identity',false);
    const envelope={dataset_fingerprint:identity.dataset_fingerprint,split:'dev',metrics_version:METRICS_VERSION,provenance:verified};
    await save('predictions.json',{...envelope,predictions:data});
    expect(await run('control',true)).toMatchObject({metrics:{L5:{cost_unknown:0}},gate:{passed:true}});
    await save('predictions.json',{...envelope,predictions:[{...data[0],predictions:predictions.map((p,i)=>i===4?p:{...p,trace:undefined})}]});
    expect(await run('missing',true)).toMatchObject({metrics:{L5:{cost_unknown:4}},gate:{passed:false}});
    await save('predictions.json',{...envelope,predictions:[{...data[0],predictions:predictions.map((p,i)=>({...p,trace:{...p.trace,token_usage:i===0?undefined:i===1?{input:0,output:0,reasoning:0,cost_usd:0}:p.trace.token_usage}}))}]});
    expect(await run('empty-usage',true)).toMatchObject({metrics:{L5:{cost_unknown:2}},gate:{passed:false}});
    await save('predictions.json',{...envelope,predictions:[{...data[0],predictions:predictions.map((p,i)=>i===4?{...p,trace:{...p.trace,rounds:[],token_usage:{input:0,output:0,reasoning:0,cost_usd:0}}}:p)}]});
    expect(await run('review-zero-usage',true)).toMatchObject({metrics:{L5:{cost_unknown:1}},gate:{passed:false}});
  }finally{await rm(root,{recursive:true,force:true});}
});

it('v1 baseline reuses the old locator, independent reader and teacher-answer rules without gold labels',async()=>{
 const q=question.parse({id:'q1',no:'1',kind:'choice',stem:'Synthetic',referenceAnswer:'B',maxScore:2,rubric:[{id:'r',description:'answer',max:2}]});
 const prompts:string[]=[];
 const r=await runV1([q],[{type:'image',mimeType:'image/jpeg',data:'/9j/2Q=='}],async(name,prompt)=>{
  prompts.push(name);expect(prompt).not.toContain('verdict_truth');
  const data=name==='scan:1'?{head:'new',readable:true,questions:[{n:'1',b:[0,0,1000,1000]}]}:{answers:[{id:'q1',no:'1',student_answer:'B',answer_kind:'text',legibility:'clear',source:'student_work',answer_page:1,answer_box:[10,10,100,100],ambiguities:[],checked_pages:[1]}]};
  return {data,usage:{input:10,output:2,reasoning:0,cost_usd:.01}};
 },'offline');
 expect(prompts).toEqual(['scan:1','read:1']);expect(r.predictions[0]).toMatchObject({grade:{verdict:'correct',earned_score:2},lock:{transcript:'B'},trace:{provider:'v1-baseline-v0'}});
 expect(await matchTranscript('short_math','X','x',async(a,b)=>a===b)).toBe(false);expect(await matchTranscript('choice','b','B')).toBe(true);
 const good=await evaluate(samples);Object.assign(good.metrics.L4,{coverage:.81,selective_accuracy:.97,must_review_recall:.86});Object.assign(good.metrics.L3,{fnr:.01,fpr:.02});good.metrics.L5.schema_failure_rate=0;
 expect(gateCheck(good).passed).toBe(true);expect(gateCheck(good,{dataset_fingerprint:'0'.repeat(64),metrics_version:METRICS_VERSION,split:'dev',outcome:good.outcome,metrics:{L3:{fnr:0}}}).passed).toBe(false);
});

it.skipIf(!process.env.TEST_PY_URL)('runs CLI Baseline v0 against real rendering and a synthetic v1 chat endpoint',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'hongbi-v1-eval-')),cli=fileURLToPath(new URL('../dist/cli.js',import.meta.url)),calls:string[]=[];let zero=false;
 const server=createServer(async(req,res)=>{const pieces=[];for await(const chunk of req)pieces.push(chunk);const body=JSON.parse(Buffer.concat(pieces).toString());const text=String(body.messages[0].content[0].text);calls.push(text);
   const data=text.includes('建议批改强度')?{head:'new',readable:true,questions:[{n:'1',b:[0,0,1000,1000]}]}:{answers:[{id:'q1',no:'1',student_answer:'B',answer_kind:'text',legibility:'clear',source:'student_work',answer_page:1,answer_box:[10,10,100,100],ambiguities:[],checked_pages:[1]}]};
   res.setHeader('Content-Type','application/json');res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(data)}}],usage:{prompt_tokens:zero?0:12,completion_tokens:zero?0:3}}));
 });
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const addr=server.address();if(!addr||typeof addr==='string')throw new Error('No server port');
 try{
   const student=join(dir,'exams','paper','submissions','case');await mkdir(join(student,'pages'),{recursive:true});
   await writeFile(join(student,'pages','01.png'),Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9WQAAAAASUVORK5CYII=','base64'));
   const save=(p:string,o:unknown)=>writeFile(join(dir,p),JSON.stringify(o));
   await save('manifest.json',{version:'v0',dataset_kind:'synthetic',exams:[{id:'paper',submissions:[{id:'case',split:'dev'}]}]});
   await save('exams/paper/template.json',{title:'Synthetic',questions:[{id:'q1',no:'1',kind:'choice',stem:'Synthetic',referenceAnswer:'B',maxScore:2,rubric:[{id:'r',description:'answer',max:2}]}]});
   await save('exams/paper/submissions/case/ground_truth.json',{submission_id:'case',split:'dev',questions:[truth('1','correct','B')]});
   await save('profile.json',{mode:'v1-baseline-v0',synthetic:true,pyUrl:process.env.TEST_PY_URL,baseUrl:'http://127.0.0.1:'+addr.port+'/v1',inputCost:1,outputCost:2,model:'baseline-fixture',apiKeyEnv:'SYNTHETIC_V1_KEY'});
   await execFile(process.execPath,[cli,'--data',dir,'--config','profile.json'],{cwd:dir,env:{...process.env,SYNTHETIC_V1_KEY:'test-only'}});
   const [id]=await readdir(join(dir,'eval-runs'));const path=join(dir,'eval-runs',id,'predictions.json'),raw=await readFile(path,'utf8'),doc=JSON.parse(raw);
   expect(doc).toMatchObject({split:'dev',dataset_fingerprint:expect.stringMatching(/^[a-f0-9]{64}$/),provenance:{mode:'v1-baseline-v0',model:'baseline-fixture'},predictions:[{submission_id:'case',predictions:[{grade:{verdict:'correct'}}]}]});
   expect(raw).not.toContain('test-only');expect(calls).toHaveLength(2);expect(calls[1]).not.toContain('verdict_truth');
   zero=true;const zeroDir=join(dir,'zero');
   await expect(execFile(process.execPath,[cli,'--data',dir,'--config','profile.json','--strict-gate','--output',zeroDir],{cwd:dir,env:{...process.env,SYNTHETIC_V1_KEY:'test-only'}})).rejects.toMatchObject({code:2});
   const [run]=await readdir(zeroDir),card=JSON.parse(await readFile(join(zeroDir,run,'scorecard.json'),'utf8'));
   expect(card).toMatchObject({metrics:{L5:{cost_unknown:2,mean_cost_usd:null}},gate:{passed:false}});
   const predicted=JSON.parse(await readFile(join(zeroDir,run,'predictions.json'),'utf8'));
   expect(predicted.predictions[0]).toMatchObject({stageCostUnknown:1,predictions:[{trace:{usageMissing:true,rounds:[{usage:null}]}}]});
 }finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await rm(dir,{recursive:true,force:true});}
});

it('strictly rejects missing/null baseline core metrics, unverified baseline identity and unknown costs',async()=>{
  const evaluated=await evaluate(samples),provenance={mode:'live',adapter:'v2-workflow',endpoint_host:'fixture.example',model:'synthetic',api:'openai-completions',config_digest:'a'.repeat(64),fixture_digest:null} as const;
  const current={...evaluated,provenance,dataset_fingerprint:'0'.repeat(64),split:'dev' as const,metrics_version:METRICS_VERSION} as const;
  Object.assign(current.metrics.L4,{coverage:1,selective_accuracy:1,must_review_recall:1});Object.assign(current.metrics.L3,{fnr:0,fpr:0});current.metrics.L5.schema_failure_rate=0;
  expect(gateCheck(current,undefined,undefined,true).passed).toBe(true);
  const {fnr,...rest}=current.metrics.L3;
  const baseline={...current,metrics:{...current.metrics,L3:{...rest,fpr:null}}};
  const comparison=diff(current,baseline,true);expect(comparison.invalid).toEqual(['baseline.fnr','baseline.fpr']);
  expect(gateCheck(current,baseline,comparison,true).passed).toBe(false);
  const unknown={...current,metrics:{...current.metrics,L5:{...current.metrics.L5,cost_unknown:1}}};
  expect(gateCheck(unknown,undefined,undefined,true)).toMatchObject({passed:false,checks:expect.arrayContaining([expect.objectContaining({name:'cost_unknown',passed:false})])});
  expect(()=>diff(current,{...current,provenance:{mode:'predictions',unverified_provenance:true}},true)).toThrow('unverified_provenance');
  expect((await evaluate([{...samples[0],stageCostUnknown:1}])).metrics.L5).toMatchObject({cost_unknown:1,mean_cost_usd:null,mean_cost_cny:null});
});

it.each([true,false])('counts failed schema rounds in L5 and tagged denominators (decode=%s)',async decode=>{
  const s=structuredClone(samples[0]);const p=s.predictions[0];p.trace={...p.trace!,tool_calls:[],rounds:[{usage:decode?null:p.trace!.token_usage,decode_error:decode||undefined,validation_error:true}],usageMissing:decode};s.predictions=[p];
  const r=await evaluate([s]);expect(r.metrics.L5).toMatchObject({schema_attempts:1,schema_failure_rate:1,cost_unknown:Number(decode)});
  expect(r.slices.cross_page).toMatchObject({schemaN:1,schema:1,schema_failure_rate:1});
});

it('accepts float noise in Golden score and rubric totals',()=>{
  const q=truth('1','correct','x',{max_score:.3,earned_truth:.1+.2,rubric_truth:[{item_id:'a',earned:.1},{item_id:'b',earned:.2}]});
  expect(groundTruth.safeParse({submission_id:'float',split:'dev',questions:[q]}).success).toBe(true);
});

it('v1 retains identical non-continuation numbers while merging explicit unambiguous cross-page continuations',async()=>{
  const r=await runV1([],Array(2).fill({type:'image',mimeType:'image/jpeg',data:'/9j/2Q=='}),async name=>({usage:null,data:{head:'new',readable:true,questions:name==='scan:1'?[{n:'1',b:[0,0,100,100]},{n:'1',b:[200,0,300,100]},{n:'2',b:[400,0,500,100]}]:[{n:'2',c:1,b:[0,0,100,100]}]}}),'offline');
  expect(r.predictions.map(p=>[p.no,p.pages])).toEqual([['1',[1]],['1',[1]],['2',[1,2]]]);expect(r.stageCostUnknown).toBe(2);
  expect((await evaluate([{...samples[0],...r}])).metrics.L1.duplicate_rate).toBe(1/3);
});
