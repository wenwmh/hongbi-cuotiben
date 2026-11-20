/* 易混手写符号复核：盲读学生作答，再决定保留判定、重批或交给老师。 */
(function(root){
"use strict";
function key(value){
  return String(value??"").normalize("NFKC").replace(/[−–—]/g,"-").replace(/√/g,"\\sqrt").replace(/[×·]/g,"\\cdot")
    .replace(/\\(?:left|right|displaystyle|mathrm|text)\b/g,"").replace(/\\(?:dfrac|tfrac)\b/g,"\\frac")
    .replace(/^(?:学生作答|我的答案|答案|作答)(?:为|是)?[:：]?/,"").replace(/\\sqrt\{([0-9A-Za-z]+)\}/g,"\\sqrt$1").replace(/([_^])\{([0-9A-Za-z])\}/g,"$1$2").replace(/[\s$]/g,"").replace(/，/g,",");
}
function distance(a,b,limit=2){
  if(Math.abs(a.length-b.length)>limit)return limit+1;
  let prev=Array.from({length:b.length+1},(_,i)=>i);
  for(let i=1;i<=a.length;i++){const row=[i];for(let j=1;j<=b.length;j++)row[j]=Math.min(row[j-1]+1,prev[j]+1,prev[j-1]+(a[i-1]!==b[j-1]));prev=row}
  return prev[b.length];
}
function shouldReview(q){
  if(!q||q.reading_review||q.review_needed===true||q.review_needed==="true"||!["wrong","partial"].includes(q.verdict))return false;
  const a=key(q.student_answer),b=key(q.correct_answer);
  if(!a||!b||a===b||Math.max(a.length,b.length)>240||Math.min(a.length,b.length)<2)return false;
  // 针对数学短答案近似、但符号/数字有差异的情况；长篇推理和选项不额外调用。
  if(/[\u4e00-\u9fff]/.test(a+b)||!/[0-9]/.test(a+b))return false;
  return distance(a,b,2)<=2;
}
const numberKey=s=>String(s||"").normalize("NFKC").replace(/[第题\s]/g,"");
function validBox(box){
  if(!Array.isArray(box)||box.length!==4||!box.every(Number.isFinite)||box.some(v=>v<0||v>1000))return null;
  const b=box.map(v=>v/1000);return b[2]-b[0]>=.003&&b[3]-b[1]>=.003?b:null;
}
function parseReading(raw,no){
  if(!raw||typeof raw!=="object"||Array.isArray(raw)||numberKey(raw.no)!==numberKey(no))throw Error("复读题号不匹配");
  return {student_answer:String(raw.student_answer||"").slice(0,4000),clear:raw.legibility==="clear"&&Array.isArray(raw.ambiguities)&&raw.ambiguities.length===0,
    ambiguities:Array.isArray(raw.ambiguities)?raw.ambiguities.map(String).slice(0,8):["未确认字迹"],answer_box:validBox(raw.answer_box)};
}
function mergeBox(a,b){if(!a)return b;if(!b)return a;return [Math.min(a[0],b[0]),Math.min(a[1],b[1]),Math.max(a[2],b[2]),Math.max(a[3],b[3])]}
function review(q,reason,reading,status="uncertain"){
  return {...q,initial_verdict:q.initial_verdict||q.verdict,verdict:"review",review_needed:true,review_reason:reason,error_box:null,
    reading_review:{status,first_answer:String(q.student_answer||""),second_answer:reading?reading.student_answer:"",ambiguities:reading?reading.ambiguities:[]}};
}
function readPrompt(no,page){
  return `你只负责忠实转写手写作答，不解题、不判对错，也不要推测标准答案。第一张图片是学生作业第 ${page} 页原图，第二张（如有）是放大的关联区域；区域框可能偏移或只框到题干，必须在整页找到第 ${no} 题最终作答，不要读成相邻小问。\n逐笔区分 + 和 -、数字 1 和 7、指数、根号范围、分数线、坐标的逗号与负号。不得根据数学常识或草稿中的计算结论补出最终作答。符号被涂改、笔画不足或有多种读法就填 uncertain，并列出歧义。最终作答区域确实为空填 blank；没有找到指定作答填 not_found。\nanswer_box 只框最终手写答案，不能框印刷题干，坐标以第一张整页图片左上为原点，横纵均为 0 至 1000。数学用 LaTeX，JSON 反斜杠双写。\n只返回 JSON：{"no":${JSON.stringify(String(no))},"student_answer":"原样转写的最终作答","legibility":"clear|uncertain|blank|not_found","ambiguities":[],"answer_box":[0,0,1000,1000]}`;
}
async function crop(page,box){
  if(!box)return null;
  const source=await decodeImage(page.blob),w=source.width||source.naturalWidth,h=source.height||source.naturalHeight;
  // 不信任首次框一定包含答案；向下留出空间，仍附整页，防止漏掉小问下方的手写填空。
  const b=[Math.max(0,box[0]-.04),Math.max(0,box[1]-.035),Math.min(1,box[2]+.04),Math.min(1,box[3]+.16)];
  const sw=Math.max(1,Math.round((b[2]-b[0])*w)),sh=Math.max(1,Math.round((b[3]-b[1])*h));
  const scale=Math.min(2,2400/Math.max(sw,sh)),c=document.createElement("canvas");c.width=Math.max(1,Math.round(sw*scale));c.height=Math.max(1,Math.round(sh*scale));
  const x=c.getContext("2d");x.fillStyle="#fff";x.fillRect(0,0,c.width,c.height);x.drawImage(source,b[0]*w,b[1]*h,sw,sh,0,0,c.width,c.height);
  const blob=await toBlob(c,"image/jpeg",.97);if(!blob)throw Error("无法生成作答局部图");return blob;
}
async function verify({q,pages,provider,signal,opts={},references=[],effort,force=false,ask,makeCrop}){
  if(!force&&(!shouldReview(q)||opts.reviewHandwriting===false||(typeof me!=="undefined"&&me&&me.prefs&&me.prefs.reviewHandwriting===false)))return q;
  const page=pages.find(p=>p.n===Number(q.page));if(!page||!page.blob)return q;
  ask=ask||aiStream;makeCrop=makeCrop||crop;
  let reading;
  try{
    const box=typeof normBox==="function"?normBox(q.box,page.w,page.h):q.box;
    const closeup=await makeCrop(page,box);
    // 盲读请求不包含首次识别文本、模型答案、教师参考答案或教师题图。
    const raw=await ask(readPrompt(q.no,page.n),{provider,signal,effort:1,purpose:"handwriting",images:[page.blob,...(closeup?[closeup]:[])]});
    reading=parseReading(raw,q.no);
    if(!reading.clear||!reading.student_answer.trim()||!reading.answer_box)return review(q,"手写答案的符号或作答位置尚未确认，请对照原图核对。",reading);
    const fixed={...q,box:mergeBox(box,reading.answer_box),answer_box:reading.answer_box};
    // 手动重新识别时，即使读到相同作答也重批，解除旧的待核对状态。
    if(!force&&key(reading.student_answer)===key(q.student_answer)){
      return {...fixed,error_box:reading.answer_box,reading_review:{status:"confirmed",first_answer:q.student_answer,second_answer:reading.student_answer,ambiguities:[]}};
    }
    const extras=closeup&&pages.length+references.length<20?[closeup]:[];
    const prompt=`只重新批改第 ${q.no} 题。前 ${pages.length} 张为学生作业原页，${extras.length?"其后一张为放大的关联区域，":""}最后 ${references.length} 张为教师参考图（不是学生作答）。请先对照原图核实该小问，再独立解题和判定。\n一份不看标准答案的独立手写复读记录为：${JSON.stringify(reading.student_answer)}。它也可能有误，不能直接照抄或根据正确答案反推字迹；如果你看到的作答与复读记录不同，填 review。\n${opts.key?"教师参考答案或要求："+opts.key:""}\n${opts.teacherText?"教师说明："+opts.teacherText:""}\n${typeof GRADING_READ_RULES!=="undefined"?GRADING_READ_RULES:""}\n${typeof LEVEL_RULE==="function"?LEVEL_RULE(opts.grade):""}\n${typeof MATH_RULE!=="undefined"?MATH_RULE:""}\n${opts.reportRules||""}\n原样写出题干与作答，只返回一个小问：{"questions":[{"no":${JSON.stringify(String(q.no))},"question":"题目","stem":"共用条件","student_answer":"原图学生最终作答","verdict":"correct|wrong|partial|blank|review","correct_answer":"答案","explanation":"解析","hint":"提示","knowledge_points":[],"error_type":"","review_needed":false,"review_reason":""}]}`;
    const checked=await ask(prompt,{provider,signal,effort,purpose:"regrade",images:[...pages.map(p=>p.blob),...extras,...references.map(p=>p.blob)]});
    if(!checked||!Array.isArray(checked.questions)||checked.questions.length!==1)throw Error("复核结果不完整");
    const c=checked.questions[0];
    if(!c||numberKey(c.no)!==numberKey(q.no)||key(c.student_answer)!==key(reading.student_answer))return review(fixed,"首次识别、局部复读与重新批改的作答不一致，请老师确认。",reading,"conflict");
    if(!["correct","wrong","partial","blank"].includes(c.verdict)||c.review_needed===true||c.review_needed==="true")return review(fixed,c.review_reason||"复读后仍无法确认判定，请核对。",reading);
    if(c.verdict==="blank"||c.verdict!=="correct"&&!String(c.correct_answer||"").trim())return review(fixed,"复读后的正确答案尚未确认，请核对。",reading);
    return {...fixed,...(q.report?{report:null}:{}),...c,page:q.page,box:fixed.box,answer_box:reading.answer_box,error_box:c.verdict==="correct"?null:reading.answer_box,review_needed:false,review_reason:"",
      reading_review:{status:"corrected",first_answer:q.student_answer,second_answer:reading.student_answer,ambiguities:[]}};
  }catch(e){if(signal&&signal.aborted||e&&e.code==="cancelled")throw e;return review(q,"手写符号复核未完成，请对照原图核对后再采用判定。",reading,"failed")}
}
const api={key,distance,shouldReview,validBox,parseReading,mergeBox,readPrompt,crop,verify};
if(typeof module!=="undefined"&&module.exports)module.exports=api;else root.HandwritingReview=api;
})(typeof globalThis!=="undefined"?globalThis:this);
