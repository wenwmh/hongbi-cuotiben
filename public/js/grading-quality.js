/* 批改质量规则：题号、跨页参考、重复页冲突和待核对。纯函数也供回归测试使用。 */
"use strict";
function gradingNo(value){
  return String(value??"").normalize("NFKC").replace(/[第题\s]/g,"").replace(/[、．.:：]+$/,"");
}
function gradingText(value){
  return String(value??"").normalize("NFKC").replace(/\\(?:left|right|displaystyle|text|mathrm)/g,"")
    .replace(/\\(?:dfrac|tfrac)/g,"\\frac").replace(/[\s${}，。、；;：:]/g,"")
    .replace(/(?<=[\u4e00-\u9fff]),|,(?=[\u4e00-\u9fff])/g,"");
}
function gradingAnswerValue(value){return gradingText(value).replace(/^(?:正确答案|答案|周长|面积|结果|值)(?:为|是)[:：]?/,"")}
function sameGradingWork(a,b){
  if(gradingText(a)===gradingText(b))return true;
  // 只忽略题号、解字等排版差异：公式集合必须逐式一致，符号和指数仍完整保留。
  const math=s=>[...String(s||"").matchAll(/\$([^$]+)\$/g)].map(m=>gradingText(m[1]).replace(/^=/,"")).sort();
  const x=math(a),y=math(b);
  const withoutLabel=s=>gradingText(s).replace(/^(?:解)?(?:\(\d+\))?(?:原式)?=?/,"");
  return x.length>=2&&x.length===y.length&&x.every((v,i)=>v===y[i])&&gradingSimilarity(withoutLabel(a),withoutLabel(b))>=.9;
}
function gradingSimilarity(a,b){
  a=gradingText(a);b=gradingText(b);if(a===b)return 1;if(!a||!b)return 0;
  const grams=s=>{const x=new Set();for(let i=0;i<s.length-1;i++)x.add(s.slice(i,i+2));return x};
  const x=grams(a),y=grams(b);let shared=0;for(const k of x)if(y.has(k))shared++;
  return x.size+y.size?2*shared/(x.size+y.size):0;
}
function needsGradingReview(q){return q&&q.verdict==="review"}
function isGradedWrong(q){return q&&["wrong","partial","blank"].includes(q.verdict)}
function normalizeGradingQuestion(q){
  const x={...q,no:String(q.no??"").trim()||"?"};
  const uncertain=q.review_needed===true||q.review_needed==="true"||q.verdict==="review";
  if(uncertain||!["correct","partial","wrong","blank"].includes(q.verdict)){
    x.initial_verdict=q.initial_verdict||q.verdict||"";x.verdict="review";
    x.review_reason=String(q.review_reason||"题目、作答或判断尚未确认，请对照原图核对。").slice(0,800);
  }
  return x;
}
/* 少量页完整连读，整卷通常只需前后邻页，避免每页都重复上传整卷。
   连续窗口跨过第 8/9 页等边界；调用方可显式指定更大的窗口（最多8页）。 */
function gradingContext(pages,focus,maxPages=pages.length<=4?4:3){
  maxPages=Math.max(1,Math.min(8,Number(maxPages)||3));
  const i=pages.findIndex(p=>p.n===focus);if(i<0)return [];
  const start=Math.min(Math.max(0,i-Math.floor((maxPages-1)/2)),Math.max(0,pages.length-maxPages));
  return pages.slice(start,start+maxPages);
}
function gradingStats(questions){
  const pending=questions.filter(needsGradingReview).length;
  const correct=questions.filter(q=>q.verdict==="correct").length;
  return {correct,total:questions.length,graded:questions.length-pending,pending,wrong:questions.filter(isGradedWrong).length};
}
/* 只在用户选择同一份作业合批时，合并内容高度重合且题号序列重叠的重拍页。
   单个相同题号、题干相似而学生答案不同的记录均保留；判定冲突保留证据并交给老师核对。 */
function reconcileGrading(questions,{merge=false}={}){
  const items=questions.map(normalizeGradingQuestion),notes=[];
  if(!merge)return {questions:items,notes};
  const pages=new Map();
  for(const q of items){const n=Number(q.page)||0;if(!n)continue;if(!pages.has(n))pages.set(n,[]);pages.get(n).push(q)}
  const entries=[...pages.entries()];const duplicates=new Map();
  for(let j=1;j<entries.length;j++)for(let i=0;i<j;i++){
    const [a,aq]=entries[i],[b,bq]=entries[j];if(duplicates.has(b)||duplicates.has(a))continue;
    const matched=[];
    for(const x of aq){const y=bq.find(y=>gradingNo(y.no)===gradingNo(x.no)&&gradingNo(x.no)!=="?");if(y)matched.push([x,y])}
    if(matched.length<2||matched.length/Math.max(aq.length,bq.length)<.8)continue;
    if(matched.some(([x,y])=>gradingSimilarity((x.stem||"")+x.question,(y.stem||"")+y.question)<.78))continue;
    // 不把不同学生/不同作答的同一试卷误当重拍。无法读清的记录会留下待核对。
    if(matched.some(([x,y])=>gradingSimilarity(x.student_answer,y.student_answer)<.72&&!sameGradingWork(x.student_answer,y.student_answer)&&x.verdict!=="blank"&&y.verdict!=="blank"&&!needsGradingReview(x)&&!needsGradingReview(y)))continue;
    duplicates.set(b,a);notes.push(`第 ${b} 页与第 ${a} 页的题目和作答高度重合，已合并重复计数。`);
  }
  const out=[];
  for(const q of items){
    const primary=duplicates.get(Number(q.page));
    const existing=primary&&out.find(x=>Number(x.page)===primary&&gradingNo(x.no)===gradingNo(q.no));
    if(!existing){out.push(q);continue}
    existing.source_pages=[...new Set([...(existing.source_pages||[existing.page]),q.page])];
    const sameReading=gradingText(existing.question)===gradingText(q.question)&&gradingText(existing.stem)===gradingText(q.stem);
    const sameStudent=sameGradingWork(existing.student_answer,q.student_answer);
    const sameAnswer=gradingAnswerValue(existing.correct_answer)===gradingAnswerValue(q.correct_answer);
    // 有差异时允许老师查看两份证据，绝不靠投票或选择一个较顺眼的答案消掉冲突。
    if(existing.verdict!==q.verdict||!sameReading||!sameStudent||!sameAnswer){
      existing.review_candidates=existing.review_candidates||[{...existing}];
      existing.review_candidates.push({...q});existing.initial_verdict=existing.initial_verdict||existing.verdict;
      existing.verdict="review";existing.review_reason="同一题的重拍页识别或批改结果不一致，请核对原题、学生作答和答案。";
    }
  }
  return {questions:out,notes};
}
if(typeof module!=="undefined"&&module.exports)module.exports={gradingNo,gradingText,gradingSimilarity,needsGradingReview,isGradedWrong,normalizeGradingQuestion,gradingContext,gradingStats,reconcileGrading};
