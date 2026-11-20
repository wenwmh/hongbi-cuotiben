import { equalScore, question, bbox, id, page, verdict, z } from '@hongbi/schema';
import type { Box, ExecutionTrace, GradeResult, BlindReadLock } from '@hongbi/schema';
import { booleanAnswer } from '@hongbi/grading-core';
const local=z.string().regex(/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)?$/);
const tags=z.array(z.string().max(128)).default([]);
export const split=z.enum(['dev','holdout']);
export const manifest=z.object({version:z.string().min(1),dataset_kind:z.enum(['synthetic','real']).default('synthetic'),exams:z.array(z.object({id:local,submissions:z.array(z.object({id:local,split})).min(1)})).min(1)}).refine(m=>new Set(m.exams.map(e=>e.id)).size===m.exams.length&&m.exams.every(e=>new Set(e.submissions.map(s=>s.id)).size===e.submissions.length),'Duplicate dataset entry');
export const truthQuestion=z.object({no:z.string().min(1),group:z.string().optional(),section:z.string().optional(),kind:question.shape.kind.optional(),pages:z.array(page).min(1),expected_bbox:z.object({page,box:bbox}).optional(),student_answer_truth:z.string(),answer_kind:z.enum(['text','drawing','mixed','blank']),verdict_truth:verdict.exclude(['review']),earned_truth:z.number().nonnegative(),max_score:z.number().positive(),must_review:z.boolean(),difficulty_tags:tags,rubric_truth:z.array(z.object({item_id:id,earned:z.number().nonnegative()})).optional()}).refine(q=>(q.earned_truth<=q.max_score||equalScore(q.earned_truth,q.max_score))&&new Set(q.pages).size===q.pages.length&&(!q.expected_bbox||q.pages.includes(q.expected_bbox.page))&&((q.answer_kind==='blank')===(q.verdict_truth==='blank'))&&(q.answer_kind!=='blank'||!q.student_answer_truth.trim())&&(!q.rubric_truth||new Set(q.rubric_truth.map(r=>r.item_id)).size===q.rubric_truth.length&&equalScore(q.rubric_truth.reduce((sum,r)=>sum+r.earned,0),q.earned_truth))&&((q.verdict_truth==='correct')===(equalScore(q.earned_truth,q.max_score)))&&((q.verdict_truth==='partial')===(!equalScore(q.earned_truth,0)&&q.earned_truth<q.max_score&&!equalScore(q.earned_truth,q.max_score))));
export const groundTruth=z.object({submission_id:local,split,tags,questions:z.array(truthQuestion).min(1)}).refine(s=>new Set(s.questions.map(q=>q.no)).size===s.questions.length,'Duplicate question truth');
export type Truth=z.infer<typeof groundTruth>;
export type Prediction={no:string;pages:number[];bbox?:Box;lock?:BlindReadLock;grade?:GradeResult;trace?:ExecutionTrace;questionImage?:string;cropImages?:string[];};
export type Sample={truth:Truth;kinds?:Record<string,z.infer<typeof question.shape.kind>>;predictions:Prediction[];durationMs:number;stageCostUsd?:number;stageCostUnknown?:number;truthImages?:Record<string,string>;};
export const METRICS_VERSION='2';
export const evalIdentity=z.object({dataset_fingerprint:z.string().regex(/^[a-f0-9]{64}$/),split,metrics_version:z.literal(METRICS_VERSION)});
export const provenanceSchema=z.object({mode:z.enum(['live','v1-baseline-v0','predictions']),adapter:z.enum(['v2-workflow','v1-baseline-v0']).optional(),endpoint_host:z.string().regex(/^[A-Za-z0-9.:[\]_-]+$/).optional(),model:z.string().max(200).optional(),api:z.enum(['openai-completions','anthropic-messages']).optional(),config_digest:evalIdentity.shape.dataset_fingerprint.optional(),fixture_digest:evalIdentity.shape.dataset_fingerprint.nullable().optional(),unverified_provenance:z.boolean().optional()});
export const verifiedProvenance=(p:z.infer<typeof provenanceSchema>|undefined)=>Boolean(p&&!p.unverified_provenance&&p.adapter&&p.endpoint_host&&p.model&&p.api&&p.config_digest&&p.fixture_digest!==undefined);
export const cardSchema=evalIdentity.extend({provenance:provenanceSchema.optional(),metrics:z.record(z.string(),z.record(z.string(),z.number().nullable())),outcome:z.record(z.string(),z.enum(['bad','ok']))});
export type EvalIdentity=z.infer<typeof evalIdentity>;
const transcript=(s:string)=>s.normalize('NFKC').trim().replace(/\s+/g,' ');
function kindOf(t:Truth['questions'][number],k?:Truth['questions'][number]['kind']){
  return t.kind??k??(/选择/.test(t.section??'')?'choice':/判断/.test(t.section??'')?'boolean':/填空/.test(t.section??'')?'short_math':'written');
}
export async function matchTranscript(kind:ReturnType<typeof kindOf>,a:string,b:string,math?:Matcher){
  if(kind==='choice'){const norm=(v:string)=>transcript(v).replace(/[(),、;\s]/g,'').toUpperCase();return /^[A-H]+$/.test(norm(a))&&[...new Set(norm(a))].sort().join('')===[...new Set(norm(b))].sort().join('');}
  if(kind==='boolean')return !!booleanAnswer(a)&&booleanAnswer(a)===booleanAnswer(b);
  if(kind==='short_math')return math?math(a,b):transcript(a)===transcript(b);
  return transcript(a)===transcript(b);
}
export type Matcher=(a:string,b:string)=>Promise<boolean>;
const num=(a:number,b:number)=>b?a/b:null;
const same=(a:number[],b:number[])=>[...new Set(a)].sort((x,y)=>x-y).join(',')===[...new Set(b)].sort((x,y)=>x-y).join(',');
const percentile=(values:number[],p:number)=>values.length?[...values].sort((a,b)=>a-b)[Math.ceil(p*values.length)-1]:null;
export const measuredUsage=(u:ExecutionTrace['token_usage']|null|undefined)=>Boolean(u&&[u.input,u.output,u.reasoning].every(n=>Number.isSafeInteger(n)&&n>=0)&&Number.isSafeInteger(u.input+u.output)&&u.input+u.output>0&&Number.isFinite(u.cost_usd)&&u.cost_usd>=0);
function unknownCost(p:Prediction){
  const t=p.trace;if(!t)return Boolean(p.grade&&p.grade.verdict!=='review');
  if(t.usageMissing||t.rounds?.some(r=>!measuredUsage(r.usage)))return true;
  if(measuredUsage(t.token_usage))return false;
  // A zero-cost bypass requires an explicitly local, model-free rule trace.
  const local=t.costSource==='local_rule'&&!t.provider&&!t.model&&!t.rounds?.length&&
    Object.values(t.token_usage??{}).length===4&&Object.values(t.token_usage).every(n=>n===0);
  const hasModel=Boolean(t.provider?.trim()||t.model?.trim());
  return !local&&(hasModel||Boolean(p.grade&&p.grade.verdict!=='review')||Boolean(t.rounds?.length));
}
export async function evaluate(samples:Sample[],matcher?:Matcher,usdToCny=7.2){
  const counts={truth:0,recall:0,extra:0,duplicate:0,cross:0,crossCorrect:0,reads:0,readCorrect:0,readMissing:0,blankN:0,blankWrong:0,falseBlank:0,invented:0,graded:0,correct:0,positive:0,negative:0,fn:0,fp:0,scored:0,absError:0,writtenN:0,writtenError:0,rubric:0,rubricCorrect:0,must:0,mustCaught:0,traces:0,tools:0,budget:0,schema:0,schemaN:0,usd:0,unknownUsage:0,costUnknown:0,escalations:0};
  const tier:Record<string,number>={tier1_objective:0,tier2_symbolic:0,tier3_pi_agent:0};
  const initial={...tier},slices:Record<string,{questions:number;auto:number;correct:number;fn:number;fp:number;positive:number;negative:number;must:number;caught:number;traces:number;escalations:number;initial:Record<string,number>;final:Record<string,number>;schemaN:number;schema:number}>=Object.create(null);
  const schemaObserved=(t:ExecutionTrace)=>Boolean(t.tool_calls.length||t.rounds?.length||['tool_validation_error','schema_error','no_grade_submitted'].includes(t.final_status));
  const schemaFailed=(t:ExecutionTrace)=>['tool_validation_error','schema_error'].includes(t.final_status)||t.tool_calls.some(c=>c.validation_error)||Boolean(t.rounds?.some(r=>r.decode_error||r.validation_error));
  const outcome:Record<string,'ok'|'bad'>={};
  const badCases:{id:string;no:string;reasons:string[];truth?:z.infer<typeof truthQuestion>;prediction?:Prediction;truthImage?:string}[]=[];
  for(const s of samples){
    const map=new Map<string,Prediction>(), ns=new Set(s.truth.questions.map(q=>q.no)), duplicates=new Set<string>();
    counts.usd+=s.stageCostUsd??0;counts.costUnknown+=s.stageCostUnknown??0;
    for(const p of s.predictions){if(map.has(p.no)){duplicates.add(p.no);counts.duplicate++;badCases.push({id:s.truth.submission_id,no:p.no,reasons:['duplicate'],prediction:p});}else map.set(p.no,p);if(!ns.has(p.no)){counts.extra++;badCases.push({id:s.truth.submission_id,no:p.no,reasons:['extra'],prediction:p});}
      const unknown=unknownCost(p);counts.costUnknown+=Number(unknown);counts.unknownUsage+=Number(unknown);
      if(p.trace){counts.traces++;counts.tools+=p.trace.tool_calls.length;counts.budget+=Number(['budget','timeout','budget_exceeded'].includes(p.trace.final_status));counts.usd+=p.trace.token_usage?.cost_usd??0;tier[p.trace.final_tier??p.trace.tier]++;initial[p.trace.initial_tier??p.trace.tier]++;counts.escalations+=Number(Boolean(p.trace.escalated));
        if(schemaObserved(p.trace)){counts.schemaN++;counts.schema+=Number(schemaFailed(p.trace));}}}
    for(const t of s.truth.questions){
      counts.truth++; const p=map.get(t.no), reasons:string[]=[];
      if(p)counts.recall++;else reasons.push('missing_question');
      if(duplicates.has(t.no))reasons.push('duplicate');
      if(t.pages.length>1){counts.cross++;if(p&&same(p.pages,t.pages))counts.crossCorrect++;else reasons.push('wrong_page_assignment');}
      const read=p?.lock,kind=kindOf(t,s.kinds?.[t.no]);
      if(['text','mixed'].includes(t.answer_kind)){
        counts.reads++;
        if(!read){counts.readMissing++;reasons.push('missing_blind_read');}
        else if(['text','mixed'].includes(read.answer_kind)&&await matchTranscript(kind,read.transcript,t.student_answer_truth,matcher))counts.readCorrect++;
        else reasons.push('transcription_mismatch');
      }
      if(read){counts.blankN++;if((read.answer_kind==='blank')!==(t.answer_kind==='blank')){counts.blankWrong++;if(read.answer_kind==='blank')counts.falseBlank++;else counts.invented++;reasons.push('blank_mismatch');}}
      const g=p?.grade, auto=Boolean(g&&g.verdict!=='review'&&g.earned_score!==null&&!g.review_needed);
      const match=!!(auto&&g&&g.verdict===t.verdict_truth&&equalScore(g.earned_score!,t.earned_truth)&&g.max_score!==null&&equalScore(g.max_score,t.max_score));
      for(const tag of new Set(t.difficulty_tags)){
        const d=slices[tag]??={questions:0,auto:0,correct:0,fn:0,fp:0,positive:0,negative:0,must:0,caught:0,traces:0,escalations:0,initial:{tier1_objective:0,tier2_symbolic:0,tier3_pi_agent:0},final:{tier1_objective:0,tier2_symbolic:0,tier3_pi_agent:0},schemaN:0,schema:0};
        d.questions++;d.auto+=Number(auto);d.correct+=Number(match);d.must+=Number(t.must_review);d.caught+=Number(t.must_review&&!!g&&!auto);
        if(p?.trace){const tr=p.trace;d.traces++;d.escalations+=Number(Boolean(tr.escalated));d.initial[tr.initial_tier??tr.tier]++;d.final[tr.final_tier??tr.tier]++;d.schemaN+=Number(schemaObserved(tr));d.schema+=Number(schemaFailed(tr));}
        if(auto){if(t.verdict_truth==='correct'){d.positive++;d.fn+=Number(g?.verdict!=='correct');}else{d.negative++;d.fp+=Number(g?.verdict==='correct');}}
      }
      if(t.must_review){counts.must++;if(g&&!auto)counts.mustCaught++;else reasons.push('missed_must_review');}
      if(auto&&g){
        counts.graded++;
        if(match)counts.correct++;else reasons.push('grade_mismatch');
        if(t.verdict_truth==='correct'){counts.positive++;if(g.verdict!=='correct')counts.fn++;}else{counts.negative++;if(g.verdict==='correct')counts.fp++;}
        counts.scored++;const error=equalScore(g.earned_score!,t.earned_truth)?0:Math.abs(g.earned_score!-t.earned_truth);counts.absError+=error;if(kind==='written'){counts.writtenN++;counts.writtenError+=error;}
        for(const x of t.rubric_truth??[]){counts.rubric++;if(g.rubric_breakdown.some(y=>x.item_id===y.item_id&&equalScore(x.earned,y.earned)))counts.rubricCorrect++;else reasons.push('rubric_mismatch');}
      }else if(!t.must_review)reasons.push('sent_to_review');
      if(p?.trace&&['timeout','budget','schema_error','failed','interrupted','tool_validation_error','no_grade_submitted','provider_error','aborted','budget_exceeded'].includes(p.trace.final_status)) reasons.push(p.trace.final_status);
      outcome[s.truth.submission_id+'/'+t.no]=reasons.length?'bad':'ok';
      if(reasons.length)badCases.push({id:s.truth.submission_id,no:t.no,reasons:[...new Set(reasons)],truth:t,prediction:p,truthImage:s.truthImages?.[t.no]});
    }
  }
  return {metrics:{
    L1:{question_recall:num(counts.recall,counts.truth),missing_rate:num(counts.truth-counts.recall,counts.truth),extra_rate:num(counts.extra,counts.truth),duplicate_rate:num(counts.duplicate,counts.truth),cross_page_accuracy:num(counts.crossCorrect,counts.cross)},
    L2:{transcript_equivalence:num(counts.readCorrect,counts.reads),blank_error_rate:num(counts.blankWrong,counts.blankN),false_blanks:counts.falseBlank,invented_answers:counts.invented,missing_reads:counts.readMissing},
    L3:{fnr:num(counts.fn,counts.positive),fpr:num(counts.fp,counts.negative),score_mae:num(counts.writtenError,counts.writtenN),all_score_mae:num(counts.absError,counts.scored),rubric_accuracy:num(counts.rubricCorrect,counts.rubric)},
    L4:{coverage:num(counts.graded,counts.truth),selective_accuracy:num(counts.correct,counts.graded),must_review_recall:num(counts.mustCaught,counts.must)},
    L5:{p50_ms:percentile(samples.map(s=>s.durationMs),.5),p95_ms:percentile(samples.map(s=>s.durationMs),.95),mean_cost_usd:counts.costUnknown?null:num(counts.usd,samples.length),mean_cost_cny:counts.costUnknown?null:num(counts.usd*usdToCny,samples.length),cost_unknown:counts.costUnknown,tier1:num(tier.tier1_objective,counts.traces),tier2:num(tier.tier2_symbolic,counts.traces),tier3:num(tier.tier3_pi_agent,counts.traces),mean_tools:num(counts.tools,counts.traces),circuit_break_rate:num(counts.budget,counts.traces),schema_failure_rate:num(counts.schema,counts.schemaN),schema_attempts:counts.schemaN,usage_unknown:counts.unknownUsage,initial_tier1:num(initial.tier1_objective,counts.traces),initial_tier2:num(initial.tier2_symbolic,counts.traces),initial_tier3:num(initial.tier3_pi_agent,counts.traces),escalation_rate:num(counts.escalations,counts.traces)}
  },counts,outcome,badCases,slices:Object.fromEntries(Object.entries(slices).map(([tag,d])=>[tag,{...d,coverage:num(d.auto,d.questions),selective_accuracy:num(d.correct,d.auto),fnr:num(d.fn,d.positive),fpr:num(d.fp,d.negative),must_review_recall:num(d.caught,d.must),escalation_rate:num(d.escalations,d.traces),schema_failure_rate:num(d.schema,d.schemaN)}]))};
}
export type EvalResult=Awaited<ReturnType<typeof evaluate>>;
export function diff(current:EvalResult&EvalIdentity&{provenance?:z.infer<typeof provenanceSchema>}, baseline:z.infer<typeof cardSchema>,strict=false){
  if(!verifiedProvenance(current.provenance)||!verifiedProvenance(baseline.provenance))throw new Error('Incompatible baseline: unverified_provenance');
  for(const key of ['dataset_fingerprint','split','metrics_version'] as const)if(!current[key]||current[key]!==baseline[key])throw new Error('Incompatible baseline: '+key);
  const keys=Object.keys(current.outcome);
  if(keys.length!==Object.keys(baseline.outcome).length||keys.some(k=>!Object.hasOwn(baseline.outcome,k)))throw new Error('Incompatible baseline: question keys');
  const metrics=Object.fromEntries(Object.entries(current.metrics).map(([layer,values])=>[layer,Object.fromEntries(Object.entries(values).map(([k,n])=>{const prior=baseline.metrics[layer]?.[k];return [k,{baseline:prior??null,current:n,delta:prior==null||n===null?null:n-prior}];}))]));
  const regressed=Object.keys(current.outcome).filter(k=>current.outcome[k]==='bad'&&baseline.outcome?.[k]==='ok');
  const fixed=Object.keys(current.outcome).filter(k=>current.outcome[k]==='ok'&&baseline.outcome?.[k]==='bad');return {metrics,regressed,fixed,invalid:strict?[...strictIssues(current),...strictIssues(baseline).map(x=>'baseline.'+x)]:[]};
}
const coreMetrics=[['L3','fnr','<='],['L3','fpr','<='],['L4','coverage','>='],['L4','selective_accuracy','>='],['L4','must_review_recall','>='],['L5','schema_failure_rate','<='],['L5','mean_cost_usd','<=']] as const;
function strictIssues(card:{metrics:z.infer<typeof cardSchema>['metrics'];provenance?:z.infer<typeof provenanceSchema>}){
  const issues:string[]=[];
  for(const [layer,key] of coreMetrics)if(!Number.isFinite(card.metrics[layer]?.[key]))issues.push(key);
  if(card.metrics.L5?.cost_unknown!==0||Number(card.metrics.L5?.usage_unknown)>0)issues.push('cost_unknown');
  if(!verifiedProvenance(card.provenance))issues.push('unverified_provenance');
  return issues;
}
export function gateCheck(result:EvalResult&{provenance?:z.infer<typeof provenanceSchema>},baseline?:z.infer<typeof cardSchema>,comparison?:ReturnType<typeof diff>,strict=false){
  const {L3,L4,L5}=result.metrics;
  const checks:{name:string;value:number|null;target:string;passed:boolean}[]=[];
  const check=(name:string,value:number|null|undefined,cmp:'>='|'<=',target:number)=>checks.push({name,value:value??null,target:cmp+' '+target,passed:value!=null&&Number.isFinite(value)&&(cmp==='>='?value+1e-12>=target:value-1e-12<=target)});
  check('coverage',L4.coverage,'>=',.8);check('selective_accuracy',L4.selective_accuracy,'>=',.96);check('fnr',L3.fnr,'<=',.015);check('fpr',L3.fpr,'<=',.03);check('must_review_recall',L4.must_review_recall,'>=',.85);check('schema_failure_rate',L5.schema_failure_rate,'<=',0);
  if(baseline)for(const [layer,key,cmp] of coreMetrics){
    const value=baseline.metrics[layer]?.[key];if(value!=null)check('baseline.'+key,(result.metrics[layer] as Record<string,number|null>)[key],cmp,value);
  }
  const invalid=new Set([...(comparison?.invalid??[]),...(strict?strictIssues(result):[]),...(strict&&baseline?strictIssues(baseline).map(x=>'baseline.'+x):[])]);
  for(const name of invalid)checks.push({name,value:null,target:'verified and measured',passed:false});
  if(comparison)check('baseline.regressed_questions',comparison.regressed.length,'<=',0);
  return {passed:checks.every(c=>c.passed),checks};
}
export function report(result:EvalResult,comparison?:ReturnType<typeof diff>,title='Hongbi v2 Eval'){
  const esc=(s:unknown)=>String(s??'').replace(/[&<>'"]/g,v=>({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[v]!));
  const pre=(x:unknown)=>'<pre>'+esc(JSON.stringify(x,null,2))+'</pre>';
  const img=(path?:string)=>path&&/^artifacts\/[a-zA-Z0-9_-]+\.jpg$/.test(path)?'<img loading="lazy" src="'+esc(path)+'" alt="题图或裁切">':'';
  const cases=result.badCases.map(c=>'<article><h2>'+esc(c.id)+' / '+esc(c.no)+'</h2><p>'+c.reasons.map(esc).join(' · ')+'</p><div class="grid"><div><h3>原题与裁切</h3>'+img(c.truthImage??c.prediction?.questionImage)+(c.prediction?.cropImages??[]).map(img).join('')+'</div><div><h3>盲读 / 真值</h3>'+pre({lock:c.prediction?.lock,truth:c.truth})+'<h3>得分</h3>'+pre(c.prediction?.grade)+'<details><summary>完整工具轨迹 / 耗时 / 费用</summary>'+pre(c.prediction?.trace)+'</details></div></div></article>').join('');
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src \'self\'"><title>'+esc(title)+'</title><style>body{font:15px system-ui;max-width:1200px;margin:auto;padding:1rem;color:#202022}article{border-top:1px solid #ccc}pre{white-space:pre-wrap;word-break:break-word;background:#f5f5f5;padding:.75rem}.grid{display:grid;grid-template-columns:1fr 1fr;gap:1rem}img{max-width:100%;max-height:600px}@media(max-width:700px){.grid{display:block}}</style><h1>'+esc(title)+'</h1>'+pre(result.metrics)+(comparison?'<details><summary>与基线对比</summary>'+pre(comparison)+'</details>':'')+cases+'</html>';
}
