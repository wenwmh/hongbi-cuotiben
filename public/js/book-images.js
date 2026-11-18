/* 图片搜索：按题目区域识别一次，保存文字和可见图形线索，搜索本身不调用 AI。 */
(function(root){
"use strict";
const str=(v,n)=>typeof v==='string'?v.trim().slice(0,n):'';
const list=(v,n,len)=>[...new Set((Array.isArray(v)?v:[]).map(x=>str(x,len)).filter(Boolean))].slice(0,n);
function box(m){
 const b=m.box;
 return Array.isArray(b)&&b.length===4&&b.every(x=>typeof x==='number'&&Number.isFinite(x)&&x>=0&&x<=1)&&b[2]>b[0]&&b[3]>b[1]?b.slice():null;
}
function key(m){return m.image_id?JSON.stringify([1,String(m.image_id),box(m)]):''}
function cleanIndex(raw){
 if(raw===null)return null;
 if(!raw||raw.version!==1||raw.engine!=='macos-vision'||typeof raw.source_key!=='string'||!raw.source_key||raw.source_key.length>600)throw Error('图片搜索记录格式无效');
 return {version:1,engine:'macos-vision',source_key:raw.source_key,scope:raw.scope==='page'?'page':'question',text:str(raw.text,8000),description:str(raw.description,400),tags:list(raw.tags,16,32),uncertainties:list(raw.uncertainties,4,100),updated_at:Number.isFinite(raw.updated_at)?raw.updated_at:0};
}
function current(m){
 if(!m.image_search||m.image_search.source_key!==key(m))return null;
 try{return cleanIndex(m.image_search)}catch(e){return null}
}
function tasks(items,force=false){
 const groups=new Map();
 for(const m of items){const k=key(m);if(!k||!force&&current(m))continue;if(!groups.has(k))groups.set(k,{key:k,item:m,ids:[]});groups.get(k).ids.push(m.id)}
 return [...groups.values()];
}
const api={box,key,cleanIndex,current,tasks};
if(typeof module!=='undefined'&&module.exports)module.exports=api;else root.BookImages=api;
})(typeof globalThis!=='undefined'?globalThis:this);
