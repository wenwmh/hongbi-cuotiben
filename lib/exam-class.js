'use strict';
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const Core=require('../public/js/exam-core.js'),Scan=require('../public/js/exam-scan.js'),Grade=require('../public/js/exam-grade.js'),Reading=require('../public/js/exam-reading.js'),Objective=require('../public/js/exam-objective.js'),Template=require('../public/js/exam-template.js'),Report=require('../public/js/exam-report.js'),Data=require('../public/js/exam-class-data.js');
const clone=x=>JSON.parse(JSON.stringify(x)),id=p=>p+crypto.randomBytes(12).toString('hex');
const text=(x,n=100)=>String(x??'').trim().slice(0,n);
function fail(message,status=400){throw Object.assign(Error(message),{status});}
function parse(text){
 // 与单卷解析一致，保护 AI 常见的单反斜杠 LaTeX，避免 \frac 被 JSON 当成换页符。
 const s=String(text).trim().replace(/(?<!\\)\\(?=(?:frac|dfrac|tfrac|sqrt|times|cdot|div|pm|leq|geq|neq|angle|triangle|perp|parallel|pi|theta|alpha|beta|circ|left|right|text|mathrm|overline|vec|because|therefore|infty|sum|log|sin|cos|tan|quad|qquad)(?![a-zA-Z]))/g,'\\\\').replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,'');
 for(const v of [s,s.slice(s.indexOf('{'),s.lastIndexOf('}')+1)]){try{return JSON.parse(v)}catch{}try{return JSON.parse(v.replace(/\\(u[0-9a-fA-F]{4}|["\\/bfnrt])|\\/g,(m,ok)=>ok?m:'\\\\'))}catch{}}
 fail('AI 返回的结果不完整，请手动重试失败题。',502);
}
function create({dir,ask,checkProviders=()=>{},syncBook=()=>{},atomic}={}){
 fs.mkdirSync(dir,{recursive:true});const cache=new Map(),active=new Map();
 const safe=v=>{if(!/^[a-zA-Z0-9_-]{1,80}$/.test(v))fail('任务地址无效');return v;};
 const folder=b=>path.join(dir,safe(b.id));
 const write=(file,value)=>{const tmp=file+'.tmp';fs.writeFileSync(tmp,value,{mode:0o600});fs.renameSync(tmp,file);};
 const persist=b=>{b.revision++;b.updated_at=Date.now();(atomic||write)(path.join(folder(b),'task.json'),JSON.stringify(b));cache.set(b.id,b);};
 // 程序重启仅恢复数据，不恢复付费请求；running 题再次运行前必须由老师点继续。
 for(const ent of fs.readdirSync(dir,{withFileTypes:true}).filter(e=>e.isDirectory()&&/^[a-zA-Z0-9_-]+$/.test(e.name))){
  const file=path.join(dir,ent.name,'task.json');if(!fs.existsSync(file))continue;
  let b;try{b=JSON.parse(fs.readFileSync(file,'utf8'))}catch{throw Error('班级任务数据无法读取，请先恢复备份：'+ent.name);}
  if(b.id!==ent.name)throw Error('班级任务标识不一致');
  cache.set(b.id,b);
  if(b.status==='running'){b.status='interrupted';b.message='程序曾中断，请手动继续。已保存的结果不会重跑。';for(const s of b.students){if(['running','locating'].includes(s.status))s.status='paused';for(const q of s.questions||[])if(q.status==='running')q.status='queued';}persist(b);}
 }
 function get(owner,key){const b=cache.get(safe(key));if(!b||b.owner!==owner)fail('没有这份班级任务',404);return b;}
 function editable(b,rev){if(active.has(b.id))fail('请先暂停批改，再修改',409);if(rev!==b.revision)fail('任务已更新，请刷新后再操作',409);}
 const out=b=>{const c=clone(b);delete c.owner;return c;};
 function student(b,key){const s=b.students.find(s=>s.id===key);if(!s)fail('没有这位学生',404);return s;}
 function asset(b,s,key){if(key!=='original.pdf'&&!/^page-\d+\.jpg$/.test(key)&&!/^small-\d+\.jpg$/.test(key))fail('文件地址无效');return path.join(folder(b),safe(s.id),key);}
 function issues(b,s){return [...(s.pages.length!==s.pageCount?['页数不完整']:[]),...Object.keys(s.scanErrors||{}).map(n=>'第 '+n+' 页题号识别失败'),...(s.scanned?.length!==s.pageCount?['尚未识别全部页面']:[]),...Template.match(b.template,s.questions,b),...Template.scores(b.template,s.questions,{...b,scoreRules:s.scoreRules}).issues.map(x=>x.message),...s.questions.flatMap(q=>[...(q.scan_warning?[q.no+'：'+q.scan_warning]:[]),...(!q.regions.length||q.regions.some(r=>!Core.region(r,s.pages))?[q.no+'：题目区域无效']:[])])];}
 function add(owner,body,standard){
  if([...cache.values()].filter(b=>b.owner===owner).length>=100)fail('最多保存 100 场考试');
  const t=Template.clean(standard);if(t.entries.some(e=>e.max===null&&!Template.scorePending(e)))fail('请先为所有小问填写满分，再开始全班批改');
  const b={id:id('ec'),owner,revision:0,name:text(body.name)||t.name,className:text(body.className),subject:t.subject,grade:t.grade,template:{...t,id:standard.id||id('et'),version:standard.version||1},created_at:Date.now(),status:'draft',message:'请上传学生试卷并核对名单。',students:[],runs:[]};
  fs.mkdirSync(folder(b));persist(b);cache.set(b.id,b);return out(b);
 }
 function addStudent(owner,key,body){
  const b=clone(get(owner,key));editable(b,body.revision);
  if(b.students.length>=100)fail('每次最多 100 位学生');
  if(!Number.isInteger(body.pageCount)||body.pageCount<1||body.pageCount>30)fail('一份试卷需为 1～30 页，不会截断读取');
  if(!text(body.name))fail('请填写学生姓名');
  if(!/^[a-f0-9]{64}$/.test(body.hash||''))fail('原卷校验无效');
  if(b.students.some(s=>s.hash===body.hash))fail('这份 PDF 已经上传过，请核对是否重复',409);
  const s={id:id('st'),number:text(body.number,40),name:text(body.name),filename:text(body.filename,200),hash:body.hash,pageCount:body.pageCount,status:'importing',pages:[],questions:[],scanned:[],scanErrors:{},scoreRules:[],confirmed:false};
  fs.mkdirSync(path.join(folder(b),s.id));b.students.push(s);persist(b);return out(b);
 }
 function upload(owner,key,sid,body){
  const b=clone(get(owner,key));editable(b,body.revision);const s=student(b,sid);if(s.status!=='importing')fail('这份试卷已完成上传',409);
  if(body.original){
   if(typeof body.original!=='string'||body.original.length>71e6||!/^[A-Za-z0-9+/]*={0,2}$/.test(body.original))fail('PDF 文件过大或格式不正确');
   const bytes=Buffer.from(body.original,'base64');if(bytes.length>50e6||bytes.subarray(0,5).toString()!=='%PDF-'||crypto.createHash('sha256').update(bytes).digest('hex')!==s.hash)fail('原卷校验失败，请重新上传');
   (atomic||write)(asset(b,s,'original.pdf'),bytes);
  }else{
   const n=body.n;if(!Number.isInteger(n)||n<1||n>s.pageCount)fail('页码无效');
   const jpeg=(value,key)=>{if(typeof value!=='string'||value.length>9e6||!/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(value))fail('页面图片无效');const bytes=Buffer.from(value.split(',')[1],'base64');if(bytes[0]!==255||bytes[1]!==216)fail('图片格式无效');(atomic||write)(asset(b,s,key),bytes);};
   const p={n,source:s.id,sourcePage:n-1,w:body.w,h:body.h,transform:body.transform,viewWidth:body.viewWidth,viewHeight:body.viewHeight,scoreText:text(body.scoreText,50000)};
   if(![p.w,p.h,p.viewWidth,p.viewHeight].every(x=>Number.isFinite(x)&&x>0&&x<=10000)||!Array.isArray(p.transform)||p.transform.length!==6||!p.transform.every(Number.isFinite))fail('页面尺寸无效');
   jpeg(body.image,'page-'+n+'.jpg');jpeg(body.small,'small-'+n+'.jpg');s.pages=s.pages.filter(p=>p.n!==n).concat(p).sort((a,b)=>a.n-b.n);
  }
  if(body.finalize){if(!fs.existsSync(asset(b,s,'original.pdf'))||s.pages.length!==s.pageCount)fail('原卷尚未上传完整');s.status='ready';}
  persist(b);return out(b);
 }
 function updateStudent(owner,key,sid,body){
  const b=clone(get(owner,key));editable(b,body.revision);const s=student(b,sid);
  if(body.remove){b.students=b.students.filter(x=>x!==s);persist(b);fs.rmSync(path.join(folder(b),s.id),{recursive:true,force:true});return out(b);}
  if(!text(body.name))fail('请填写学生姓名');s.name=text(body.name);s.number=text(body.number,40);
  if(body.questions){
   if(s.questions.some(q=>q.result))fail('已有批改结果，不能更换题目清单');
   if(!Array.isArray(body.questions)||body.questions.length>300)fail('题目清单无效');
   const ids=new Set();s.questions=body.questions.map(raw=>{if(!raw||!raw.id||ids.has(raw.id)||!/^[\w-]{1,80}$/.test(raw.id))fail('题目标识重复或无效');ids.add(raw.id);if(!Array.isArray(raw.regions)||raw.regions.length>s.pageCount||new Set(raw.regions.map(r=>r?.page)).size!==raw.regions.length)fail('请核对题目关联页，不能重复添加同一页');const regions=raw.regions.map(r=>Core.region(r,s.pages));if(regions.some(r=>!r)||!regions.length)fail('题目区域无效');return {id:raw.id,no:text(raw.no,60),section:text(raw.section),group:text(raw.group,60),regions,effort:Core.effort(raw.effort),effort_manual:true,status:'queued',result:null,scan_warning:'',stem:'',question:''};});
   s.confirmed=false;
  }
  if(body.confirmed){const errors=issues(b,s);if(errors.length)fail(errors.join('；'));s.confirmed=true;s.status='queued';}
  // 人工修订姓名同步到本账号已有错题；幂等，不触发 AI。
  for(const q of s.questions||[])if(q.result){try{syncBook(b,s,q);q.bookError='';}catch(e){q.bookError=e.message;}}
  persist(b);return out(b);
 }
 function review(owner,key,sid,qid,body){
  const b=clone(get(owner,key));editable(b,body.revision);const s=student(b,sid),q=s.questions.find(q=>q.id===qid);if(!q)fail('没有这道题',404);
  if(body.retry){if(!['error','done'].includes(q.status))fail('这道题无需重试');q.status='queued';q.output_retry_limit=Grade.retryLimit(q);q.error='';/* 保留原结果，失败后仍可查 */}
  else{
   if(!['correct','wrong','partial','blank'].includes(body.verdict))fail('请选择判定');
   const e=Template.entry(b.template,q);if(!e)fail('本题未匹配公共标准，请先核对题号');
   const raw={...q.result,no:q.no,student_answer:text(body.student_answer,16000),correct_answer:e.answer||q.result?.correct_answer||e.criteria,verdict:body.verdict,review_needed:false,review_reason:'',explanation:text(body.note,16000)};
   if(body.verdict==='blank'&&raw.student_answer&&!/^(?:[（(]?(?:空|空白|未作答|无作答)[）)]?)$/.test(raw.student_answer))fail('已填写作答，请清空后确认未作答，或选择其他判定');
   if(!raw.correct_answer&&body.verdict!=='correct')fail('请先确认参考答案或评分依据');
   const result=Core.applyResult(q,raw);
   // 老师对照原卷确认后可消除自动图形疑点；原图形和独立读取证据仍保存。
   q.result={...result,verdict:body.verdict,review_needed:false,review_reason:'',automatic_review_reason:q.result?.automatic_review_reason||q.result?.review_reason||result.review_reason||'',reading_review:q.result?.reading_review||null,teacher_confirmed:true};q.status='done';
   const earned=body.earned===''||body.earned===null?null:Number(body.earned);q.result.manual_score=Report.manualScore(q,e.max,earned);
   if(!Report.summarize([q],b).rows[0].report.score.valid)fail('请填写有效得分，且与判定一致');
   q.error='';try{syncBook(b,s,q);q.bookError='';}catch(e){q.bookError=e.message;}
  }
  s.status=s.questions.every(q=>q.status==='done')?'done':s.status;
  persist(b);return out(b);
 }
 function image(b,s,p,small=false){return 'data:image/jpeg;base64,'+fs.readFileSync(asset(b,s,(small?'small-':'page-')+p.n+'.jpg')).toString('base64');}
 async function run(b,mode,settings,ctl){
  const pool=Grade.createPool({limit:settings.concurrency,providers:settings.providers,signal:ctl.signal});
  const request=(prompt,o)=>pool.request(async provider=>({provider,raw:await Grade.request({prompt,options:{...o,provider,signal:ctl.signal},questions:o.questions||[],kind:o.kind||mode,ask:(p,opts)=>ask(b.owner,p,opts),onRecord:r=>{b.runs.push({...r,student:o.student});if(b.runs.length>5000)b.runs.shift();persist(b);}})}),{provider:o.provider});
  try{
   if(mode==='scan'){
    // 顺序读学生；本学生页定位可有限并发，整班仍共享同一请求池。
    for(const s of b.students){
     if(ctl.signal.aborted)break;if(s.confirmed||s.questions.some(q=>q.result))continue;
     s.status='locating';persist(b);
     const pages=s.pages.map(p=>({...p,blob:p})),targets=pages.filter(p=>!s.scanned.includes(p.n));
     await Scan.run({pages,targets,signal:ctl.signal,id:()=>id('cq'),opts:b,concurrency:Math.min(settings.concurrency,4),ask:(p,o)=>request(p,{...o,student:s.id,kind:'scan',images:o.images.map(pg=>image(b,s,pg,(o.image?.maxDim||0)<=1800))}).then(r=>r.raw),onRecord:r=>{
      if(r.success){s.scanRecords=s.scanRecords||{};s.scanRecords[r.page]=r.questions;s.scanned=[...new Set([...s.scanned,r.page])];delete s.scanErrors[r.page];s.scoreRules=Report.scoreRules([...s.scoreRules,...r.scoreRules]);s.questions=Object.entries(s.scanRecords).sort((a,b)=>+a[0]-b[0]).reduce((qs,[,next])=>Core.mergeScans(qs,next),[]);Core.applyEffortSuggestions(s.questions);}
      else s.scanErrors[r.page]=r.error;persist(b);
     }});
     s.issues=issues(b,s);s.status=s.issues.length?'needs_check':'located';persist(b);
    }
   }else{
    const jobs=[];for(const s of b.students){const targets=s.questions.filter(q=>q.status!=='done');for(const job of Grade.plan(targets,s.pages,s.questions,{effortFor:q=>Objective.standard(b.template,q)?0:q.effort}))jobs.push({s,job});}
    let index=0,halt=false;
    const worker=async()=>{while(index<jobs.length&&!ctl.signal.aborted&&!halt){const {s,job}=jobs[index++];s.status='running';job.questions.forEach(q=>{q.status='running';q.error='';});persist(b);
     try{
      const images=job.pages.map(p=>image(b,s,p));let provider;
      const rows=await Reading.run(job,{signal:ctl.signal,resolve:(target,readings)=>Objective.resolve(target,readings,{template:b.template,signal:ctl.signal,compare:(prompt,questions)=>request(prompt,{student:s.id,kind:'comparison',provider,images:[],effort:0,maxTokens:512+256*questions.length,questions}).then(r=>r.raw)}),read:()=>request(Reading.prompt(job),{student:s.id,kind:'reading',images,effort:0,maxTokens:Math.max(4096,2048+1024*job.questions.length),questions:job.questions}).then(r=>{provider=r.provider;return r.raw;}),grade:target=>request(Grade.prompt(target,{subject:b.subject,grade:b.grade,key:Template.prompt(b.template,target.questions),scoreRules:Report.sharedScoreRules(s.questions,{...b,scoreRules:s.scoreRules}),readRules:'忠实逐项复核符号、图形与手写作答；不确定填 review。不得用标准答案补写学生作答。'}),{student:s.id,kind:'grade',provider,images,effort:job.effort,maxTokens:job.outputLimit||Grade.outputLimit(job.effort,target.questions.length),questions:target.questions}).then(r=>r.raw)});
      if(ctl.signal.aborted)throw Error('已停止');
      for(const row of rows){const q=row.q;if(row.error){q.status='error';q.error=row.error;if(Grade.outputLimited(row.error))q.output_retry_limit=Math.min(32768,Math.max(16384,Grade.outputLimit(q.effort)*2));if([401,402,403].includes(row.status))halt=true;}else{
       const teacherAnswer=row.objective===true&&Objective.isResult(b.template,q,row.raw);
       let result=Core.applyResult(q,Template.prepare(row.raw),{teacherAnswer});result.reading_review=row.raw.reading_review;result.provider_id=provider;if(teacherAnswer)result.objective_check=row.raw.objective_check;
       const rr=result.reading_review;if(rr?.status==='confirmed'){const r=Core.region({page:rr.answer_page,box:rr.answer_box},s.pages),old=r&&q.regions.find(x=>x.page===r.page);if(old)old.box=[Math.min(old.box[0],r.box[0]),Math.min(old.box[1],r.box[1]),Math.max(old.box[2],r.box[2]),Math.max(old.box[3],r.box[3])];}
       result=Template.validate(q,result,{template:b.template,questions:s.questions,context:{...b,scoreRules:s.scoreRules}});q.result=result;q.status='done';delete q.output_retry_limit;
       try{syncBook(b,s,q);q.bookError='';}catch(e){q.bookError=e.message;}
      }persist(b);}
     }catch(e){for(const q of job.questions)if(q.status==='running'){q.status=ctl.signal.aborted?'queued':'error';q.error=ctl.signal.aborted?'':text(e.message,1000);if(Grade.outputLimited(e))q.output_retry_limit=Math.min(32768,Math.max(16384,Grade.outputLimit(q.effort)*2));}if([401,402,403].includes(e.status))halt=true;persist(b);}
     s.status=s.questions.every(q=>q.status==='done')?'done':s.questions.some(q=>q.status==='error')?'error':'queued';persist(b);
    }};
    // 保存失败时停止派发，等其他在途工作结束后再释放任务，避免新一轮与旧请求交叉写入。
    const outcomes=await Promise.allSettled(Array.from({length:Math.min(jobs.length,settings.concurrency)},()=>worker().catch(e=>{halt=true;ctl.abort();throw e;})));
    const failed=outcomes.find(r=>r.status==='rejected');if(failed)throw failed.reason;
   }
   b.status=ctl.signal.aborted?'paused':'idle';b.message=ctl.signal.aborted?'已暂停，已完成的结果已保存。':mode==='scan'?'题号定位结束，请核对学生名单、题号和区域后开始批改。':'本轮批改结束。请处理待核对和失败题。';
  }catch(e){b.status='interrupted';b.message='任务中断：'+text(e.message,1000)+'。请手动继续。';}
  finally{pool.close();for(const s of b.students){if(['running','locating'].includes(s.status))s.status='paused';for(const q of s.questions)if(q.status==='running')q.status='queued';}active.delete(b.id);persist(b);}
 }
 function start(owner,key,body){
  const b=clone(get(owner,key));editable(b,body.revision);
  if([...active.keys()].some(key=>cache.get(key).owner===owner))fail('请先暂停当前正在运行的班级任务',409);
  const errors=Data.rosterIssues(b.students);if(!b.students.length||errors.length)fail(errors.join('；')||'请先上传学生 PDF');
  if(!['scan','grade'].includes(body.mode))fail('任务类型无效');
  if(body.confirmed!==true)fail('请先确认名单和本次操作');
  if(body.mode==='grade'&&b.students.some(s=>!s.confirmed||issues(b,s).length))fail('请先逐份核对题目清单与评分标准');
  const providers=Array.isArray(body.providers)?body.providers:[];if(!providers.length||providers.length>8)fail('请选择 1～8 个识图接口');
  const settings={providers:[...new Set(providers)].map(v=>({id:text(v,80)})),concurrency:Math.min(8,Grade.concurrency(body.concurrency))};checkProviders(owner,settings.providers);
  const ctl=new AbortController();b.status='running';b.mode=body.mode;b.message=body.mode==='scan'?'正在定位各学生题号…':'正在独立读取学生作答并批改…';persist(b);
  active.set(b.id,{ctl,promise:null});const task=run(b,body.mode,settings,ctl);active.get(b.id).promise=task;task.catch(()=>{});return out(b);
 }
 return {list:owner=>[...cache.values()].filter(b=>b.owner===owner).sort((a,b)=>b.updated_at-a.updated_at).map(b=>({id:b.id,name:b.name,className:b.className,status:b.status,count:b.students.length,updated_at:b.updated_at})),get:(o,k)=>out(get(o,k)),add,addStudent,upload,updateStudent,review,start,pause:(o,k)=>{const b=get(o,k);active.get(b.id)?.ctl.abort();return out(b);},asset:(o,k,s,a)=>asset(get(o,k),student(get(o,k),s),a),wait:key=>active.get(key)?.promise||Promise.resolve(),sync:(o,k)=>{const b=get(o,k);if(active.has(k))fail('请先暂停任务');for(const s of b.students)for(const q of s.questions)if(q.result){try{syncBook(b,s,q);q.bookError='';}catch(e){q.bookError=e.message;}}persist(b);return out(b);}};
}
module.exports={create,parse};
