"use strict";
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),vm=require('node:vm');
const B=require('../public/js/book-images.js'),S=require('../public/js/book-search.js'),root=path.resolve(__dirname,'..');
const item={id:'question-one',image_id:'image-one',box:[0,0,.5,1],question:'求证线段相等',no:'21'};
const record=m=>({version:1,engine:'macos-vision',source_key:B.key(m),scope:'question',text:'旋转60度，连接两个顶点',description:'本机检测到三角形',tags:['三角形'],updated_at:1});
const json=x=>JSON.parse(JSON.stringify(x));
const defer=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve}};

test('普通搜索使用已保存的本机图片文字和图形；原图改变后失效，更新索引后可查',()=>{
 const m={...item,image_search:record(item)},index=S.createIndex([m]);
 assert.equal(index.filter([m],'三角形 旋转').length,1);assert.equal(index.filter([m],'圆').length,0);
 assert.equal(B.tasks([m]).length,0);assert.equal(B.tasks([item,{...item,id:'duplicate',no:'22'}]).length,1);
 const changed={...m,image_id:'another-image'};assert.equal(B.current(changed),null);
 index.upsert(changed);assert.equal(index.filter([changed],'旋转').length,0);
 changed.image_search={...record(changed),text:'圆的面积',tags:['圆']};index.upsert(changed);assert.equal(index.filter([changed],'圆').length,1);
 assert.throws(()=>B.cleanIndex({...record(item),engine:'remote-ai'}),/格式/);
 assert.deepEqual(B.cleanIndex({...record(item),tags:['三角形','三角形',{},'圆']}).tags,['三角形','圆']);
});

test('本机识图路由隔离账号、复用相同图片区域并保存结果；不连接 AI',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hongbi-local-search-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const c=vm.createContext({require,__dirname:root,console,Buffer,URL,AbortController,fetch:()=>assert.fail('本机搜索不得联网调用AI'),setTimeout,clearTimeout,setInterval:()=>({unref(){}}),process:{version:process.version,env:{DATA_DIR:dir,SECRET_KEY:'fake-local-search-key'},on(){}}});
 const source=fs.readFileSync(path.join(root,'server.js'),'utf8').split('const server = http.createServer')[0];
 vm.runInContext(source+'\nglobalThis.localTest={routes,db,native:NativeSearch};requireUser=req=>({id:req.owner});save=()=>{};',c);
 const {routes,db,native}=c.localTest,old=native.recognize,available=native.available;t.after(()=>{native.recognize=old;native.available=available});native.available=true;
 const gate=defer();let calls=0;native.recognize=async()=>{calls++;await gate.promise;return {text:'旋转60度',tags:['三角形']}};
 db.mistakes.push({...item,user_id:'teacher'},{...item,id:'duplicate',no:'22',user_id:'teacher'},{...item,id:'foreign',user_id:'other'});
 db.images[item.image_id]={user_id:'teacher',ext:'.png'};
 const route=routes.find(r=>r.method==='POST'&&r.re.test('/api/mistakes/question-one/local-search'));
 const response={on(){},writableEnded:false};
 await assert.rejects(route.fn({owner:'other'},response,{id:item.id}),/没有这道题/);
 const a=route.fn({owner:'teacher'},response,{id:item.id}),b=route.fn({owner:'teacher'},response,{id:'duplicate'});assert.equal(calls,1);gate.resolve();
 const [one,two]=await Promise.all([a,b]);assert.equal(one.image_search.source_key,two.image_search.source_key);assert.equal(calls,1);
 assert.ok(db.mistakes[1].image_search);assert.equal(db.mistakes[2].image_search,undefined);
 await route.fn({owner:'teacher'},response,{id:item.id});assert.equal(calls,1);
});

test('普通搜索和 AI 搜索是独立入口，普通搜索不调用 AI；图片迟到结果不进入新账号',async()=>{
 const nodes=new Map(),events={};const node=s=>{if(!nodes.has(s))nodes.set(s,{value:'',focus(){},id:s.slice(1),addEventListener(n,fn){if(s==='#bookBody')events[n]=fn}});return nodes.get(s)};
 const c=vm.createContext({BookImages:B,BookSearch:S,BookLibrary:require('../public/js/book-library.js'),AbortController,queueMicrotask,console,setTimeout,clearTimeout,document:{querySelector:node},window:{}});
 for(const n of ['core','book'])vm.runInContext(fs.readFileSync(path.join(root,'public/js',n+'.js'),'utf8'),c);
 vm.runInContext('me={id:"teacher"};Store.loaded=true;renderBook=()=>{};bookSearchReset(true);bookLocalReset();',c);c.items=[{...item,image_search:record(item)}];vm.runInContext('Store.mistakes=items;state.filters.q="三角形";',c);
 let ai=0;c.aiJson=()=>{ai++;throw Error('不应调用')};assert.equal(vm.runInContext('filtered().length',c),1);assert.equal(ai,0);
 const source=fs.readFileSync(path.join(root,'public/js/app.js'),'utf8');vm.runInContext(source.slice(source.indexOf('const body=$("#bookBody");'),source.indexOf('$$(".overlay").forEach')),c);
 const target=id=>({closest:s=>s==='#'+id?{}:null});
 await events.click({target:target('bookModeAI')});assert.equal(vm.runInContext('bookSearch.mode',c),'ai');assert.equal(ai,0);
 await events.click({target:target('bookModeLocal')});assert.equal(vm.runInContext('bookSearch.mode',c),'local');assert.equal(vm.runInContext('state.filters.q',c),'三角形');assert.equal(ai,0);
 const gate=defer();c.fetch=()=>gate.promise;vm.runInContext('delete Store.mistakes[0].image_search;bookLocal.available=true;',c);
 const pending=vm.runInContext('bookLocalStart()',c);
 await events.click({target:target('bookModeAI')});assert.equal(vm.runInContext('bookLocal.controller',c),null);
 vm.runInContext('me={id:"new-teacher"};bookLocalReset()',c);
 gate.resolve({ok:true,json:async()=>({image_search:record(item)})});await pending;
 assert.equal(vm.runInContext('Store.mistakes[0].image_search',c),undefined);assert.equal(ai,0);
});
