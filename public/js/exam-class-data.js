/* 班级成绩与无压缩 ZIP；浏览器与服务端共用。 */
(function(root){
'use strict';
const node=typeof module!=='undefined'&&module.exports;
const report=node?require('./exam-report.js'):root.ExamReport;
const template=node?require('./exam-template.js'):root.ExamTemplate;
const name=s=>String(s||'未命名').normalize('NFC').replace(/[\x00-\x1f\\/:*?"<>|]/g,'_').replace(/[. ]+$/g,'').slice(0,90)||'未命名';
function studentName(file){const base=String(file).replace(/\.pdf$/i,'').trim(),m=/^(\d+)[\s_－—-]+(.+)$/.exec(base);return {number:m?m[1]:'',name:m?m[2].trim():base};}
function rosterIssues(students){
 const issues=[],numbers=new Set(),names=new Map();
 for(const s of students){
  if(!s.name?.trim())issues.push('有学生尚未填写姓名');
  if(s.number){if(numbers.has(s.number))issues.push('学号重复：'+s.number);numbers.add(s.number);}
  const key=s.name?.trim();if(names.has(key)&&(!s.number||!names.get(key)))issues.push('同名学生请填写不同学号：'+key);names.set(key,s.number);
  if(s.status==='importing')issues.push(s.name+' 的原卷尚未上传完整，请移除后重新上传');
 }
 return [...new Set(issues)];
}
function stats(batch){
 const students=batch.students.map(s=>({...s,summary:report.summarize(s.questions||[],{...batch,scoreRules:s.scoreRules||[]})}));
 const questions=batch.template.entries.map(e=>{
  const rows=students.map(s=>({student:s,q:s.questions?.find(q=>template.key(q)===template.key(e))}));
  const known=rows.filter(x=>x.q?.status==='done'&&x.q.result&&x.q.result.verdict!=='review');
  return {entry:e,confirmed:known.length,correct:known.filter(x=>x.q.result.verdict==='correct').length,wrong:known.filter(x=>x.q.result.verdict!=='correct').length,pending:rows.length-known.length};
 });
 return {students,questions};
}
function csv(batch){
 const data=stats(batch),labels={correct:'对',partial:'部分正确',wrong:'错',blank:'未作答',review:'待核对',unfinished:'未完成'};
 const rows=[['考试',batch.name],['标准版本',batch.template.version||1],['学号','姓名','状态','已确认得分','已确认满分','确认小问数','总小问数',...batch.template.entries.map(e=>(e.section?e.section+' ':'')+e.no+'题 得分/满分')]];
 for(const s of data.students){const r=s.summary;rows.push([s.number||'',s.name,r.complete?'完整成绩':'仅小计 / 待核对',r.scored?r.earned:'',r.scored?r.max:'',r.scored,batch.template.entries.length,...batch.template.entries.map(e=>{const row=r.rows.find(x=>template.key(x.q)===template.key(e));return row?labels[row.verdict]+(row.report.score.valid?' '+row.report.score.earned+'/'+row.report.score.max:' / 待确认'):labels.unfinished;})]);}
 rows.push([],['题号','已确认人数','全对人数','错题人数（含部分正确与空白）','未完成或待核对']);
 data.questions.forEach(q=>rows.push([(q.entry.section||'')+' '+q.entry.no,q.confirmed,q.correct,q.wrong,q.pending]));
 return '\ufeff'+rows.map(row=>row.map(v=>{let s=String(v??'');if(typeof v==='string'&&/^[\s]*[=+@-]/.test(s))s="'"+s;return '"'+s.replace(/"/g,'""')+'"';}).join(',')).join('\r\n');
}
const crcTable=Array.from({length:256},(_,n)=>{for(let i=0;i<8;i++)n=n&1?0xedb88320^(n>>>1):n>>>1;return n>>>0;});
function crc32(bytes){let n=0xffffffff;for(const b of bytes)n=crcTable[(n^b)&255]^(n>>>8);return (n^0xffffffff)>>>0;}
function zip(entries){
 const enc=new TextEncoder(),parts=[],central=[],seen=new Set();let offset=0,centralSize=0;
 if(entries.length>65535)throw Error('导出文件过多');
 for(const e of entries){
  let base=name(e.name),filename=base,i=2;while(seen.has(filename.toLowerCase())){const p=base.lastIndexOf('.');filename=(p>0?base.slice(0,p):base)+'_'+i+++(p>0?base.slice(p):'');}seen.add(filename.toLowerCase());
  const n=enc.encode(filename),data=e.data instanceof Uint8Array?e.data:enc.encode(String(e.data)),crc=crc32(data);
  if(offset+data.length>0xffffffff)throw Error('导出包超过 4 GB，请分批导出');
  const h=new Uint8Array(30+n.length),v=new DataView(h.buffer);v.setUint32(0,0x04034b50,true);v.setUint16(4,20,true);v.setUint16(6,0x800,true);v.setUint16(12,33,true);v.setUint32(14,crc,true);v.setUint32(18,data.length,true);v.setUint32(22,data.length,true);v.setUint16(26,n.length,true);h.set(n,30);
  const c=new Uint8Array(46+n.length),cv=new DataView(c.buffer);cv.setUint32(0,0x02014b50,true);cv.setUint16(4,20,true);cv.setUint16(6,20,true);cv.setUint16(8,0x800,true);cv.setUint16(14,33,true);cv.setUint32(16,crc,true);cv.setUint32(20,data.length,true);cv.setUint32(24,data.length,true);cv.setUint16(28,n.length,true);cv.setUint32(42,offset,true);c.set(n,46);
  parts.push(h,data);central.push(c);centralSize+=c.length;offset+=h.length+data.length;
 }
 const end=new Uint8Array(22),v=new DataView(end.buffer);v.setUint32(0,0x06054b50,true);v.setUint16(8,entries.length,true);v.setUint16(10,entries.length,true);v.setUint32(12,centralSize,true);v.setUint32(16,offset,true);
 return [...parts,...central,end];
}
const api={name,studentName,rosterIssues,stats,csv,zip};if(node)module.exports=api;else root.ExamClassData=api;
})(typeof globalThis!=='undefined'?globalThis:this);
