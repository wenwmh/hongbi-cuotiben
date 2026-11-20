import { parseArgs } from 'node:util';
import { mkdir, mkdtemp, readFile, readdir, lstat, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { blindReadLock, bbox, examTemplate, executionTrace, gradeResult, page, z } from '@hongbi/schema';
import { MemoryRepositories } from '@hongbi/db';
import { LocalFsStorageAdapter, PyToolsClient } from '@hongbi/grading-core';
import { LocalEvents, now, Workflow, vision } from '@hongbi/worker';
import { runV1, v1Endpoint } from './v1.js';
import { manifest, groundTruth, split, evaluate, diff, report, gateCheck, METRICS_VERSION, cardSchema, provenanceSchema, verifiedProvenance } from './index.js';
import type { Sample, Truth, Prediction } from './index.js';
const {values:o}=parseArgs({options:{suite:{type:'string',default:'dev'},config:{type:'string'},data:{type:'string',default:'eval-data'},output:{type:'string',default:'eval-runs'},baseline:{type:'string'},'allow-holdout':{type:'boolean'},'strict-gate':{type:'boolean'}}});
const suite=split.parse(o.suite);if(suite==='holdout'&&!o['allow-holdout'])throw new Error('Holdout requires --allow-holdout');
if(!o.config)throw new Error('Usage: pnpm eval --suite dev --config profile.json [--baseline eval-runs/.../scorecard.json]');
const json=async(path:string)=>JSON.parse(await readFile(path,'utf8')) as unknown;
const config=z.discriminatedUnion('mode',[
  z.object({mode:z.literal('predictions'),path:z.string(),assetRoot:z.string().optional(),pyUrl:z.url().optional(),usdToCny:z.number().positive().optional()}),
  z.object({mode:z.enum(['live','v1-baseline-v0']),synthetic:z.boolean().default(false),fixture:z.string().optional(),pyUrl:z.url(),baseUrl:z.url(),model:z.string().min(1),api:z.enum(['openai-completions','anthropic-messages']).default('openai-completions'),apiKeyEnv:z.string().regex(/^[A-Z][A-Z0-9_]*$/),inputCost:z.number().nonnegative(),outputCost:z.number().nonnegative(),usdToCny:z.number().positive().optional()}),
]).parse(await json(o.config));
const root=await realpath(o.data);
const repo=await realpath(fileURLToPath(new URL('../..',import.meta.url)));
async function local(path:string){const p=await realpath(path);if(!p.startsWith(root+sep))throw new Error('Dataset asset outside dataset root');return p;}
const m=manifest.parse(await json(await local(join(root,'manifest.json'))));
if(config.mode!=='predictions'&&config.synthetic&&m.dataset_kind==='real')throw new Error('Synthetic profiles cannot be used with a real dataset');
const scopes:{exam:string;dir:string;truth:Truth}[]=[];
for(const exam of m.exams)for(const entry of exam.submissions.filter(s=>s.split===suite)){
  const dir=await local(join(root,'exams',exam.id,'submissions',entry.id));const truth=groundTruth.parse(await json(await local(join(dir,'ground_truth.json'))));
  if(truth.split!==entry.split||scopes.some(s=>s.truth.submission_id===truth.submission_id))throw new Error('Dataset identity or split conflict');scopes.push({exam:exam.id,dir,truth});
}
if(!scopes.length)throw new Error('No submissions in requested split');
// Validate both the requested location and its actual destination. Reject dangling symlinks.
async function prospective(path:string):Promise<string>{try{return await realpath(path);}catch(e){
  if((e as NodeJS.ErrnoException).code!=='ENOENT'||path===dirname(path))throw e;
  if(await lstat(path).then(()=>true,e=>{if(e.code!=='ENOENT')throw e;return false;}))throw new Error('--output contains a dangling symlink');
  return join(await prospective(dirname(path)),path.slice(dirname(path).length+1));
}}
function checkOutput(path:string){
  if(path===repo||path.startsWith(repo+sep)&&relative(repo,path).split(sep)[0]!=='eval-runs')throw new Error('--output must be outside the repository or under its private eval-runs directory');
}
const requestedOutput=resolve(o.output);checkOutput(requestedOutput);
const outputRoot=await prospective(requestedOutput);checkOutput(outputRoot);
async function inputs(dir:string){
  if((await readdir(dir)).includes('source.pdf'))return [{file:join(dir,'source.pdf'),mime:'application/pdf' as const}];
  const pages=join(dir,'pages');if(!(await stat(pages).catch(()=>null))?.isDirectory())return [];
  return (await readdir(await local(pages))).filter(f=>/^[a-zA-Z0-9_-]+\.(jpg|jpeg|png|webp)$/i.test(f)).sort((a,b)=>a.localeCompare(b,'en',{numeric:true})).map(f=>({file:join(pages,f),mime:f.toLowerCase().endsWith('.png')?'image/png' as const:f.toLowerCase().endsWith('.webp')?'image/webp' as const:'image/jpeg' as const}));
}
const hash=createHash('sha256').update(JSON.stringify([m.version,m.dataset_kind,suite]));
async function asset(path:string){const safe=await local(path);if(!(await stat(safe)).isFile()||(await stat(safe)).size>32_000_000)throw new Error('Invalid or oversized dataset asset');return readFile(safe);}
const templates=new Map<string,z.infer<typeof examTemplate>>();
for(const x of [...scopes].sort((a,b)=>a.truth.submission_id.localeCompare(b.truth.submission_id))){
  hash.update(JSON.stringify([x.exam,x.truth]));
  if(!templates.has(x.exam)){
    const file=join(root,'exams',x.exam,'template.json');
    if(await stat(file).catch(()=>null)){const bytes=await asset(file),v=JSON.parse(bytes.toString());const t=examTemplate.parse({...v,id:'golden',ownerId:'eval',version:v.version??1});templates.set(x.exam,t);hash.update(bytes);
      for(const id of [...new Set(t.questions.flatMap(q=>q.referenceAssets))].sort())hash.update(await asset(join(root,'exams',x.exam,'reference',id+'.jpg')));
    }
  }
  for(const f of await inputs(x.dir))hash.update(JSON.stringify([relative(root,f.file),createHash('sha256').update(await asset(f.file)).digest('hex')]));
}
const identity={dataset_fingerprint:hash.digest('hex'),split:suite,metrics_version:METRICS_VERSION} as const;
const baseline=o.baseline?cardSchema.parse(await json(o.baseline)):undefined;
if(baseline){
  if(!verifiedProvenance(baseline.provenance))throw new Error('Incompatible baseline: unverified_provenance');
  for(const key of Object.keys(identity) as (keyof typeof identity)[])if(baseline[key]!==identity[key])throw new Error('Incompatible baseline: '+key);
  const keys=scopes.flatMap(s=>s.truth.questions.map(q=>s.truth.submission_id+'/'+q.no));
  if(keys.length!==Object.keys(baseline.outcome).length||keys.some(k=>!Object.hasOwn(baseline.outcome,k)))throw new Error('Incompatible baseline: question keys');
}
const output=join(outputRoot,new Date().toISOString().replaceAll(':','-')+'-'+randomUUID().slice(0,8));
await mkdir(output,{recursive:true,mode:0o700});await mkdir(join(output,'artifacts'),{mode:0o700});
const py=config.pyUrl?new PyToolsClient(config.pyUrl):undefined;
const samples:Sample[]=[];
const digest=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
let provenance:z.infer<typeof provenanceSchema>;
const fixtureBytes=config.mode==='v1-baseline-v0'&&config.fixture?await readFile(config.fixture):undefined;
if(config.mode!=='predictions'){
  const endpoint=new URL(config.baseUrl),pyEndpoint=new URL(config.pyUrl);
  // Hash only an explicit, secret-free configuration (omit credentials, query, and fixture paths).
  const safe={mode:config.mode,adapter:config.mode==='live'?'v2-workflow' as const:'v1-baseline-v0' as const,endpoint_host:endpoint.host,model:config.model,api:config.api};
  provenance={...safe,config_digest:digest(JSON.stringify({...safe,endpoint_origin:endpoint.origin,endpoint_path:endpoint.pathname,py_origin:pyEndpoint.origin,py_path:pyEndpoint.pathname,inputCost:config.inputCost,outputCost:config.outputCost,usdToCny:config.usdToCny,synthetic:config.synthetic})),fixture_digest:fixtureBytes?digest(fixtureBytes):null};
}else provenance={mode:'predictions',unverified_provenance:true};
const artifact=async(data:Buffer)=>{const key='artifacts/'+randomUUID()+'.jpg';await writeFile(join(output,key),data,{mode:0o600});return key;};
const kinds=(exam:string)=>Object.fromEntries((templates.get(exam)?.questions??[]).map(q=>[q.no,q.kind]));
if(config.mode==='predictions'){
  const imported=await json(config.path);
  const envelope=cardSchema.pick({dataset_fingerprint:true,split:true,metrics_version:true}).safeParse(imported);
  if(!Array.isArray(imported)&&(!envelope.success||Object.keys(identity).some(k=>identity[k as keyof typeof identity]!==envelope.data[k as keyof typeof identity])))throw new Error('Incompatible predictions identity');
  if(!Array.isArray(imported)){
    const upstream=provenanceSchema.safeParse((imported as {provenance?:unknown}).provenance);
    if(upstream.success)provenance={...upstream.data,unverified_provenance:verifiedProvenance(upstream.data)?upstream.data.unverified_provenance:true};
  }
  if(baseline&&!verifiedProvenance(provenance))throw new Error('Incompatible baseline: unverified_provenance');
  const data=z.array(z.object({submission_id:z.string(),durationMs:z.number().nonnegative(),stageCostUsd:z.number().nonnegative().optional(),stageCostUnknown:z.number().int().nonnegative().optional(),predictions:z.array(z.object({no:z.string(),pages:z.array(page),bbox:bbox.optional(),lock:blindReadLock.optional(),grade:gradeResult.optional(),trace:executionTrace.omit({token_usage:true}).extend({token_usage:z.unknown().optional()}).transform(({token_usage,...trace})=>{const usage=executionTrace.shape.token_usage.safeParse(token_usage);return {...trace,token_usage:usage.data??{input:0,output:0,reasoning:0,cost_usd:0},usageMissing:!usage.success||trace.usageMissing};}).optional(),questionImage:z.string().optional(),cropImages:z.array(z.string()).max(25).optional()}))})).parse(Array.isArray(imported)?imported:(imported as {predictions:unknown}).predictions);
  if(new Set(data.map(x=>x.submission_id)).size!==data.length)throw new Error('Duplicate prediction submission');
  const exact=data.length===scopes.length&&scopes.every(x=>data.some(p=>p.submission_id===x.truth.submission_id));
  if(!exact){if(o['strict-gate']||o.baseline)throw new Error('Incompatible predictions submission set');provenance={...provenance,unverified_provenance:true};}
  const assets=await realpath(config.assetRoot??root);let assetBytes=0;
  const copy=async(name:string)=>{
    if(isAbsolute(name)||!name.split('/').every(p=>/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(p))||!name.endsWith('.jpg'))throw new Error('Invalid prediction image path');
    const f=await realpath(join(assets,name));if(!f.startsWith(assets+sep))throw new Error('Prediction asset outside asset root');const info=await stat(f);assetBytes+=info.size;if(!info.isFile()||info.size>12_000_000||assetBytes>128_000_000)throw new Error('Prediction asset budget exceeded');
    const bytes=await readFile(f);if(bytes[0]!==255||bytes[1]!==216)throw new Error('Expected a JPEG asset');return artifact(bytes);
  };
  for(const x of scopes){const p=data.find(d=>d.submission_id===x.truth.submission_id);if(!p)throw new Error('Missing prediction for '+x.truth.submission_id);
    for(const pred of p.predictions){if(pred.questionImage)pred.questionImage=await copy(pred.questionImage);if(pred.cropImages)pred.cropImages=await Promise.all(pred.cropImages.map(copy));}
    samples.push({truth:x.truth,kinds:kinds(x.exam),predictions:p.predictions,durationMs:p.durationMs,stageCostUsd:p.stageCostUsd,stageCostUnknown:p.stageCostUnknown});
  }
} else if(config.mode==='v1-baseline-v0'){
  if(config.fixture&&(!config.synthetic||m.dataset_kind!=='synthetic'))throw new Error('Offline fixture requires synthetic=true');
  const fixture=fixtureBytes?z.record(z.string(),z.record(z.string(),z.object({data:z.unknown(),usage:executionTrace.shape.token_usage.nullable()}))).parse(JSON.parse(fixtureBytes.toString('utf8'))):undefined;
  const key=process.env[config.apiKeyEnv];if(!fixture&&!key)throw new Error('Missing model credentials in configured environment variable');
  const endpoint=v1Endpoint({...config,provider:'v1-baseline-v0',key:key??'',admin:config.synthetic});
  for(const x of scopes){const start=Date.now(),template=templates.get(x.exam);if(!template)throw new Error('Missing v1 evaluation template');
    const images=[];let bytes=0;for(const f of await inputs(x.dir)){const input=await asset(f.file);bytes+=input.length;if(bytes>32_000_000)throw new Error('Baseline sources exceed byte budget');for(const p of (await py!.render(input,f.mime)).pages)images.push({type:'image' as const,mimeType:'image/jpeg' as const,data:p.preview});}
    if(images.length>200)throw new Error('Baseline page budget exceeded');
    if(!images.length)throw new Error('Missing v1 source images');
    const run=await runV1(template.questions,images,fixture?async name=>{const out=fixture[x.truth.submission_id]?.[name];if(!out)throw new Error('Missing offline response '+name);return out;}:endpoint,config.model);
    for(const p of run.predictions)if(images[p.pages[0]-1])p.questionImage=await artifact(Buffer.from(images[p.pages[0]-1].data,'base64'));
    samples.push({truth:x.truth,kinds:kinds(x.exam),...run,durationMs:Date.now()-start});
  }
} else {
  const key=process.env[config.apiKeyEnv];if(!key)throw new Error('Missing model credentials in configured environment variable');
  const temp=await mkdtemp(join(tmpdir(),'hongbi-eval-')),storage=new LocalFsStorageAdapter(temp);
  try{
    for(const x of scopes){
      const start=Date.now(),db=new MemoryRepositories(),batchId=randomUUID(),sid=randomUUID();
      const template=templates.get(x.exam);if(!template)throw new Error('Missing evaluation template');
      await db.put('users',{id:'eval',username:'eval',role:'teacher',passwordHash:'',createdAt:now(),disabled:false,prefs:{locale:'zh-CN'}});
      await db.put('batches',{id:batchId,ownerId:'eval',template,title:template.title,createdAt:now(),instructions:'',published:false,showAnswers:false});
      for(const id of new Set(template.questions.flatMap(q=>q.referenceAssets)))await storage.put('references/eval/'+id+'.jpg',await readFile(await local(join(root,'exams',x.exam,'reference',id+'.jpg'))));
      const input=await inputs(x.dir);if(!input.length)throw new Error('Missing live source images');
      const sources=await Promise.all(input.map(async({file,mime},i)=>{const key='originals/'+sid+'/'+i;await storage.put(key,await readFile(await local(file)));return {key,mime};}));
      await db.put('submissions',{id:sid,batchId,label:'local-eval',sources,status:'queued',stage:0,generation:1,createdAt:now()});
      const workflow=new Workflow({db,storage,py:py!,events:new LocalEvents(),resolveModel:async()=>({...config,provider:'eval',key,admin:config.synthetic})});
      await workflow.run({id:sid,generation:1});
      const alignment=await db.get('alignments',sid), sub=await db.get('submissions',sid);
      if(alignment&&!alignment.issues.length&&sub?.status==='alignment'){
        // Never repair predicted alignment using ground truth.
        await db.put('alignments',{...alignment,confirmed:true});await db.put('submissions',{...sub,status:'queued',generation:2});await workflow.run({id:sid,generation:2});
      }
      const durationMs=Date.now()-start;
      const {attempts}=await workflow.scores(sid), pages=await db.list('pages',{submissionId:sid});
      const predictions:Prediction[]=[];
      for(const a of alignment?.items??[]){
        const at=attempts.get(a.questionId),trace=at?.traceId?await db.get('traces',at.traceId):undefined,r=a.regions[0],p=pages.find(x=>x.page===r.page);
        const questionImage=p?await artifact(Buffer.from((await vision(storage,p,r.bbox)).data,'base64')):undefined;
        const cropImages=await Promise.all((trace?.tool_calls??[]).flatMap(t=>t.artifact_key?[storage.get(t.artifact_key).then(artifact)]:[]));
        predictions.push({no:a.no,pages:a.regions.map(r=>r.page),bbox:r.bbox,lock:at?.lock,grade:at?.grade,trace,questionImage,cropImages});
      }
      // Ground truth is used only for report illustrations, never to repair or guide the runner.
      const truthImages:Record<string,string>=Object.create(null);
      for(const t of x.truth.questions){
        if(predictions.some(p=>p.no===t.no&&p.questionImage))continue;
        const expected=t.expected_bbox, original=pages.find(p=>p.page===(expected?.page??t.pages[0]));
        if(original)truthImages[t.no]=await artifact(Buffer.from((await vision(storage,original,expected?.box)).data,'base64'));
      }
      samples.push({truth:x.truth,kinds:kinds(x.exam),predictions,durationMs,stageCostUsd:alignment?.layoutCostUsd,stageCostUnknown:alignment?.layoutCostUnknown,truthImages});
    }
  }finally{await rm(temp,{recursive:true,force:true});}
}
const result={...identity,provenance,...await evaluate(samples,py?async(a,b)=>(await py.equivalence({student_latex:a,reference_latex:b}).catch(()=>null))?.equivalent===true:undefined,config.usdToCny)};
const comparison=baseline?diff(result,baseline,Boolean(o['strict-gate'])):undefined;
const gate=gateCheck(result,baseline,comparison,Boolean(o['strict-gate']));
await writeFile(join(output,'predictions.json'),JSON.stringify({...identity,provenance,predictions:samples.map(({truth,predictions,durationMs,stageCostUsd,stageCostUnknown})=>({submission_id:truth.submission_id,predictions,durationMs,stageCostUsd,stageCostUnknown}))},null,2),{mode:0o600});
await writeFile(join(output,'scorecard.json'),JSON.stringify({dataset:m.version,dataset_kind:m.dataset_kind,...result,provenance,gate,comparison},null,2),{mode:0o600});
if(o['strict-gate']&&!gate.passed)process.exitCode=2;
await writeFile(join(output,'report.html'),report(result,comparison,'Hongbi '+m.version+' / '+suite),{mode:0o600});
console.log(JSON.stringify({metrics:result.metrics,gate},null,2));console.log('Report:',output);
