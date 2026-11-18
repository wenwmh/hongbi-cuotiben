/* 错题目录与专题：只整理已有记录，不调用 AI。 */
(function(root){
'use strict';
const name=v=>typeof v==='string'?v.normalize('NFKC').trim().replace(/\s+/g,' '):'';
function source(m){
 const title=name(m.source),subject=name(m.subject);
 if(m.exam_id)return {key:'exam:'+m.exam_id,title:title||'未命名试卷',kind:'试卷'};
 if(m.batch_id)return {key:'batch:'+m.batch_id,title:title||'未命名作业',kind:'作业'};
 if(title)return {key:'source:'+JSON.stringify([subject,title]),title,kind:'作业 / 试卷'};
 return {key:'unfiled',title:'未整理',kind:'缺少来源'};
}
function archives(items){
 const groups=new Map();
 for(const m of items){const s=source(m);if(!groups.has(s.key))groups.set(s.key,{...s,items:[],updated_at:0,subjects:new Set(),students:new Set()});const g=groups.get(s.key);g.items.push(m);g.updated_at=Math.max(g.updated_at,Number(m.created_at)||0);if(m.subject)g.subjects.add(m.subject);if(m.student)g.students.add(m.student)}
 return [...groups.values()].sort((a,b)=>b.updated_at-a.updated_at||a.title.localeCompare(b.title,'zh'));
}
function inScope(m,scope){
 if(!scope||scope.kind==='home'||scope.kind==='all')return true;
 if(scope.kind==='source')return source(m).key===scope.id;
 if(scope.kind==='favorites')return m.book_favorite===true;
 if(scope.kind==='collection')return Array.isArray(m.book_collection_ids)&&m.book_collection_ids.includes(scope.id);
 return false;
}
function collectionName(value){const s=name(value);if(!s||s.length>50)throw Error('专题名称请填写 1～50 个字');return s}
function collectionIds(value){if(!Array.isArray(value)||value.length>100||value.some(v=>typeof v!=='string'||!/^[\w-]{1,64}$/.test(v)))throw Error('专题标识无效');return [...new Set(value)]}
const api={source,archives,inScope,collectionName,collectionIds};
if(typeof module!=='undefined'&&module.exports)module.exports=api;else root.BookLibrary=api;
})(typeof globalThis!=='undefined'?globalThis:this);
