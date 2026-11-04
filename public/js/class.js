/* 多人批改 */
"use strict";
/* ---------------- 多人批改 ---------------- */
const CONC=3;
const cls={keyFiles:[],keyText:"",subject:"",grade:"",key:null,keyBusy:false,keyCtl:null,students:[],running:false,ctl:null,
  batchId:newId("b"),created_at:Date.now(),open:new Set(),halt:null,bookFull:false};
const normNo=x=>String(x??"").replace(/[第题\s]/g,"").replace(/（/g,"(").replace(/）/g,")").replace(/[.、．:：]+$/,"").toLowerCase();
function setClsStatus(t,err){const s=$("#clsStatus");if(s){s.textContent=t||"";s.classList.toggle("err",!!err)}}
function keepFocus(fn){
  const a=document.activeElement,id=a&&a.id;let pos=null;
  try{if(a&&a.tagName==="INPUT"&&a.type==="text")pos=a.selectionStart}catch(e){}
  fn();
  if(id){const el=document.getElementById(id);if(el&&el!==document.activeElement){el.focus();try{if(pos!=null)el.setSelectionRange(pos,pos)}catch(e){}}}
}
function stuNameFrom(fname){
  const base=(fname||"学生").replace(/\.[^.]+$/,"").trim()||"学生";
  const m=base.match(/^(.*?\D)[\s_\-－—.]*(\d{1,2})$/);
  const nm=m&&m[1].replace(/[\s_\-－—.]+$/,"").trim();
  return nm||base;
}
let saveRunning=false,saveAgain=false;
function batchSnapshot(){
  return {id:cls.batchId,created_at:cls.created_at,updated_at:Date.now(),key:cls.key,
    students:cls.students.filter(s=>s.status==="done"&&s.items).map(s=>({id:s.id,name:s.name,items:s.items,correct:s.correct,total:s.total,nameSeen:s.nameSeen||"",addedToBook:!!s.addedToBook}))};
}
async function saveBatchSoon(){
  if(!cls.key)return;
  if(saveRunning){saveAgain=true;return}
  saveRunning=true;
  try{do{saveAgain=false;const b=batchSnapshot();if(JSON.stringify(b).length<240000){try{await Store.saveBatch(b)}catch(e){}}}while(saveAgain)}
  finally{saveRunning=false}
}
async function restoreBatch(){
  if(cls.key||cls.students.length)return;
  const b=await Store.loadBatch();
  if(!b||!b.key||cls.key||cls.students.length)return;
  cls.batchId=b.id;cls.created_at=b.created_at||Date.now();cls.key=b.key;
  cls.students=(b.students||[]).map(s=>Object.assign({},s,{files:[],status:"done",autoName:false,fileKey:"",score:`${s.correct}/${s.total}`}));
  render();
}
function newBatch(keepFiles){
  cls.key=null;cls.batchId=newId("b");cls.created_at=Date.now();cls.open.clear();cls.halt=null;cls.bookFull=false;
  if(keepFiles){cls.students=cls.students.filter(s=>s.files.length);cls.students.forEach(s=>{s.status="idle";s.items=null;s.addedToBook=false;s.err=""})}
  else{cls.students=[];cls.keyFiles=[];cls.keyText=""}
  setClsStatus("");renderClass();
}

async function addKeyFiles(list){
  for(const f of [...list]){
    const entry={id:newId("f"),name:f.name||"图片",kind:"",pages:[],text:"",busy:true};
    cls.keyFiles.push(entry);renderKey();
    try{await readInto(f,entry,renderKey);entry.busy=false}
    catch(e){cls.keyFiles=cls.keyFiles.filter(x=>x!==entry);setClsStatus(fileErr(e,f),true)}
    renderKey();
  }
}
async function addStudentFiles(list){
  const files=[...list].sort((a,b)=>(a.name||"").localeCompare(b.name||"","zh",{numeric:true}));
  const jobs=[];
  for(const f of files){
    const name=stuNameFrom(f.name);
    let s=cls.students.find(x=>x.fileKey===name&&x.status!=="done");
    if(!s){s={id:newId("s"),name,fileKey:name,autoName:true,files:[],status:"idle",items:null};cls.students.push(s)}
    const entry={id:newId("f"),name:f.name||"图片",kind:"",pages:[],text:"",busy:true};
    s.files.push(entry);jobs.push([f,entry,s]);
  }
  renderStudents();
  for(const [f,entry,s] of jobs){
    try{await readInto(f,entry,null);entry.busy=false}
    catch(e){s.files=s.files.filter(x=>x!==entry);setClsStatus(fileErr(e,f),true);if(!s.files.length)cls.students=cls.students.filter(x=>x!==s)}
    renderStudents();
  }
}

async function genKey(){
  const prov=$("#clsProv").value;if(!provById(prov)){setClsStatus("还没有可用的 AI 接口。请先到「设置」里添加一个。",true);return}
  if(cls.keyFiles.some(f=>f.busy)){setClsStatus("文件还在读取中，请稍等。");return}
  const pages=[];cls.keyFiles.forEach(f=>f.pages.forEach(p=>pages.push(p)));
  const text=[cls.keyText.trim(),...cls.keyFiles.filter(f=>f.kind==="text").map(f=>f.text)].filter(Boolean).join("\n\n");
  if(!pages.length&&!text){setClsStatus("先上传试卷，或粘贴题目。",true);return}
  if(pages.length&&!provById(prov).vision){setClsStatus(`「${provById(prov).name}」不支持图片，请换一个识图模型。`,true);return}
  const max=MAX_IMAGES;
  const chunks=[];for(let i=0;i<pages.length;i+=max)chunks.push(pages.slice(i,i+max));
  if(!chunks.length)chunks.push([]);
  cls.keyBusy=true;cls.keyCtl=new AbortController();setClsStatus("");renderKey();
  const kt0=Date.now();const kti=setInterval(()=>{const p=$("#keyProg");if(p)p.textContent="正在制定标准答案…已用时 "+Math.round((Date.now()-kt0)/1000)+" 秒"},1000);
  const qs=[];const meta={};
  try{
    for(let ci=0;ci<chunks.length;ci++){
      const ch=chunks[ci];
      const prompt=`你是一位老师，要为下面这份作业（试卷）制定标准答案，之后会用它批改全班的作业。
${ch.length?`附件是这份作业的 ${ch.length} 张图片${chunks.length>1?`（全部 ${pages.length} 张中的一部分，题号接着往下）`:""}。`:""}${ci===0&&text?`\n文字内容：\n<<<\n${text.slice(0,60000)}\n>>>`:""}
材料可能是空白试卷、答案页，或某位学生做过的作业：如果上面有学生的作答，忽略它，以你自己的解答为准；如果提供的是参考答案，以参考答案为准。
科目：${cls.subject||"请自行判断"}。年级：${cls.grade||"未指定"}。

逐题识别题目（沿用原题号，小题写成 3(1) 这样），认真独立解答，给出标准答案。
${MATH_RULE}
${LEVEL_RULE(cls.grade)}
只输出 JSON，不要其他文字：
{"subject":"数学","title":"作业名称，如：七年级第三单元练习","questions":[{"no":"1","question":"完整题目","answer":"标准答案（简洁，解答题写最终结果和得分要点）","explanation":"关键步骤 1-3 句","knowledge_points":["知识点"],"figure":null}]}
几何题和其他需要图形的题，按题干用 figure 画出图形（参照原图的形状和字母位置）；不需要图形的题 figure 填 null。
${FIG_SPEC}`;
      const o={signal:cls.keyCtl.signal,provider:prov};
      if(ch.length)o.images=ch.map(p=>p.blob);
      const res=await aiJson(prompt,o);
      if(res&&typeof res==="object"){
        if(!meta.subject&&res.subject)meta.subject=String(res.subject);
        if(!meta.title&&res.title)meta.title=String(res.title);
        (Array.isArray(res.questions)?res.questions:[]).forEach(q=>{if(q&&q.question)qs.push({no:String(q.no??"").trim()||String(qs.length+1),question:String(q.question),answer:String(q.answer??""),explanation:String(q.explanation??""),knowledge_points:strArr(q.knowledge_points),figure:cleanFigure(q.figure)})});
      }
    }
    if(!qs.length){setClsStatus("没有识别到题目，请换一张更清晰的图片。",true);return}
    cls.key={subject:cls.subject||meta.subject||"其他",grade:cls.grade||"",title:meta.title||"作业",questions:qs};
    setClsStatus("标准答案已就绪。核对一下，然后添加学生作业开始批改。");
    saveBatchSoon();
  }catch(e){setClsStatus(errText(e,"key"),!(e&&e.code==="cancelled"))}
  finally{clearInterval(kti);cls.keyBusy=false;cls.keyCtl=null;renderClass()}
}

function compactKey(){return cls.key.questions.map(q=>({no:q.no,question:q.question.length>160?q.question.slice(0,160)+"…":q.question,answer:q.answer}))}
async function gradeStudent(s,tier,signal,opts){
  s.status="running";s.err="";renderStudents();
  const pages=[];s.files.forEach(f=>{if(f.kind!=="text")f.pages.forEach(p=>pages.push(Object.assign({n:pages.length+1},p)))});
  const text=s.files.filter(f=>f.kind==="text").map(f=>f.text).join("\n\n");
  const max=MAX_IMAGES;
  const chunks=[];for(let i=0;i<pages.length;i+=max)chunks.push(pages.slice(i,i+max));
  if(!chunks.length)chunks.push([]);
  const key=JSON.stringify(compactKey());
  const byNo=new Map();let nameSeen="";
  try{
    for(let ci=0;ci<chunks.length;ci++){
      const ch=chunks[ci];
      for(const p of ch){const d=await prepImage(p.blob);p.w=d.w;p.h=d.h}
      const prompt=`你在按标准答案批改一位学生的作业。不要重新解题，直接把学生的作答和标准答案对照判断。
- 与标准答案等价即算对（如 0.5 与 1/2、x=2 与 2）；解答题看过程和结果，主观题按要点判断，缺要点为 partial。
- 看不清的地方写“[看不清]”，按看得清的部分判断。

标准答案：
${key}

${ch.length?`附件是这位学生作业的 ${ch.length} 张图片，依次是：${ch.map(p=>`第 ${p.n} 张（宽 ${p.w} 像素、高 ${p.h} 像素）`).join("，")}。`:""}${ci===0&&text?`\n学生的文字作答：\n<<<\n${text.slice(0,40000)}\n>>>`:""}
${chunks.length>1?"只输出在这些图片中能找到的题。":"标准答案中的每一题都输出一项，题号与标准答案一致；作业里找不到的题记为 blank。"}
只输出 JSON，不要其他文字：
{"name_seen":"作业上写的学生姓名，没有就空","items":[{"no":"1","page":1,"box":[40,120,980,260],"error_box":null,"student_answer":"学生答案的简短转写","verdict":"correct","note":"","error_type":""}]}
verdict 取 correct / partial / wrong / blank。page 填该题所在图片编号。note 和 error_type 只在不是 correct 时填：note 用一句话说明错在哪；error_type 从 概念不清、计算错误、审题错误、方法错误、书写规范、知识遗漏、未作答 中选。
${ch.length?BOX_RULES:""}`;
      const o={signal,provider:tier};
      if(ch.length)o.images=ch.map(p=>p.blob);
      const res=await aiJson(prompt,o);
      if(res&&res.name_seen&&!nameSeen)nameSeen=String(res.name_seen).trim();
      (res&&Array.isArray(res.items)?res.items:[]).forEach(it=>{if(!it)return;const no=normNo(it.no);const prev=byNo.get(no);if(!prev||prev.verdict==="blank")byNo.set(no,it)});
    }
    s.items=cls.key.questions.map(q=>{
      const it=byNo.get(normNo(q.no))||{};const v=VERDICT[it.verdict]?it.verdict:"blank";
      const pg=pages.find(p=>p.n===(Number(it.page)||0));
      return {no:q.no,student_answer:String(it.student_answer??""),verdict:v,note:v==="correct"?"":String(it.note??""),
        error_type:v==="correct"?"":String(it.error_type||(v==="blank"?"未作答":"")),page:pg?pg.n:0,
        box:pg?normBox(it.box,pg.w,pg.h):null,error_box:pg&&v!=="correct"?normBox(it.error_box,pg.w,pg.h):null};
    });
    s.correct=s.items.filter(i=>i.verdict==="correct").length;s.total=s.items.length;s.score=`${s.correct}/${s.total}`;
    s.nameSeen=nameSeen;
    if(nameSeen&&s.autoName&&nameSeen.length<=12&&!/看不清/.test(nameSeen))s.name=nameSeen;
    s.status="done";
    s.pageInfo=pages.map(p=>({n:p.n,preview:p.preview,ar:p.w&&p.h?p.w/p.h:null}));
    if(opts.toBook)await addStudentMistakes(s,pages,opts.img);
  }catch(e){
    if(e&&e.code==="cancelled")s.status="idle";
    else{s.status="error";s.err=errText(e,"grade")}
    if(e&&(e.status===401||/额度不足|请求太频繁|API Key 无效|不支持图片|还没有可用/.test(e.message||"")))cls.halt=errText(e,"grade");
  }
  renderStudents();renderReport();saveBatchSoon();
}
async function addStudentMistakes(s,pages,withImg){
  const imgIds={};
  for(const it of s.items){
    if(it.verdict==="correct")continue;
    const q=cls.key.questions.find(x=>x.no===it.no);if(!q)continue;
    let image_id=null;
    const pinfo=(s.pageInfo||[]).find(p=>p.n===it.page);
    if(withImg&&it.page>0){
      if(!(it.page in imgIds)){const p=pages.find(p=>p.n===it.page);imgIds[it.page]=p&&p.preview?await Store.saveImage(p.preview):null}
      image_id=imgIds[it.page];
    }
    const m={id:newId("m"),subject:cls.key.subject,grade:cls.key.grade||"",student:s.name,student_ref:s.id,batch_id:cls.batchId,source:cls.key.title,no:q.no,
      question:q.question,figure:q.figure||null,student_answer:it.student_answer,correct_answer:q.answer,explanation:(it.note?"错因："+it.note+"\n":"")+(q.explanation||""),
      verdict:it.verdict,knowledge_points:q.knowledge_points||[],error_type:it.error_type,image_id,
      box:image_id?it.box||null:null,error_box:image_id?it.error_box||null:null,img_ar:image_id&&pinfo&&pinfo.ar?Math.round(pinfo.ar*10000)/10000:null,created_at:Date.now(),mastered:false,similar:[]};
    try{await Store.add(m)}catch(e){if(/已满/.test(e&&e.message||"")){cls.bookFull=true;break}}
  }
  s.addedToBook=true;
}
async function removeStudentMistakes(s){
  for(const m of Store.mistakes.filter(m=>m.student_ref===s.id)){try{await Store.remove(m.id)}catch(e){}}
}
async function runClass(){
  if(cls.running)return;
  const prov=$("#clsProv").value;if(!provById(prov)){setClsStatus("还没有可用的 AI 接口。请先到「设置」里添加一个。",true);return}
  if(!cls.key){setClsStatus("先完成第一步：生成标准答案。",true);return}
  if(cls.students.some(s=>s.files.some(f=>f.busy))){setClsStatus("文件还在读取中，请稍等。");return}
  const todo=cls.students.filter(s=>s.status!=="done"&&s.files.length);
  if(!todo.length){setClsStatus("先添加学生作业。",true);return}
  if(todo.some(s=>s.files.some(f=>f.kind!=="text"))&&!provById(prov).vision){setClsStatus(`「${provById(prov).name}」不支持图片，请换一个识图模型。`,true);return}
  const tier=prov;const CONC=Math.max(1,Math.min(8,(me&&me.prefs&&me.prefs.concurrency)||3));
  const opts={toBook:$("#clsToBook").checked,img:$("#clsImg").checked};
  cls.running=true;cls.halt=null;cls.bookFull=false;cls.ctl=new AbortController();
  todo.forEach(s=>{s.status="queued";s.err=""});renderStudents();
  const t0=Date.now();let idx=0;
  const tick=()=>{const d=todo.filter(s=>s.status==="done"||s.status==="error").length;setClsStatus(`已完成 ${d} / ${todo.length} 份，同时批改 ${Math.min(CONC,todo.length)} 份…`)};
  tick();
  const worker=async()=>{while(idx<todo.length&&!cls.ctl.signal.aborted&&!cls.halt){const s=todo[idx++];await gradeStudent(s,tier,cls.ctl.signal,opts);tick()}};
  try{await Promise.all(Array.from({length:Math.min(CONC,todo.length)},worker))}
  finally{
    todo.forEach(s=>{if(s.status==="queued")s.status="idle"});
    const aborted=cls.ctl&&cls.ctl.signal.aborted;
    cls.running=false;cls.ctl=null;
    const ok=todo.filter(s=>s.status==="done").length,bad=todo.filter(s=>s.status==="error").length;
    const sec=Math.round((Date.now()-t0)/1000);
    if(cls.halt)setClsStatus(cls.halt,true);
    else if(aborted)setClsStatus(`已停止。批完 ${ok} 份，剩下的可以再点“批改”继续。`);
    else setClsStatus(`批完 ${ok} 份，用时 ${sec} 秒。`+(bad?`${bad} 份失败，可点“重批”。`:"")+(cls.bookFull?"错题本已满，部分错题没收进去。":""),!!bad);
    renderStudents();renderReport();saveBatchSoon();
    if(ok)toast(`批完 ${ok} 份作业`);
  }
}

function renderKey(){
  const b=$("#keyBody");if(!b)return;
  keepFocus(()=>{
    if(cls.keyBusy){
      b.innerHTML=`<div class="progress" style="padding:4px 0"><div class="pen-anim" aria-hidden="true">红笔</div><p class="hint" id="keyProg">正在制定标准答案…通常 30–90 秒，全班只需做一次。</p><button class="btn" id="keyStop">停止</button></div>`;
      return;
    }
    if(cls.key){
      const k=cls.key;const done=cls.students.some(s=>s.status==="done");
      b.innerHTML=`<div class="q-meta"><span class="chip ok">已就绪</span><span class="chip">${esc(k.subject)}</span><span class="hint">${esc(k.title)} · 共 ${k.questions.length} 题</span></div>
        <p class="hint">请快速核对，答案有误可以直接改，批改时以这里为准。${done?"已批完的作业不会自动按新答案重批。":""}</p>
        <div class="keylist">${k.questions.map((q,i)=>`<div class="keyrow"><div class="kno">${esc(q.no)}</div><div style="min-width:0">${q.figure?`<div class="kfig">${figureSvg(q.figure)}</div>`:""}<p class="kq">${mt(q.question)}</p><label class="sr-only" for="ka-${i}">第 ${esc(q.no)} 题答案</label><input type="text" id="ka-${i}" data-ka="${i}" value="${esc(q.answer)}"></div></div>`).join("")}</div>
        <div class="rep-actions"><button class="btn small" id="keyReset">${done?"换一份作业重新开始":"重新制定标准答案"}</button></div>`;
      return;
    }
    b.innerHTML=`<label class="drop slim" id="keyDrop" for="keyInput"><strong>选择或拖入试卷 / 答案页</strong><span>图片、HEIF、PDF、Word、TXT 均可</span>
        <input class="sr-only" type="file" id="keyInput" multiple accept="${ACCEPT}"></label>
      ${cls.keyFiles.length?`<div class="thumbs">${thumbsHtml(cls.keyFiles,"krm")}</div>`:""}
      <div class="field"><label for="keyText">或粘贴题目（有答案可一起粘贴，会以它为准）</label><textarea id="keyText" rows="3">${esc(cls.keyText)}</textarea></div>
      <div class="row2"><div class="field"><label for="clsSubject">科目</label><select id="clsSubject">${$("#subject").innerHTML}</select></div>
        <div class="field"><label for="clsGrade">年级</label><select id="clsGrade">${$("#grade").innerHTML}</select></div></div>
      <button class="btn primary" id="keyGo">生成标准答案</button>`;
    $("#clsSubject").value=cls.subject;$("#clsGrade").value=cls.grade;
  });
}
function renderStudents(){
  const box=$("#stuList");if(!box)return;
  keepFocus(()=>{
    box.innerHTML=cls.students.length?`<div class="stus">${cls.students.map(s=>{
      const pages=s.files.reduce((a,f)=>a+(f.kind==="text"?0:f.pages.length),0);
      const hasText=s.files.some(f=>f.kind==="text");
      const busy=s.files.some(f=>f.busy);
      const st=busy?["","读取中"]:({idle:["","待批改"],queued:["","排队中"],running:["running","批改中…"],done:["done","对 "+s.score],error:["error","失败"]})[s.status]||["",""];
      const mini=[];s.files.forEach(f=>f.pages.forEach(p=>{if(mini.length<3&&p.preview)mini.push(p.preview)}));
      const info=[pages?pages+" 页":"",hasText?"文字":"",!s.files.length&&s.status==="done"?"已保存的结果":""].filter(Boolean).join(" · ");
      return `<div class="stu" data-sid="${s.id}">
        <div class="who"><label class="sr-only" for="sn-${s.id}">学生姓名</label><input type="text" id="sn-${s.id}" data-sn="${s.id}" value="${esc(s.name)}">
          <span class="mini">${mini.map(u=>`<img src="${u}" alt="">`).join("")}</span><span class="pp">${esc(info)}</span></div>
        <span class="st ${st[0]}">${esc(st[1])}</span>
        <div class="m-actions">${(s.status==="error"||s.status==="done")&&s.files.length?`<button class="btn small" data-sact="redo" ${cls.running?"disabled":""}>重批</button>`:""}
          <button class="btn small" data-sact="rm" ${cls.running?"disabled":""} aria-label="移除 ${esc(s.name)}">×</button></div>
        ${s.status==="error"&&s.err?`<p class="status err" style="grid-column:1/-1">${esc(s.err)}</p>`:""}</div>`}).join("")}</div>`
      :`<p class="hint">还没有学生作业。</p>`;
  });
  const go=$("#clsGo");
  if(go){const todo=cls.students.filter(s=>s.status!=="done"&&s.files.length).length;
    go.textContent=cls.running?"批改中…":(todo?`批改 ${todo} 份作业`:"批改全部");go.disabled=cls.running||!todo||!cls.key||!hasAI()}
  $("#clsStop").hidden=!cls.running;
}
function classStats(){
  const done=cls.students.filter(s=>s.status==="done"&&s.items);
  const Q=cls.key?cls.key.questions:[];
  const acc=Q.map((q,qi)=>{let c=0;const wrongs=[];const errs={};
    done.forEach(s=>{const it=s.items[qi];if(!it)return;if(it.verdict==="correct")c++;else{wrongs.push(s.name);if(it.error_type)errs[it.error_type]=(errs[it.error_type]||0)+1}});
    return {q,c,rate:done.length?c/done.length:0,wrongs,errs}});
  return {done,acc};
}
function renderReport(){
  const box=$("#clsReport");if(!box)return;
  const {done,acc}=classStats();
  if(!cls.key||!done.length){
    box.innerHTML=`<div class="panel empty" style="margin-top:24px"><div class="big" aria-hidden="true">班</div><h2>全班成绩会显示在这里</h2><p>批完后能看到每道题的正确率、常见错因，以及每位学生的对错明细，并可导出成绩表。</p></div>`;
    return;
  }
  const Q=cls.key.questions;
  const avg=Math.round(done.reduce((a,s)=>a+s.correct/s.total,0)/done.length*100);
  const full=done.filter(s=>s.correct===s.total).length;
  const hardest=[...acc].filter(a=>a.rate<1).sort((a,b)=>a.rate-b.rate)[0];
  const cellMark={correct:["ok","✓"],partial:["part","半"],wrong:["bad","✗"],blank:["blank","空"]};
  box.innerHTML=`<div class="report">
    <div class="panel rep-head"><div><div class="eyebrow">${esc(cls.key.subject)} · ${esc(cls.key.title)}</div><h2>全班成绩</h2>
      <div class="stats">
        <div class="stat"><div class="v">${done.length}</div><div class="k">已批改（人）</div></div>
        <div class="stat"><div class="v">${avg}%</div><div class="k">平均正确率</div></div>
        <div class="stat"><div class="v">${full}</div><div class="k">全对（人）</div></div>
        ${hardest?`<div class="stat red"><div class="v">第 ${esc(hardest.q.no)} 题</div><div class="k">错得最多 · 正确率 ${Math.round(hardest.rate*100)}%</div></div>`:""}
      </div></div>
      <div class="rep-actions"><button class="btn" id="csvBtn">导出成绩表</button><button class="btn" id="toBookBtn">查看全班错题</button><button class="btn" id="newBatchBtn">批改新作业</button></div>
    </div>
    <div class="panel rep-sec"><h3>每题正确率</h3>
      ${acc.map(a=>{const pct=Math.round(a.rate*100);const errs=Object.entries(a.errs).sort((x,y)=>y[1]-x[1]).map(([k,n])=>`${k} ${n}`).join("、");
        return `<div class="qacc-row"><span class="qn">第 ${esc(a.q.no)} 题</span><div class="bar" role="img" aria-label="正确率 ${pct}%"><i style="width:${pct}%"></i></div><span class="pct">${pct}%</span>
        ${a.wrongs.length?`<span class="qacc-note">错 ${a.wrongs.length} 人${errs?`（${esc(errs)}）`:""}：${esc(a.wrongs.slice(0,10).join("、"))}${a.wrongs.length>10?" 等":""}</span>`:""}</div>`}).join("")}
    </div>
    <div class="panel rep-sec"><h3>对错明细</h3><p class="hint" style="margin-bottom:8px">点学生姓名查看错在哪里。</p>
      <div class="matrix-wrap"><table class="matrix"><thead><tr><th>学生</th>${Q.map(q=>`<th>${esc(q.no)}</th>`).join("")}<th>对题</th></tr></thead><tbody>
      ${done.map(s=>{const open=cls.open.has(s.id);const wrong=s.items.filter(i=>i.verdict!=="correct");
        return `<tr><td><button class="namebtn" data-open="${s.id}" aria-expanded="${open}">${esc(s.name)}</button></td>${s.items.map(i=>{const c=cellMark[i.verdict]||cellMark.blank;return `<td><span class="cell ${c[0]}" title="${esc(i.student_answer)}">${c[1]}</span></td>`}).join("")}<td class="tot">${s.correct}/${s.total}</td></tr>
        ${open?`<tr class="detail"><td colspan="${Q.length+2}">${wrong.length?`<ul class="dlist">${wrong.map(i=>{const q=Q.find(x=>x.no===i.no)||{};return `<li><b>第 ${esc(i.no)} 题</b>　答：<span style="text-decoration:underline wavy var(--red);text-underline-offset:3px">${mt(i.student_answer||"（空）")}</span>　正确：<span style="color:var(--green)">${mt(q.answer||"")}</span>${i.note?`　<span class="hint">${mt(i.note)}</span>`:""}</li>`}).join("")}</ul>`:"全部正确。"}${stuPagesHtml(s)}</td></tr>`:""}`}).join("")}
      </tbody></table></div>
    </div></div>`;
}
function stuPagesHtml(s){
  const pages=(s.pageInfo||[]).filter(p=>p.preview);if(!pages.length)return "";
  return `<div class="stu-pages">${pages.map(p=>{
    const marks=s.items.map((it,i)=>({i,no:it.no,verdict:it.verdict,box:it.box,error_box:it.error_box,page:it.page})).filter(m=>m.page===p.n);
    return `<figure style="margin:0;display:flex;flex-direction:column;gap:4px">${annoHtml(p.preview,marks,s.name+" 第 "+p.n+" 页")}<figcaption class="pg-cap">${esc(s.name)} · 第 ${p.n} 页</figcaption></figure>`;
  }).join("")}</div>`;
}
function renderClass(){renderKey();renderStudents();renderReport()}
async function saveFile(name,data){downloadFile(name,data)}
function exportCsv(){
  const {done,acc}=classStats();if(!done.length)return;
  const Q=cls.key.questions;const word={correct:"对",partial:"半对",wrong:"错",blank:"空"};
  const rows=[["姓名","对题数","总题数","正确率",...Q.map(q=>"第"+q.no+"题")]];
  done.forEach(s=>rows.push([s.name,s.correct,s.total,Math.round(s.correct/s.total*100)+"%",...s.items.map(i=>word[i.verdict]||"")]));
  rows.push([]);rows.push(["每题正确率","","","",...acc.map(a=>Math.round(a.rate*100)+"%")]);
  const csv="﻿"+rows.map(r=>r.map(c=>{c=String(c??"");return /[",\n\r]/.test(c)?'"'+c.replace(/"/g,'""')+'"':c}).join(",")).join("\r\n");
  saveFile(`成绩表_${(cls.key.title||"作业").replace(/[\\/:*?"<>|\s]+/g,"_").slice(0,30)}_${dateTag()}.csv`,csv);
}

const vc=$("#view-class");
vc.addEventListener("dragover",ev=>{const d=ev.target.closest(".drop");if(d){ev.preventDefault();d.classList.add("over")}});
vc.addEventListener("dragleave",ev=>{const d=ev.target.closest(".drop");if(d)d.classList.remove("over")});
vc.addEventListener("drop",ev=>{const d=ev.target.closest(".drop");if(!d)return;ev.preventDefault();d.classList.remove("over");
  const fl=ev.dataTransfer&&ev.dataTransfer.files;if(!fl||!fl.length)return;if(d.id==="keyDrop")addKeyFiles(fl);else if(d.id==="stuDrop")addStudentFiles(fl)});
let keySaveT;
vc.addEventListener("input",ev=>{
  const t=ev.target;
  if(t.id==="keyText")cls.keyText=t.value;
  else if(t.dataset.ka!=null&&cls.key){const q=cls.key.questions[Number(t.dataset.ka)];if(q){q.answer=t.value;clearTimeout(keySaveT);keySaveT=setTimeout(saveBatchSoon,800)}}
  else if(t.dataset.sn){const s=cls.students.find(x=>x.id===t.dataset.sn);if(s){s.name=t.value;s.autoName=false}}
});
vc.addEventListener("change",async ev=>{
  const t=ev.target;
  if(t.id==="keyInput"){addKeyFiles(t.files);t.value=""}
  else if(t.id==="stuInput"){addStudentFiles(t.files);t.value=""}
  else if(t.id==="clsSubject")cls.subject=t.value;
  else if(t.id==="clsGrade")cls.grade=t.value;
  else if(t.dataset.sn){
    const s=cls.students.find(x=>x.id===t.dataset.sn);if(!s)return;
    renderReport();saveBatchSoon();
    for(const m of Store.mistakes.filter(m=>m.student_ref===s.id&&m.student!==s.name)){try{await Store.update(m.id,{student:s.name})}catch(e){}}
  }
});
vc.addEventListener("click",async ev=>{
  const t=ev.target;
  if(t.closest("#keyGo")){genKey();return}
  if(t.closest("#keyStop")){cls.keyCtl&&cls.keyCtl.abort();return}
  if(t.closest("#clsGo")){runClass();return}
  if(t.closest("#clsStop")){cls.ctl&&cls.ctl.abort();return}
  if(t.closest("#csvBtn")){exportCsv();return}
  if(t.closest("#toBookBtn")){state.filters.student="";state.filters.status="active";state.filters.kp="";go("book");return}
  const krm=t.closest("[data-krm]");if(krm){cls.keyFiles=cls.keyFiles.filter(f=>f.id!==krm.dataset.krm);renderKey();return}
  const op=t.closest("[data-open]");if(op){const id=op.dataset.open;cls.open.has(id)?cls.open.delete(id):cls.open.add(id);renderReport();return}
  const armed=t.closest("#keyReset,#newBatchBtn");
  if(armed){
    if(cls.running)return;
    const needConfirm=cls.students.some(s=>s.status==="done");
    if(needConfirm&&!armed.dataset.armed){const old=armed.textContent;armed.dataset.armed="1";armed.textContent="确认？当前成绩会被清空（已收进错题本的不受影响）";armed.classList.add("red");
      setTimeout(()=>{if(armed.isConnected){delete armed.dataset.armed;armed.textContent=old;armed.classList.remove("red")}},4000);return}
    newBatch(armed.id==="keyReset");return;
  }
  const sa=t.closest("[data-sact]");
  if(sa){
    const s=cls.students.find(x=>x.id===sa.closest("[data-sid]").dataset.sid);if(!s||cls.running)return;
    if(sa.dataset.sact==="rm"){cls.students=cls.students.filter(x=>x!==s);renderClass();saveBatchSoon()}
    else if(sa.dataset.sact==="redo"){await removeStudentMistakes(s);s.status="idle";s.items=null;s.addedToBook=false;renderClass();runClass()}
  }
});
