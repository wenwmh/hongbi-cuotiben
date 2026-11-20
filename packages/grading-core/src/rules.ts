import { equalScore, blindReadLock, gradeResult } from '@hongbi/schema';
import type { AlignmentItem, BlindReadLock, Entities, GradeResult, Question, Tier, WaivableAlignmentIssue } from '@hongbi/schema';

export class RuleError extends Error {}
export { equalScore };
export function inspectAlignment(items: AlignmentItem[], pages: number[], template?: Entities['templates'],checkContinuity=!template) {
  const waivableIssues:WaivableAlignmentIssue[]=[];
  const issues=new Set<string>(), ids=new Set<string>(), numbers=new Set<string>(), used=new Set<number>();
  const expected=new Map(template?.questions.map(q=>[q.id,q.no]));
  if (!items.length) issues.add('未识别到题目');
  for(const [i,item] of items.entries()) {
    if(ids.has(item.questionId)||numbers.has(item.no)) issues.add(`题号重复：${item.no}`);
    ids.add(item.questionId); numbers.add(item.no);
    if(template&&expected.get(item.questionId)!==item.no) issues.add(`题号未匹配同卷标准：${item.no}`);
    const itemPages=new Set<number>();
    for(const r of item.regions) {
      if(itemPages.has(r.page)) issues.add(`同页重复题框：${item.no} / ${r.page}`);
      itemPages.add(r.page);
      used.add(r.page);
      if(!pages.includes(r.page)) issues.add(`页不存在：${r.page}`);
      for(const other of items.slice(0,i)) for(const s of other.regions){
        if(r.page!==s.page) continue;
        const [x,y,a,b]=r.bbox,[u,v,c,d]=s.bbox;
        const shared=Math.max(0,Math.min(a,c)-Math.max(x,u))*Math.max(0,Math.min(b,d)-Math.max(y,v));
        if(shared>0.1*Math.min((a-x)*(b-y),(c-u)*(d-v))) issues.add(`题框重叠：${other.no} / ${item.no}`);
      }
    }
  }
  for(const [k,no] of expected) if(!ids.has(k)) issues.add(`缺题：${no}`);
  for(const [i,p] of pages.entries()) if(p!==i+1||!used.has(p)) issues.add(`页码异常或未对齐：${p}`);
  if(checkContinuity){
    const levels=new Map<string,Set<number>>();
    for(const q of items){
      const match=q.no.normalize('NFKC').replace(/\s+/g,'').match(/^(\d+)((?:\(\d+\))*)$/);
      const path=match?[Number(match[1]),...[...match[2].matchAll(/\((\d+)\)/g)].map(m=>Number(m[1]))]:[];
      if(!path.length||path.some(n=>!Number.isSafeInteger(n)||n<1)){waivableIssues.push({code:'non_numeric_label',questionId:q.questionId,message:'题号需确认：'+q.no});continue;}
      for(let i=0;i<path.length;i++){const key=path.slice(0,i).join('.'),set=levels.get(key)??new Set<number>();set.add(path[i]);levels.set(key,set);}
    }
    for(const [group,ns] of levels){const sorted=[...ns].sort((a,b)=>a-b);if(sorted.some((n,i)=>n!==i+1))waivableIssues.push({code:'discontinuous_numbering',group:group||'root',message:group?`题号不连续（${group}）：${sorted.join(', ')}`:'题号不连续'});}
  }
  return {blockingIssues:[...issues],waivableIssues};
}
export function verifyAlignment(...args:Parameters<typeof inspectAlignment>){
  const {blockingIssues,waivableIssues}=inspectAlignment(...args);return [...blockingIssues,...waivableIssues.map(i=>i.message)];
}

type Regions=AlignmentItem['regions'];
export class VisualDelivery {
  readonly deliveredPages=new Set<number>();
  readonly deliveredRegions:Regions=[];
  constructor(private readonly regions:Regions){}
  record(page:number,bbox?:Regions[number]['bbox']){if(bbox)this.deliveredRegions.push({page,bbox:[...bbox]});else this.deliveredPages.add(page);}
  covers(pages:readonly number[]){return pages.every(page=>{
    if(this.deliveredPages.has(page))return true;
    const required=this.regions.filter(r=>r.page===page);
    return required.length>0&&required.every(({bbox:b})=>this.deliveredRegions.some(({page:p,bbox:c})=>page===p&&c[0]<=b[0]&&c[1]<=b[1]&&c[2]>=b[2]&&c[3]>=b[3]));
  });}
}
export function checkLock(raw:unknown,pages: readonly number[],delivery?:VisualDelivery):BlindReadLock {
  const lock=blindReadLock.parse(raw);
  if(lock.checked_pages.some(p=>!pages.includes(p))||(lock.answer_page!==undefined&&!lock.checked_pages.includes(lock.answer_page))) throw new RuleError('作答页超出授权范围');
  if(lock.answer_kind==='blank') {
    if(delivery&&!delivery.covers(pages))throw new RuleError('空白锁定缺少宿主送达的关联页图或作答区域');
    if(lock.transcript.trim()||lock.drawing_description||lock.answer_bbox||lock.answer_page!==undefined||lock.legibility!=='blank'||pages.some(p=>!lock.checked_pages.includes(p))) throw new RuleError('空白题必须查遍关联页且不能含作答');
  } else {
    if(lock.legibility==='blank') throw new RuleError('不能将有作答标为不可读的空白');
    if(['text','mixed'].includes(lock.answer_kind)&&!lock.transcript.trim()) throw new RuleError('文本作答必填');
    if(['drawing','mixed'].includes(lock.answer_kind)&&!lock.drawing_description?.trim()) throw new RuleError('图形描述必填');
    if((lock.legibility==='clear'||lock.answer_bbox)&&(!lock.answer_bbox||lock.answer_page===undefined)) throw new RuleError('缺少合法作答坐标');
  }
  return lock;
}
export const normalize=(s:string)=>s.normalize('NFKC').toLowerCase().replace(/[−–]/g,'-').replace(/\\(?:left|right)|[\s$]/g,'').trim();
export const safeHint='先核对题意与解题条件，再检查关键步骤是否符合要求。';
export function reviewGrade(reason:string,max:number|null=null):GradeResult {
  return {verdict:'review',earned_score:null,max_score:max,rubric_breakdown:[],explanation:'',hint:'',knowledge_points:[],review_needed:true,review_reason:reason.slice(0,12000)};
}
export function validateGrade(raw:unknown,q:Question,lock?:BlindReadLock):GradeResult {
  const g=gradeResult.parse(raw);
  // Only preapproved generic hint text can reach learners. Exact-match filters cannot stop equivalent answers.
  if(g.hint&&g.hint!==safeHint) throw new RuleError('仅允许使用系统提供的启发式提示或留空');
  if(g.hint&&q.referenceAnswer&&normalize(g.hint).includes(normalize(q.referenceAnswer))&&normalize(q.referenceAnswer)) throw new RuleError('提示包含参考答案');
  if(g.verdict==='review') {
    if(!g.review_reason?.trim()||!g.review_needed||g.earned_score!==null||g.rubric_breakdown.length||!(g.max_score===null||equalScore(g.max_score,q.maxScore))) throw new RuleError('人工核对必须含原因且不得给出正式得分');
    return g;
  }
  if(g.review_needed||g.max_score===null||g.earned_score===null||!equalScore(g.max_score,q.maxScore)||g.earned_score-g.max_score>1e-6||!equalScore(g.earned_score,g.rubric_breakdown.reduce((s,r)=>s+r.earned,0))) throw new RuleError('得分、满分与采分点之和不一致');
  if(g.rubric_breakdown.length!==q.rubric.length||new Set(g.rubric_breakdown.map(r=>r.item_id)).size!==q.rubric.length) throw new RuleError('必须逐项对应所有采分点');
  for(const r of g.rubric_breakdown){
    const max=q.rubric.find(x=>x.id===r.item_id)?.max;
    if(max===undefined||!equalScore(r.max,max)||r.earned-r.max>1e-6||!r.evidence.trim()) throw new RuleError('采分点编号、分值或证据不合法');
  }
  if((g.verdict==='correct'&&!equalScore(g.earned_score,g.max_score))||(g.verdict==='partial'&&!(g.earned_score>0&&g.max_score-g.earned_score>1e-6))||(['blank','wrong'].includes(g.verdict)&&g.earned_score!==0)) throw new RuleError('判定与得分不一致');
  if(lock&&(g.verdict==='blank')!==(lock.answer_kind==='blank')) throw new RuleError('空白判定必须与盲读一致');
  return g;
}
export function gradeGuard(raw:unknown,q:Question,lock?:BlindReadLock,threshold=0.85,pages:readonly number[]=lock?.checked_pages??[]):GradeResult {
  try {
    const work=lock&&checkLock(lock,pages), g=validateGrade(raw,q,work);
    if(g.verdict==='review') return g;
    if(!work||!['clear','blank'].includes(work.legibility)||work.uncertainties.length||g.confidence===undefined||g.confidence<threshold) return reviewGrade('置信度不足或缺少可靠盲读证据',q.maxScore);
    return g;
  } catch {return reviewGrade('确定性校验未通过',q.maxScore);}
}
export class BlindReadGate {
  #lock?:BlindReadLock;
  #grade?:GradeResult;
  #rubricRead=false;
  confirmRubricRead(){this.#rubricRead=true;}
  constructor(private readonly q:Question,private readonly pages:readonly number[],private readonly delivery=new VisualDelivery([]),private readonly instructions?:string){}
  get phase(){return this.#lock?'VERIFY_AND_GRADE':'BLIND_READ';}
  get lock(){return structuredClone(this.#lock);}
  get grade(){return structuredClone(this.#grade);}
  allows(tool:string){return !this.#grade&&(['view_page','crop_and_zoom','enhance_crop'].includes(tool)||(this.#lock?['get_question_rubric','compare_visual','run_sympy_check','verify_math_equivalence','submit_grade'].includes(tool):tool==='lock_student_work'));}
  lockWork(raw:unknown){if(!this.allows('lock_student_work')) throw new RuleError('盲读已锁定');this.#lock=checkLock(raw,this.pages,this.delivery);return this.lock;}
  rubric(){if(!this.allows('get_question_rubric')) throw new RuleError('必须先锁定盲读');const q=this.q;return {question_stem:q.stem,instructions:this.instructions,reference_answer:q.referenceAnswer,rubric_items:structuredClone(q.rubric),constraints:q.constraints,reference_asset_ids:[...q.referenceAssets],max_score:q.maxScore};}
  submit(raw:unknown){if(!this.#lock||!this.allows('submit_grade')) throw new RuleError('须先锁定盲读，且只接受一次提交');const grade=validateGrade(raw,this.q,this.#lock);if(grade.verdict!=='review'&&!this.#rubricRead)throw new RuleError('自动判分前须先成功读取评分标准与批次指令');this.#grade=grade;return this.grade!;}
}
export function route(q:Question):Tier {
  if(!q.referenceAnswer?.trim()||q.rubric.length!==1||q.referenceAssets.length) return 'tier3_pi_agent';
  if((q.kind==='choice'&&/^[a-h]$/i.test(normalize(q.referenceAnswer)))||(q.kind==='boolean'&&booleanAnswer(q.referenceAnswer))) return 'tier1_objective';
  if(q.kind==='short_math') return 'tier2_symbolic';
  return 'tier3_pi_agent';
}
const booleans=new Map([['true','true'],['false','false'],['对','true'],['错','false'],['√','true'],['✓','true'],['×','false'],['正确','true'],['错误','false']]);
export const booleanAnswer=(v:string)=>booleans.get(normalize(v));
export function nearMiss(a:string,b:string){
  const s=normalize(a),t=normalize(b); if(Math.abs(s.length-t.length)>2) return false;
  if(s.length>512||t.length>512) return false;
  let row=Array.from({length:t.length+1},(_,i)=>i);
  for(let i=0;i<s.length;i++){const next=[i+1];for(let j=0;j<t.length;j++)next.push(Math.min(next[j]+1,row[j+1]+1,row[j]+Number(s[i]!==t[j])));row=next;}
  return row[t.length]<=2;
}
export function aggregate(questions:readonly Question[],grades:ReadonlyMap<string,GradeResult>,scaledTotal?:number){
  const sum=(get:(q:Question)=>number)=>questions.reduce((s,q)=>s+Math.round(get(q)*1000),0)/1000;
  const max=sum(q=>q.maxScore),earned=sum(q=>grades.get(q.id)?.earned_score??0);
  const pending=questions.filter(q=>grades.get(q.id)?.earned_score==null).length;
  const scaled=scaledTotal===undefined?earned:max>0?earned/max*scaledTotal:0;
  return {earned,max,pending,final:!pending&&max>0?roundScore(scaled):null,finalMax:pending?max:(scaledTotal??max)};
}
// A derived scaled score may be smaller than one millipoint. Do not print it as zero.
const roundScore=(value:number)=>Number(value.toFixed(3))||value;
export const formatScore=(value:number)=>String(roundScore(value));
export function csv(rows:unknown[][]){return '\uFEFF'+rows.map(row=>row.map(v=>{const s=String(v??'');return '"'+(typeof v==='string'&&(/^[\s\u0000-\u001f]*[=+@-]/.test(s)||/^[\t\r\n]/.test(s))?"'":'')+s.replaceAll('"','""')+'"';}).join(',')).join('\r\n')+'\r\n';}
