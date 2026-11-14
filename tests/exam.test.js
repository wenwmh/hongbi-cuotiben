"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),vm=require("node:vm"),path=require("node:path");
const E=require("../public/js/exam-core.js"),P=require("../public/js/exam-pdf.js"),lib=require("../public/vendor/pdf-lib/dist/pdf-lib.min.js");
const pages=[{n:1,w:1200,h:1600},{n:2,w:1200,h:1600},{n:3,w:1200,h:1600}];
const q=(no,extra={})=>({id:"q"+no,no,section:"",question:"计算",regions:[{page:1,box:[.1,.1,.9,.3]}],effort:1,status:"queued",result:null,...extra});

test("试卷区域按指定的千分比换算，不误作像素坐标",()=>{
  const [x]=E.scanItems({questions:[{no:"1",box:[100,200,900,500],suggested_effort:4,effort_reason:"复杂参数分类讨论"}]},pages,1,()=>"a");
  assert.deepEqual(x.regions[0].box,[.1,.2,.9,.5]);assert.equal(x.effort,1);assert.equal(x.suggested_effort,4);
  assert.equal(E.region({page:1,box:[100,200,50,500]},pages,true),null);
  assert.equal(E.region({page:99,box:[0,0,1,1]},pages),null);
});
test("只关联明确续题，不按相同题号吞掉另一道题",()=>{
  const a=q("19(2)"),b=q("19(2)",{id:"b",regions:[{page:2,box:[.1,0,.9,.2]}]});
  assert.equal(E.mergeScans([a],[b]).length,2);
  assert.equal(E.mergeScans([a],[{...b,continuation:true}]).length,1);
  assert.deepEqual(a.regions.map(r=>r.page),[1,2]);
  assert.equal(E.mergeScans([q("1")],[q("1",{section:"填空题",continuation:true})]).length,2);
});
test("保留重复题号提醒，题组不同可使用相同题号",()=>{
  assert.deepEqual(E.duplicateNumbers([q("第 １ 题"),q("1",{id:"b"})]),["q第 １ 题","b"]);
  assert.deepEqual(E.duplicateNumbers([q("1"),q("1",{section:"填空"})]),[]);
});
test("返回错题号或多小问时拒绝串题，缺答案与非空白误记 blank 均待核对",()=>{
  assert.throws(()=>E.applyResult(q("1"),{no:"2",verdict:"correct"}),/题号/);
  assert.throws(()=>E.applyResult(q("1"),{questions:[{},{}]}),/一个小问/);
  assert.equal(E.applyResult(q("1"),{verdict:"wrong"}).verdict,"review");
  assert.equal(E.applyResult(q("1"),{verdict:"blank",student_answer:"有草稿",correct_answer:"5"}).verdict,"review");
  assert.equal(E.applyResult(q("1"),{verdict:"wrong",correct_answer:"5",review_needed:true}).verdict,"review");
});
test("待核对和未完成不计已判、不收录、不伪造勾叉",()=>{
  const all=[q("1",{status:"done",result:{verdict:"correct"}}),q("2",{status:"done",result:{verdict:"partial"}}),q("3",{status:"done",result:{verdict:"review"}}),q("4")];
  assert.deepEqual(E.stats(all),{total:4,correct:1,wrong:1,pending:1,unfinished:1,graded:2});
  assert.equal(!!E.canCollect(all[2]),false);assert.equal(E.markFor(all[3],pages[0]),null);
  assert.equal(E.markFor(all[2],pages[0]).color,"#b97613");
});
test("跨页保留所有关联页和前页条件，不静默丢弃超长题",()=>{
  assert.deepEqual(E.contextPages(q("1",{regions:[{page:2},{page:3}]}),pages).map(p=>p.n),[1,2,3]);
  assert.throws(()=>E.contextPages(q("1",{regions:Array.from({length:9},(_,i)=>({page:i+1}))}),pages),/8/);
});
test("标记在页面边缘也不越界，手动定位与跨页归属一致",()=>{
  for(const verdict of ["correct","wrong","partial","review"]){
    const g=E.strokes(verdict,0,1,1200,1600);for(const line of g.lines)for(const [x,y] of line){assert.ok(x>=0&&x<=1200);assert.ok(y>=0&&y<=1600)}
  }
  const a=q("1",{regions:[{page:1,box:[.1,.2,.9,.5]},{page:2,box:[.1,0,.9,.2]}],status:"done",result:{verdict:"wrong"}});
  assert.equal(E.markFor(a,pages[0]),null);assert.ok(E.markFor(a,pages[1]));a.marker={page:1,x:.8,y:.2};assert.ok(E.markFor(a,pages[0]));
});
test("原 PDF 的旋转与裁切坐标可逆，导出保留页数、尺寸和旋转",async()=>{
  const input=await lib.PDFDocument.create(),rotations=[0,90,180,270],specs=[];
  for(const rot of rotations){const p=input.addPage([640,860]);p.setCropBox(20,30,600,800);p.setRotation(lib.degrees(rot));}
  const bytes=await input.save();
  // PDF.js 在裁切框上的 scale=1 viewport 矩阵。
  const transforms=[[1,0,0,-1,-20,830],[0,1,1,0,-30,-20],[-1,0,0,1,620,-30],[0,-1,-1,0,830,620]];
  for(let i=0;i<4;i++){
    const w=i%2?800:600,h=i%2?600:800,t=transforms[i],p={n:i+1,source:"source",sourcePage:i,w:w*2,h:h*2,viewWidth:w,viewHeight:h,transform:t};specs.push(p);
    for(const [x,y] of [[.1,.1],[.8,.9]]){const point=P.pdfPoint(p,x*p.w,y*p.h);assert.ok(Math.abs((t[0]*point.x+t[2]*point.y+t[4])/w-x)<1e-10);assert.ok(Math.abs((t[1]*point.x+t[3]*point.y+t[5])/h-y)<1e-10)}
  }
  const doc={title:"导出测试",pages:specs,sources:[{id:"source",kind:"pdf",file:{arrayBuffer:async()=>bytes.slice().buffer}}],questions:specs.map((p,i)=>q(String(i+1),{regions:[{page:p.n,box:[.1,.1,.9,.3]}],status:"done",result:{verdict:["correct","wrong","partial","review"][i],report:{score:{max:5,earned:[5,0,2,null][i],source:'paper',scope:'question',target_no:String(i+1),basis:'本小问5分'}}}}))};
  const output=await P.build(doc,lib,E),loaded=await lib.PDFDocument.load(output);assert.equal(loaded.getPageCount(),4);
  loaded.getPages().forEach((p,i)=>{assert.equal(p.getRotation().angle,rotations[i]);assert.equal(p.getCropBox().width,600);assert.equal(p.getCropBox().height,800)});
  assert.equal((await lib.PDFDocument.load(bytes)).getPageCount(),4);
  assert.deepEqual([...P.scoring(doc).rows.values()].map(P.scoreLabel),['5 / 5','0 / 5','2 / 5','? / 5']);assert.equal(P.scoring(doc).complete,false);assert.match(P.scoring(doc).total,/已确认小计/);
});
test("导出分数复用报告分配，不重复计算大题总分，未知或未完成不按零分",()=>{
  const group={max:12,source:'paper',target_no:'24',basis:'第24题（本题12分）',parts:3};
  const questions=[1,2,3].map((n,i)=>q('24('+n+')',{id:'part'+n,group:'24',status:'done',result:{verdict:['correct','partial','blank'][i],report:{score:{group,earned_ratio:i===1?.25:null}}}}));
  const doc={pages:[{n:1}],questions,scanned:new Set([1])},scores=P.scoring(doc);
  assert.equal(scores.complete,true);assert.equal(scores.summary.earned,5);assert.equal(scores.summary.max,12);assert.equal(scores.total,'全卷参考得分：5 / 12');assert.deepEqual([...scores.rows.values()].map(P.scoreLabel),['4 / 4*','1 / 4*','0 / 4*']);
  questions[2].status='queued';assert.equal(P.scoring(doc).complete,false);assert.match(P.scoring(doc).total,/已确认小计：5 \/ 8/);
  assert.equal(P.scoreLabel({report:{score:{max:null,earned:null,valid:false}}}),'? / ?');
  const p={w:1200,h:1600},question=q('1',{regions:[{page:1,box:[.1,.15,.9,.5]}]}),a={page:1,x:.07,y:.175},box=P.labelBox(p,question,a,70,34),next=P.labelBox(p,question,a,70,34,[box]);
  for(const b of [box,next,P.labelBox(p,{...question,marker:{x:.99,y:.99,page:1}},{page:1,x:.99,y:.99},70,34)]){assert.ok(b.x>=0&&b.y>=0&&b.x+b.w<=p.w&&b.y+b.h<=p.h)}
  assert.ok(next.y>=box.y+box.h||next.y+next.h<=box.y||next.x>=box.x+box.w||next.x+next.w<=box.x);
});
test("PDF按标记所在页绘制，分数图像仅在同次导出内按尺寸和颜色复用",async()=>{
  const input=await lib.PDFDocument.create();for(let i=0;i<3;i++)input.addPage([600,800]);const bytes=await input.save();
  const specs=[1200,1200,2400].map((w,i)=>({n:i+1,source:'source',sourcePage:i,w,h:w*4/3,viewWidth:600,viewHeight:800,transform:[1,0,0,-1,0,800]}));
  const make=(no,page,verdict='correct',extra={})=>q(no,{regions:[{page,box:[.1,.2,.9,.4]}],status:'done',result:{verdict,report:{score:{max:3,earned:verdict==='correct'?3:null,source:'paper',scope:'question',target_no:no,basis:'本题3分'}}},...extra});
  const questions=[make('1',1),make('2',1),make('3',2),make('4',2,'review'),make('5',2,'wrong'),make('6',3),make('7',1,'correct',{marker:{page:2,x:.5,y:.6}}),q('8')];
  const doc={pages:specs,sources:[{id:'source',kind:'pdf',file:{arrayBuffer:async()=>bytes.slice().buffer}}],questions},labels=[],marks=[];
  const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/c9sAAAAASUVORK5CYII=';
  const document={createElement(){let value;const ctx={measureText:s=>({width:s.length*10}),scale(){},fillText:s=>{value=s}};return {getContext:()=>ctx,toDataURL:()=>{labels.push({value,color:ctx.fillStyle,font:ctx.font});return png}}}};
  const tracked={...E,markFor(q,p){marks.push([q.id,p.n]);return E.markFor(q,p)}},previous=global.document;
  global.document=document;
  try{
    const build=()=>P.build(doc,lib,tracked);
    assert.equal((await lib.PDFDocument.load(await build())).getPageCount(),3);
    assert.equal(marks.length,7);assert.ok(marks.some(([id,page])=>id==='q7'&&page===2));
    const full=labels.filter(x=>x.value==='3 / 3'),pending=labels.filter(x=>x.value==='? / 3');
    assert.equal(full.length,2);assert.notEqual(full[0].font,full[1].font);assert.equal(pending.length,2);assert.notEqual(pending[0].color,pending[1].color);
    const count=labels.length;await build();assert.equal(labels.length,count*2);
  }finally{if(previous===undefined)delete global.document;else global.document=previous}
});
test("各题选择的思考强度进入实际流式与兼容请求，关闭档 0 不被默认值覆盖",async()=>{
  const sent=[];
  const c=vm.createContext({window:{},document:{addEventListener(){}},console,URL,TextDecoder,AbortController,setTimeout,clearTimeout,Response,
    fetch:async(url,o)=>{sent.push(JSON.parse(o.body));return new Response(JSON.stringify({t:"text",d:'{"ok":true}'})+'\n',{headers:{"content-type":"application/x-ndjson"}})}});
  for(const name of ["core","ai"])vm.runInContext(fs.readFileSync(path.join(__dirname,"../public/js",name+".js"),"utf8"),c);
  vm.runInContext('providers=[{id:"p",vision:true}];me={prefs:{effort:2}};',c);
  await vm.runInContext('Promise.all([aiStream("a",{provider:"p",effort:0}),aiStream("b",{provider:"p",effort:4})])',c);
  assert.deepEqual(sent.map(x=>x.effort),[0,4]);
  c.fetch=async(url,o)=>{sent.push(JSON.parse(o.body));return new Response(JSON.stringify({text:'{"ok":true}'}),{headers:{"content-type":"application/json"}})};
  await vm.runInContext('aiJsonPlain("c",{provider:"p",effort:1})',c);assert.equal(sent[2].effort,1);
});

test("切换账号前清空旧试卷，不把另一账号的原卷带入新账号",async()=>{
  const listeners={},root={addEventListener(n,f){listeners[n]=f}},c=vm.createContext({window:{addEventListener(){}},document:{querySelector:()=>root},URL,setTimeout,clearTimeout,console});
  for(const name of ["core","exam"])vm.runInContext(fs.readFileSync(path.join(__dirname,"../public/js",name+".js"),"utf8"),c);
  vm.runInContext('exam.owner="old";exam.title="旧账号试卷";exam.questions=[{no:"1"}];exam.pages=[{url:"blob:old"}];',c);
  await vm.runInContext('examRestore("new")',c);
  assert.equal(vm.runInContext('exam.owner',c),'new');assert.equal(vm.runInContext('exam.title',c),'');assert.equal(vm.runInContext('exam.questions.length',c),0);
});
