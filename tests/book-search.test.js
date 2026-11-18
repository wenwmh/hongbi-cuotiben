"use strict";
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const S=require('../public/js/book-search.js'),root=path.resolve(__dirname,'../public/js');
const query='要旋转的几何题，思路很妙';
const item={id:'rotate',no:'21(2)',source:'周练Ａ',subject:'数学',question:'如图，三角形 ABC 中，求证两条线段相等。',explanation:'将三角形绕点 A 旋转 60°，构造全等三角形。',knowledge_points:['几何','全等'],student:'示例学生'};
const hit={id:item.id,field:'explanation',evidence:'绕点 A 旋转 60°',reason:'解析通过旋转构造全等三角形。',relevance:'high'};
const response=()=>({interpretation:'查找用旋转构造的几何题',note:'思路很妙是主观偏好，供老师核对。',matches:[{...hit}]});
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve}};
const json=x=>JSON.parse(JSON.stringify(x));
function browser(){
 const nodes=new Map(),listeners={};
 const node=id=>{if(!nodes.has(id))nodes.set(id,{id:id.slice(1),innerHTML:'',value:'',addEventListener(n,f){if(id==='#bookBody')listeners[n]=f}});return nodes.get(id)};
 const c=vm.createContext({BookSearch:S,BookLibrary:require('../public/js/book-library.js'),BookImages:require('../public/js/book-images.js'),AbortController,console,setTimeout,clearTimeout,queueMicrotask,window:{},document:{querySelector:node,activeElement:null}});
 for(const n of ['core','book'])vm.runInContext(fs.readFileSync(path.join(root,n+'.js'),'utf8'),c);
 vm.runInContext(`me={id:'teacher',prefs:{}};providers=[{id:'existing',model:'mock'}];Store.loaded=true;
 function provFor(){return providers[0]?.id}function provById(id){return providers.find(p=>p.id===id)}function hasAI(){return !!providers.length}
 function hideAns(){return !!me.prefs.hideAnswers}function toast(s){globalThis.lastToast=s}
 function figOf(){return ''}function qWithFig(h){return h}function isGeoText(){return false}
 globalThis.realRenderBook=renderBook;renderBook=()=>{};`,c);
 c.testItems=[{...item},{id:'algebra',question:'解方程',subject:'数学',no:'1',explanation:'移项合并同类项'}];
 vm.runInContext('Store.mistakes=testItems;state.filters.q="要旋转的几何题，思路很妙";bookSearchReset(true);bookSearch.mode="ai";bookSearch.query=state.filters.q;',c);
 const source=fs.readFileSync(path.join(root,'app.js'),'utf8');
 vm.runInContext(source.slice(source.indexOf('const body=$("#bookBody");'),source.indexOf('$$(".overlay").forEach')),c);
 return {c,node,listeners,run:s=>vm.runInContext(s,c)};
}

test('关键词覆盖来源、题号、答案和全文，并支持全角及多个条件',()=>{
 const m={...item,correct_answer:'AB=CD',explanation:'略'.repeat(17000)+'旋转构造'};
 for(const q of ['周练A，第２１(２)题','示例学生 AB=CD','旋转构造'])assert.equal(S.keyword(m,q),true);
 assert.equal(S.keyword(m,'周练A 平移'),false);
 assert.notEqual(S.key(query,[m]),S.key(query,[{...m,explanation:m.explanation+'新解析'}]));
});

test('抽象描述核对解析末尾，拒收虚构题目与证据，不发送姓名和图片',async()=>{
 const m={...item,explanation:'普通推导。'.repeat(4000)+item.explanation};let calls=0;
 const result=await S.search({query,items:[m],ask:async(prompt,o)=>{
  calls++;assert.match(prompt,/旋转 60°/);assert.doesNotMatch(prompt,/示例学生/);assert.ok(prompt.length<6000);
  assert.equal(o.effort,0);assert.equal(o.images,undefined);
  return {...response(),matches:[{...hit,id:'invented'},{...hit,evidence:'不存在的解法'},hit,hit]};
 }});
 assert.equal(calls,1);assert.deepEqual(result.matches.map(x=>x.id),['rotate']);assert.match(result.note,/主观/);
 await assert.rejects(S.search({query,items:[item],ask:async()=>({matches:[{...hit,evidence:'捏造依据'}]})}),/原文依据/);
 assert.equal((await S.search({query,items:[item],ask:async()=>({matches:[]})})).matches.length,0);
});

test('大题库最多两次请求，全文召回后限制候选；取消或空范围不再请求',async()=>{
 const items=Array.from({length:70},(_,i)=>({...item,id:'q'+i,explanation:'略'.repeat(18000)+'绕点旋转构造'}));let calls=0;
 const r=await S.search({query,items,ask:async(prompt)=>{
  calls++;if(calls===1)return {concepts:[{label:'旋转',terms:['旋转','绕点']}],interpretation:'旋转几何'};
  const docs=JSON.parse(prompt.split('候选数据：')[1]);assert.equal(docs.length,24);assert.ok(prompt.length<40000);
  return {matches:[{...hit,id:docs[0].id,evidence:'绕点旋转构造'}]};
 }});
 assert.equal(calls,2);assert.equal(r.checked,24);assert.equal(r.total,70);
 const ctl=new AbortController();let n=0;
 await assert.rejects(S.search({query,items,signal:ctl.signal,ask:async()=>{n++;ctl.abort();return {concepts:[]}}}),/已停止/);assert.equal(n,1);
 await S.search({query,items:[],ask:()=>assert.fail('空范围不应调用')});
});

test('结果排序、导出、缓存及隐藏答案保持一致，范围和账号变化清除旧请求',async()=>{
 const b=browser(),{c,run}=b;let calls=0;c.aiJson=async()=>{calls++;return response()};
 await run('bookSearchStart()');assert.equal(calls,1);
 assert.deepEqual(json(run('filtered().map(m=>m.id)')),['rotate']);assert.deepEqual(json(run('exportItems("filtered").map(m=>m.id)')),['rotate']);
 run('realRenderBook()');assert.match(b.node('#bookBody').innerHTML,/解析通过旋转/);
 run('me.prefs.hideAnswers=true;realRenderBook()');assert.doesNotMatch(b.node('#bookBody').innerHTML,/绕点 A 旋转 60°|解析通过旋转|查找用旋转构造/);
 await run('bookSearchStart()');assert.equal(calls,1);
 run('state.filters.student="示例学生";bookSearchSync()');assert.equal(run('bookSearch.phase'),'idle');
 const gate=deferred();c.aiJson=()=>gate.promise;
 const pending=run('bookSearchStart()');run('me={id:"another",prefs:{}};bookSearchSync()');gate.resolve(response());await pending;
 assert.equal(run('bookSearch.phase'),'idle');assert.equal(run('bookSearch.cache.size'),0);
 c.largeItems=Array.from({length:100},(_,i)=>({id:'page-'+i,question:'示例题',verdict:'wrong'}));
 run('Store.mistakes=largeItems;bookViewReset();bookView.scope={kind:"all",id:""};bookSearch.mode="ai";state.filters.student="";realRenderBook()');
 assert.equal((b.node('#bookBody').innerHTML.match(/<article /g)||[]).length,40);
 assert.equal(run('exportItems("filtered").length'),100);
});

test('输入和中文输入法不会调用 AI；主动点击、停止、失败及迟到响应可恢复',async t=>{
 const b=browser(),{c,run,listeners,node}=b;t.after(()=>run('clearTimeout(searchT);bookSearchReset()'));
 let calls=0;const input=node('#fq');input.value=query;input.closest=()=>null;node('#faiq').value=query;
 c.aiJson=async()=>{calls++;return response()};
 listeners.compositionstart({target:input});listeners.input({target:input});assert.equal(run('searchT'),undefined);
 listeners.compositionend({target:input});listeners.keydown({target:input,key:'Enter',isComposing:false,preventDefault(){}});assert.equal(calls,0);
 const target=id=>({closest:s=>s==='#'+id?{}:null});
 await listeners.click({target:target('bookSearchGo')});await new Promise(r=>setImmediate(r));assert.equal(calls,1);assert.equal(run('bookSearch.phase'),'done');
 run('bookSearchReset(true);bookSearch.mode="ai";bookSearch.query=state.filters.q');const gate=deferred();c.aiJson=()=>gate.promise;
 const pending=run('bookSearchStart()');await listeners.click({target:target('bookSearchStop')});gate.resolve(response());await pending;assert.equal(run('bookSearch.phase'),'idle');
 c.aiJson=async()=>{throw Error('模拟网络失败')};await run('bookSearchStart()');assert.equal(run('bookSearch.phase'),'error');assert.match(run('bookSearchStatusHtml()'),/模拟网络失败/);
 c.aiJson=async()=>response();await run('bookSearchStart()');assert.equal(run('bookSearch.phase'),'done');
});
