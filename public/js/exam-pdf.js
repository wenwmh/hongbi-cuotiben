/* 在原 PDF 页或原照片上叠加矢量批注，保留页序、页面尺寸和旋转。 */
(function(root){
"use strict";
const report=typeof module!=="undefined"&&module.exports?require('./exam-report.js'):root.ExamReport;
const fmt=n=>String(Math.round((n+Number.EPSILON)*1000)/1000);
const overlaps=(a,b)=>a.x<b.x+b.w&&a.x+a.w>b.x&&a.y<b.y+b.h&&a.y+a.h>b.y;
function scoring(exam){
  const s=report.summarize(exam.questions,exam),covered=exam.pages.length>0&&exam.scanned&&exam.pages.every(p=>exam.scanned.has(p.n))&&!Object.keys(exam.scanErrors||{}).length;
  const complete=s.complete&&!!covered;
  return {rows:new Map(s.rows.map(row=>[row.q.id,row])),summary:s,complete,
    total:s.scored?`${complete?'全卷参考得分':'已确认小计'}：${fmt(s.earned)} / ${fmt(s.max)}${complete?'':`（${s.scored}/${s.count} 小问）`}`:'参考总分：待确认',
    fallback:s.scored?`${complete?'Score':'Subtotal'}: ${fmt(s.earned)} / ${fmt(s.max)}${complete?'':` (${s.scored}/${s.count})`}`:'Score: pending'};
}
function scoreLabel(row){
  const s=row.report.score;
  return `${s.valid?fmt(s.earned):'?'} / ${s.max===null?'?':fmt(s.max)}${s.allocated?'*':''}`;
}
function labelBox(p,q,anchor,w,h,occupied=[]){
  const pad=p.w*.007,margin=p.w*.008,r=q.regions.findLast? q.regions.findLast(r=>r.page===anchor.page):q.regions.filter(r=>r.page===anchor.page).slice(-1)[0];
  const x1=r?r.box[0]*p.w:anchor.x*p.w,x2=r?r.box[2]*p.w:anchor.x*p.w,y=anchor.y*p.h-h/2;
  const positions=q.marker?[[anchor.x*p.w+p.w*.025,y],[anchor.x*p.w-w-p.w*.025,y]]:[[x2+pad,y],[x1-w-pad,y],[x2-w,(r?r.box[1]*p.h:y)-h-pad]];
  const fits=b=>b.x>=margin&&b.y>=margin&&b.x+b.w<=p.w-margin&&b.y+b.h<=p.h-margin&&!occupied.some(a=>overlaps(a,b));
  for(const [x,top] of positions)for(const dy of [0,h+pad,-h-pad]){const b={x,y:top+dy,w,h};if(fits(b))return b}
  return {x:Math.max(margin,Math.min(p.w-w-margin,x2-w)),y:Math.max(margin,Math.min(p.h-h-margin,y)),w,h};
}
// 中文用浏览器自带字体生成透明小图，原卷仍为原 PDF；数字在无画布环境中可用内置字体输出。
async function label(output,font,value,fallback,size,color){
  if(root.document&&root.document.createElement){
    const c=root.document.createElement('canvas'),ctx=c.getContext('2d'),family='"PingFang SC","Microsoft YaHei",sans-serif';
    if(!ctx)throw Error('无法生成分数标注，请换用支持画布的浏览器。');
    ctx.font=`600 ${size}px ${family}`;
    const w=Math.ceil(ctx.measureText(value).width+size*.4),h=Math.ceil(size*1.6);
    c.width=Math.ceil(w*3);c.height=Math.ceil(h*3);ctx.scale(3,3);ctx.font=`600 ${size}px ${family}`;ctx.fillStyle=color;ctx.textBaseline='middle';ctx.fillText(value,size*.2,h/2);
    return {image:await output.embedPng(c.toDataURL('image/png')),w,h};
  }
  return {text:fallback,w:font.widthOfTextAtSize(fallback,size)+size*.4,h:size*1.6,size};
}
function drawLabel(page,asset,box,toPoint,lib,font,color){
  const a=toPoint(box.x,box.y+box.h),b=toPoint(box.x+box.w,box.y+box.h),c=toPoint(box.x,box.y);
  const scale=Math.hypot(b.x-a.x,b.y-a.y)/box.w,rotate=lib.degrees(Math.atan2(b.y-a.y,b.x-a.x)*180/Math.PI);
  if(asset.image)page.drawImage(asset.image,{x:a.x,y:a.y,width:Math.hypot(b.x-a.x,b.y-a.y),height:Math.hypot(c.x-a.x,c.y-a.y),rotate});
  else{const baseline=toPoint(box.x+asset.size*.2,box.y+box.h*.72);page.drawText(asset.text,{x:baseline.x,y:baseline.y,font,size:asset.size*scale,rotate,color})}
}
function pdfPoint(p,x,y){
  const [a,b,c,d,e,f]=p.transform,det=a*d-b*c;
  if(!Number.isFinite(det)||Math.abs(det)<1e-9)throw Error("原 PDF 页面的坐标信息无效，请重新导入。");
  const u=x/p.w*p.viewWidth-e,v=y/p.h*p.viewHeight-f;
  return {x:(d*u-c*v)/det,y:(-b*u+a*v)/det};
}
async function build(exam,lib,core,onPage){
  if(!exam.pages.length)throw Error("请先上传试卷。");
  const output=await lib.PDFDocument.create(),originals=new Map(),scores=scoring(exam),font=await output.embedFont(lib.StandardFonts.HelveticaBold);
  // 嵌入的图像只属于当前 PDF；相同分数、尺寸和颜色在本次导出中复用。
  const labels=new Map(),sources=new Map(exam.sources.map(s=>[s.id,s])),byPage=new Map();
  const assetFor=(value,fallback,size,color)=>{
    const key=JSON.stringify([value,fallback,size,color]);
    if(!labels.has(key))labels.set(key,label(output,font,value,fallback,size,color));
    return labels.get(key);
  };
  for(const q of exam.questions){
    if(q.status!=="done"||!q.result)continue;
    const anchor=core.anchor(q);if(!anchor)continue;
    const list=byPage.get(anchor.page)||[];list.push({q,anchor});byPage.set(anchor.page,list);
  }
  output.setTitle((exam.title||"试卷")+" - 批改结果");output.setCreator("红笔错题本");
  for(const [pageIndex,p] of exam.pages.entries()){
    const source=sources.get(p.source);if(!source)throw Error("试卷原文件缺失，请重新导入。");
    let page,toPoint;
    if(source.kind==="pdf"){
      if(!originals.has(source.id))originals.set(source.id,await lib.PDFDocument.load(await source.file.arrayBuffer()));
      const [copy]=await output.copyPages(originals.get(source.id),[p.sourcePage]);page=output.addPage(copy);
      toPoint=(x,y)=>pdfPoint(p,x,y);
    }else{
      const bytes=await p.blob.arrayBuffer();
      const image=await output.embedJpg(bytes),scale=595.28/Math.min(p.w,p.h);
      const w=p.w*scale,h=p.h*scale;page=output.addPage([w,h]);page.drawImage(image,{x:0,y:0,width:w,height:h});
      toPoint=(x,y)=>({x:x*scale,y:h-y*scale});
    }
    const occupied=[],red=lib.rgb(.81,.204,.204),gray=lib.rgb(.4,.4,.4);
    if(pageIndex===0){
      const total=await assetFor(scores.total,scores.fallback,p.w*.021,'#cf3434'),box={x:Math.max(p.w*.025,p.w*.975-total.w),y:p.h*.005,w:total.w,h:total.h};
      drawLabel(page,total,box,toPoint,lib,font,red);occupied.push(box);
      const note=await assetFor('小问标注：得分 / 满分；* 为自动分配；? 为待确认；分数仅供参考','Earned / Max; * allocated; ? pending; reference only',p.w*.013,'#666666'),foot={x:p.w*.025,y:p.h*.993-note.h,w:note.w,h:note.h};
      drawLabel(page,note,foot,toPoint,lib,font,gray);occupied.push(foot);
    }
    for(const {q,anchor} of byPage.get(p.n)||[]){
      const g=core.markFor(q,p);if(!g)continue;
      const color=g.color==="#b97613"?lib.rgb(.72,.46,.075):lib.rgb(.81,.204,.204);
      const a=toPoint(0,0),b=toPoint(g.width,0),thickness=Math.hypot(b.x-a.x,b.y-a.y);
      for(const line of g.lines)for(let i=1;i<line.length;i++)page.drawLine({start:toPoint(...line[i-1]),end:toPoint(...line[i]),thickness,color});
      const row=scores.rows.get(q.id);if(!row)continue;
      const value=scoreLabel(row),asset=await assetFor(value,value,p.w*.018,g.color),box=labelBox(p,q,anchor,asset.w,asset.h,occupied);
      drawLabel(page,asset,box,toPoint,lib,font,color);occupied.push(box);
    }
    if(onPage)await onPage(p.n);
  }
  return await output.save();
}
const api={build,pdfPoint,scoring,scoreLabel,labelBox};if(typeof module!=="undefined"&&module.exports)module.exports=api;else root.ExamPDF=api;
})(typeof globalThis!=="undefined"?globalThis:this);
