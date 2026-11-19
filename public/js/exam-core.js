/* 试卷题目计划与批注几何。浏览器和 Node 回归测试共用。 */
(function(root){
"use strict";
const quality=typeof module!=="undefined"&&module.exports?require("./grading-quality.js"):root;
const report=typeof module!=="undefined"&&module.exports?require("./exam-report.js"):root.ExamReport;
const validVerdicts=new Set(["correct","partial","wrong","blank","review"]);
const noKey=s=>String(s||"").normalize("NFKC").replace(/[第题\s]/g,"");
const clamp=(n,a,b)=>Math.max(a,Math.min(b,n));
function effort(value,fallback=1){return Number.isInteger(value)&&value>=0&&value<=4?value:fallback}
// 识别阶段只按可见题型粗估；建议与实际采用的强度分开保存。
function effortSuggestion(q){
  const reason=typeof q.effort_reason==="string"?q.effort_reason.replace(/\s+/g," ").trim().slice(0,48):"";
  const level=Number.isInteger(q.suggested_effort)&&q.suggested_effort>=1&&q.suggested_effort<=4&&reason?q.suggested_effort:null;
  return {level,reason};
}
function mergeEffortSuggestion(q,other){
  const a=effortSuggestion(q),b=effortSuggestion(other);
  const chosen=b.level!==null&&(a.level===null||b.level>a.level)?b:a;
  q.suggested_effort=chosen.level;q.effort_reason=chosen.reason||b.reason;
}
function clearEffortSuggestion(q){q.suggested_effort=null;q.effort_reason="题目已调整，请手动确认批改强度。"}
function applyEffortSuggestions(questions,{protectManual=true}={}){
  let changed=0;
  for(const q of questions){
    const s=effortSuggestion(q);
    if(s.level===null||q.result||q.status==="done"||q.status==="running"||(protectManual&&q.effort_manual!==false))continue;
    if(q.effort!==s.level){q.effort=s.level;changed++}
    if(!protectManual)q.effort_manual=true;
  }
  return changed;
}
function region(raw,pages,scan=false){
  if(!raw||!pages.some(p=>p.n===Number(raw.page)))return null;
  const b=raw.box;if(!Array.isArray(b)||b.length!==4||!b.every(Number.isFinite))return null;
  const x=b.map(v=>clamp(v/(scan?1000:1),0,1));
  if(x[2]-x[0]<.005||x[3]-x[1]<.005)return null;
  return {page:Number(raw.page),box:x};
}
function scanItems(raw,pages,focus,id){
  if(!raw||!Array.isArray(raw.questions))throw Error("没有收到有效的题号清单，请重试本页识别。");
  return raw.questions.map((x,i)=>{
    let r=region({page:focus,box:x.box},pages,true);
    const optionRegions=(Array.isArray(x.option_boxes)?x.option_boxes:[]).map(o=>region({page:focus,box:o.box},pages,true)).filter(Boolean);
    for(const o of optionRegions)r=r?{page:focus,box:[Math.min(r.box[0],o.box[0]),Math.min(r.box[1],o.box[1]),Math.max(r.box[2],o.box[2]),Math.max(r.box[3],o.box[3])]}:o;
    const warning=[x.scan_warning||"",!r?"题目区域未识别，请在原图框选。":"",!x.no?"题号未识别，请补充。":""].filter(Boolean).join(" ");
    const suggestion=effortSuggestion(x);
    return {id:id(i),no:String(x.no||"?").slice(0,60),section:String(x.section||"").slice(0,100),group:String(x.group||"").slice(0,60),group_score:report.groupScore(x.group_score,{no:x.no}),
      stem:String(x.stem||"").slice(0,12000),question:String(x.question||"").slice(0,12000),regions:r?[r]:[],
      option_regions:optionRegions,scan_warning:warning,continuation:x.continuation===true,
      suggested_effort:suggestion.level,effort_reason:suggestion.reason,effort:1,effort_manual:false,status:"queued",result:null};
  });
}
function mergeScans(existing,incoming){
  const out=existing.slice();
  for(const q of incoming){
    const matches=out.filter(x=>noKey(q.no)!=="?"&&noKey(x.no)===noKey(q.no)&&x.section===q.section);
    // 只有明确的跨页续题才自动关联；重拍或不同大题里的同号题留给用户确认。
    const old=q.continuation&&matches.length===1?matches[0]:null;
    if(old&&!old.result&&!old.regions.some(a=>q.regions.some(b=>a.page===b.page))){
      old.regions=[...old.regions,...q.regions];old.option_regions=[...(old.option_regions||[]),...(q.option_regions||[])];old.stem=old.stem||q.stem;
      old.question=[old.question,q.question].filter(Boolean).join("\n");
      old.scan_warning=[old.scan_warning,q.scan_warning].filter(Boolean).join(" ");
      mergeEffortSuggestion(old,q);
      if(!old.group_score)old.group_score=q.group_score;
      else if(q.group_score){
        if(old.group_score.max!==q.group_score.max)old.group_score_conflict=true;
        // 数量可能分别指一级小问和末级单元；保留两份依据，待完整题组就绪后统一校验。
        const counts=[...new Set([old.group_score.parts,q.group_score.parts,...(old.group_score.part_counts||[]),...(q.group_score.part_counts||[])].filter(n=>Number.isInteger(n)&&n>0&&n<=100))].sort((a,b)=>a-b);
        if(!old.group_score.parts)old.group_score.parts=q.group_score.parts;
        if(counts.length>1)old.group_score.part_counts=counts;
      }
    }else out.push(q);
  }
  return out;
}
function duplicateNumbers(questions){
  const seen=new Set(),duplicates=new Set();
  for(const q of questions){const key=q.section+"/"+noKey(q.no);if(seen.has(key))duplicates.add(key);seen.add(key)}
  return questions.filter(q=>duplicates.has(q.section+"/"+noKey(q.no))).map(q=>q.id);
}
function applyResult(q,raw,{teacherAnswer=false}={}){
  if(raw&&Array.isArray(raw.questions)){
    if(raw.questions.length!==1)throw Error("本次应只返回一个小问，请重新批改这道题。");
    raw=raw.questions[0];
  }
  if(!raw||typeof raw!=="object")throw Error("这道题的批改结果格式不正确。");
  if(raw.no&&noKey(raw.no)!==noKey(q.no))throw Error("返回的题号与目标不符，请核对题号后重试。");
  const result={};
  for(const k of ["question","stem","student_answer","correct_answer","explanation","hint","error_type","review_reason"])result[k]=String(raw[k]??(k==="question"?q.question:k==="stem"?q.stem:"")??"").slice(0,16000);
  result.knowledge_points=Array.isArray(raw.knowledge_points)?raw.knowledge_points.map(String).slice(0,6):[];
  result.verdict=validVerdicts.has(raw.verdict)?raw.verdict:"review";
  if(raw.review_needed===true||raw.review_needed==="true")result.verdict="review";
  if(["wrong","partial","blank"].includes(result.verdict)&&!result.correct_answer.trim()){
    result.verdict="review";result.review_reason="正确答案未确认，请核对后采用。";
  }
  if(result.verdict==="blank"&&result.student_answer.trim()&&!/^(?:[（(]?(?:空|空白|未作答|无作答)[）)]?)$/.test(result.student_answer.trim())){
    result.verdict="review";result.review_reason="识别到了作答，但批改结果记为未作答，请核对。";
  }
  if(result.verdict==="review")result.review_reason=result.review_reason||"题目、作答或推理尚未确认，请对照原图核对。";
  else result.review_reason="";
  result.graph_check=raw.graph_check||null;
  // 教师答案已由调用方逐题核实；直接比对选项时无需重新推导图形答案。
  const checked=teacherAnswer?{...result,no:q.no}:quality.normalizeGradingQuestion({...result,no:q.no});
  checked.report=report.normalize(raw.report,{...checked,group:q.group});return checked;
}
function stats(questions){
  const s={total:questions.length,correct:0,wrong:0,pending:0,unfinished:0};
  for(const q of questions){if(q.status!=="done"||!q.result)s.unfinished++;else if(q.result.verdict==="review")s.pending++;else if(q.result.verdict==="correct")s.correct++;else s.wrong++}
  s.graded=s.correct+s.wrong;return s;
}
function canCollect(q){return q.status==="done"&&q.result&&["wrong","partial","blank"].includes(q.result.verdict)}
function anchor(q){
  if(q.marker&&Number.isFinite(q.marker.x)&&Number.isFinite(q.marker.y))return q.marker;
  const r=q.regions[q.regions.length-1];if(!r)return null;
  return {page:r.page,x:r.box[0]>.055?r.box[0]-.026:Math.min(.97,r.box[2]+.02),y:Math.min(.96,r.box[1]+.025)};
}
// 返回以页面视觉坐标为单位的折线。PDF 和网页预览使用同一份几何，避免位置漂移。
function strokes(verdict,x,y,width,height){
  const size=Math.max(8,width*.035),cx=clamp(x*width,size*.65,width-size*.65),cy=clamp(y*height,size*.65,height-size*.65);
  const map=points=>points.map(([a,b])=>[cx+(a-12)/24*size,cy+(b-12)/24*size]);
  const shapes=verdict==="correct"?[[[2,12],[9,20],[22,3]]]:verdict==="partial"?[[[12,2],[23,22],[1,22],[12,2]]]:
    ["wrong","blank"].includes(verdict)?[[[3,3],[21,21]],[[21,3],[3,21]]]:[[[5,6],[8,2],[16,2],[20,6],[20,10],[12,15],[12,18]],[[12,22],[12.1,22]]];
  return {lines:shapes.map(map),width:Math.max(1.4,size*.1),color:verdict==="review"?"#b97613":"#cf3434"};
}
function markFor(q,p){
  const a=anchor(q);if(!a||a.page!==p.n||q.status!=="done"||!q.result)return null;
  return strokes(q.result.verdict,a.x,a.y,p.w,p.h);
}
function contextPages(q,pages,questions=[],{includePrevious=true}={}){
  const own=[...new Set(q.regions.map(r=>r.page))].sort((a,b)=>a-b);
  if(own.length>8||q.regions.length>8)throw Error("这道题超过 8 个区域，请拆成小问后批改。");
  const wanted=new Set(own);if(own.length&&includePrevious)wanted.add(own[0]-1);
  // 定位阶段不再重复转写全文；跨页大题仍附同组最早一页，解题时核实共用条件。
  if(q.group){const siblings=questions.filter(x=>x.group===q.group&&x.section===q.section).flatMap(x=>x.regions.map(r=>r.page));if(siblings.length)wanted.add(Math.min(...siblings));}
  return pages.filter(p=>wanted.has(p.n));
}
const api={effort,effortSuggestion,mergeEffortSuggestion,clearEffortSuggestion,applyEffortSuggestions,region,scanItems,mergeScans,duplicateNumbers,applyResult,stats,canCollect,anchor,strokes,markFor,contextPages};
if(typeof module!=="undefined"&&module.exports)module.exports=api;else root.ExamCore=api;
})(typeof globalThis!=="undefined"?globalThis:this);
