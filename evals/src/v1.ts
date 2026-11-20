import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import {blindReadLock, executionTrace, gradeResult, bbox, z} from '@hongbi/schema';
import type {Question, ExecutionTrace} from '@hongbi/schema';
import {reviewGrade, providerJSON, equalScore} from '@hongbi/grading-core';
import type { WorkflowDeps, vision } from '@hongbi/worker';
type ModelConfig=NonNullable<Awaited<ReturnType<WorkflowDeps['resolveModel']>>>;
type Image=Awaited<ReturnType<typeof vision>>;
import {measuredUsage} from './index.js';
import type {Prediction} from './index.js';

const require=createRequire(import.meta.url);
// Reuse the frozen v1 baseline prompts, identity validation and independent-read guard.
const Scan=require('../v1-baseline/exam-scan.js'),Reading=require('../v1-baseline/exam-reading.js'),Grade=require('../v1-baseline/exam-grade.js'),Objective=require('../v1-baseline/exam-objective.js');
export type V1Ask=(name:string,prompt:string,images:Image[])=>Promise<{data:unknown;usage:ExecutionTrace['token_usage']|null}>;
export function v1Endpoint(c:ModelConfig):V1Ask {return async(_name,prompt,images)=>{
  if(c.api!=='openai-completions')throw new Error('Baseline v0 endpoint uses OpenAI-compatible chat/completions');
  const raw=z.object({choices:z.array(z.object({message:z.object({content:z.string()})})).min(1),usage:z.unknown().optional()}).parse(await providerJSON(c.baseUrl,'chat/completions',{admin:c.admin,headers:{Authorization:'Bearer '+c.key},body:{model:c.model,max_tokens:4096,messages:[{role:'user',content:[{type:'text',text:prompt},...images.map(i=>({type:'image_url',image_url:{url:`data:${i.mimeType};base64,${i.data}`}}))]}]}}));
  const u=z.object({prompt_tokens:z.number().int().nonnegative(),completion_tokens:z.number().int().nonnegative()}).safeParse(raw.usage).data;
  const reported=u?{input:u.prompt_tokens,output:u.completion_tokens,reasoning:0,cost_usd:(u.prompt_tokens*c.inputCost+u.completion_tokens*c.outputCost)/1e6}:null;
  const usage=measuredUsage(reported)?reported:null;
  try{return {data:JSON.parse(raw.choices[0].message.content.trim().replace(/^```(?:json)?\s*|\s*```$/g,'')),usage};}catch{throw Object.assign(new Error('Invalid v1 JSON'),{usage,validation:true});}
};}
const zeroUsage=()=>({input:0,output:0,reasoning:0,cost_usd:0});
export async function runV1(questions:Question[],pages:Image[],ask:V1Ask,model:string):Promise<{predictions:Prediction[];stageCostUsd:number;stageCostUnknown:number}>{
  const predictions:Prediction[]=[], regions:{no:string;boxes:{page:number;box:z.infer<typeof bbox>}[]}[]=[];let stageCostUsd=0,stageCostUnknown=0;
  const section=(q:Question)=>q.section??({choice:'选择题',boolean:'判断题',short_math:'填空题',written:'解答题',drawing:'作图题'}[q.kind]);
  for(let i=0;i<pages.length;i++){
    const page=i+1,ctx=page===1?[{n:1}]:[{n:page-1},{n:page}];
    const out=await ask('scan:'+page,Scan.prompt(page,ctx,{},page===1?'scan':'context'),pages.slice(Math.max(0,i-1),i+1));if(out.usage&&measuredUsage(out.usage))stageCostUsd+=out.usage.cost_usd;else stageCostUnknown++;
    for(const row of Scan.normalize(out.data).questions){const box=bbox.safeParse(row.box);if(!box.success)continue;const prior=row.continuation===true?regions.filter(g=>g.no===row.no&&g.boxes.at(-1)?.page===page-1):[];if(prior.length===1)prior[0].boxes.push({page,box:box.data});else regions.push({no:row.no,boxes:[{page,box:box.data}]});}
  }
  for(const {no,boxes} of regions){
    const all=[...new Set(boxes.map(b=>b.page))],q=questions.find(q=>q.no===no),p:Prediction={no,pages:all,bbox:boxes[0].box};predictions.push(p);if(!q)continue;
    const start=Date.now(),calls:ExecutionTrace['tool_calls']=[],rounds:NonNullable<ExecutionTrace['rounds']>=[],usage=zeroUsage();
    const images=all.map(n=>pages[n-1]);
    const answer=async(name:string,prompt:string,views:Image[]=images)=>{
      const at=Date.now();const call:ExecutionTrace['tool_calls'][number]={seq:calls.length+1,tool:'v1_'+name,duration_ms:0};calls.push(call);
      try{const out=await ask(name+':'+no,prompt,views);const measured=measuredUsage(out.usage)?out.usage:null;rounds.push({usage:measured});if(measured)for(const k of Object.keys(usage) as (keyof typeof usage)[])usage[k]+=measured[k];return out.data;}
      catch(e){const err=e as {validation?:boolean;usage?:ExecutionTrace['token_usage']};call.validation_error=Boolean(err.validation);rounds.push({usage:err.usage??null});if(err.usage)for(const k of Object.keys(usage) as (keyof typeof usage)[])usage[k]+=err.usage[k];throw e;}finally{call.duration_ms=Date.now()-at;}
    };
    const old={id:q.id,no,section:section(q),group:q.group,question:q.stem,regions:boxes.map(b=>({...b,box:b.box.map(x=>x/1000)}))};
    const template={entries:[{no,section:old.section,group:old.group,max:q.maxScore,question:q.stem,answer:q.referenceAnswer,criteria:q.rubric.map(r=>r.description).join('；')}]};
    const job={questions:[old],pages:all.map(n=>({n})),mode:Objective.standard(template,old)?'objective':'direct'};
    let finalStatus:ExecutionTrace['final_status']='review';
    try{
      const readRaw=await answer('read',Reading.prompt(job));
      if(!z.object({answers:z.array(z.object({id:z.string(),no:z.string(),legibility:z.string(),student_answer:z.string()})).min(1)}).safeParse(readRaw).success){calls.at(-1)!.validation_error=true;throw new Error('Invalid v1 read');}
      const readings=Reading.parse(job,readRaw),r=readings.get(q.id);
      const lock=blindReadLock.safeParse({answer_kind:r.legibility==='blank'?'blank':r.answer_kind,legibility:r.issue?'uncertain':r.legibility,transcript:r.student_answer,drawing_description:['drawing','mixed'].includes(r.answer_kind)?r.student_answer:undefined,answer_page:r.answer_box?r.answer_page:undefined,answer_bbox:r.answer_box?.map((v:number)=>v*1000),checked_pages:r.legibility==='blank'?r.checked_pages:all,uncertainties:r.issue?[r.issue]:[]});
      if(lock.success)p.lock=lock.data;
      let row=(await Objective.resolve(job,readings,{template,compare:(prompt:string)=>answer('compare',prompt,[])}))[0];
      if(!row){const raw=await answer('grade',Grade.prompt(job,{readings,key:JSON.stringify(template.entries)}));row=Grade.results(job,raw)[0];if(row?.error)calls.at(-1)!.validation_error=true;}
      if(row?.raw){
        const v=Reading.guard(old,row.raw,r,job.mode==='direct'),score=v.report?.score,auto=v.verdict!=='review'&&p.lock&&!r.issue&&score&&equalScore(score.max,q.maxScore)&&typeof score.earned==='number'&&score.earned>=0&&score.earned<=q.maxScore;
        if(auto){const points=score.steps??[];const earned=score.earned as number;
          const parsed=gradeResult.safeParse({verdict:v.verdict,earned_score:earned,max_score:q.maxScore,rubric_breakdown:q.rubric.flatMap((item,i)=>q.rubric.length===1?[{item_id:item.id,max:item.max,earned,evidence:r.student_answer||'v1 blank confirmation'}]:typeof points[i]?.earned==='number'&&equalScore(points[i]?.max,item.max)?[{item_id:item.id,max:item.max,earned:points[i].earned,evidence:String(points[i].evidence??'')}]:[]),explanation:String(v.explanation??'').slice(0,12000),hint:'',knowledge_points:[],review_needed:false});
          if(parsed.success){p.grade=parsed.data;finalStatus='completed';}
        }
        p.grade??=reviewGrade(String(v.review_reason||'v1 未确认判分或分值'),q.maxScore);
      }
    }catch{finalStatus=calls.some(t=>t.validation_error)?'tool_validation_error':'provider_error';}
    p.grade??=reviewGrade('v1 未返回有效结果',q.maxScore);
    p.trace=executionTrace.parse({id:randomUUID(),attempt_id:q.id,tier:job.mode==='objective'?'tier1_objective':'tier3_pi_agent',provider:'v1-baseline-v0',model,duration_ms:Date.now()-start,token_usage:usage,usageMissing:rounds.some(x=>!x.usage),rounds,blind_read_locked:p.lock,tool_calls:calls,final_status:finalStatus,final_verdict:p.grade.verdict});
  }
  return {predictions,stageCostUsd,stageCostUnknown};
}
