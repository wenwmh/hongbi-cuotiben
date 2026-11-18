'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const L=require('../public/js/book-library.js'),root=path.resolve(__dirname,'..');
const json=x=>JSON.parse(JSON.stringify(x));
const examples=[{id:'item-one',exam_id:'paper-one',no:'21',source:'数学周练',subject:'数学',question:'题目一的完整题干',student_answer:'学生错误答案',correct_answer:'正确答案内容',explanation:'解析内容',verdict:'wrong',created_at:3,book_collection_ids:['topic-one']},{id:'item-two',exam_id:'paper-two',no:'22',source:'数学周练',question:'另一份同名试卷',created_at:2},{id:'unfiled',question:'没有来源的题',created_at:1}];
function browser(){
 const nodes=new Map();const node=s=>{if(!nodes.has(s))nodes.set(s,{innerHTML:'',textContent:'',hidden:true,scrollTop:0,focus(){},querySelectorAll(){return []}});return nodes.get(s)};
 const c=vm.createContext({console,setTimeout,clearTimeout,queueMicrotask,AbortController,BookLibrary:L,BookSearch:require('../public/js/book-search.js'),BookImages:require('../public/js/book-images.js'),document:{querySelector:node,getElementById:id=>node('#'+id),body:{classList:{add(){},remove(){}}},activeElement:null},window:{}});
 for(const f of ['core','book'])vm.runInContext(fs.readFileSync(path.join(root,'public/js',f+'.js'),'utf8'),c);
 c.items=json(examples);
 vm.runInContext(`me={id:'teacher',prefs:{}};Store.loaded=true;Store.mistakes=items;Store.collections=[{id:'topic-one',name:'旋转几何'}];function hasAI(){return false}function hideAns(){return !!me.prefs.hideAnswers}function provFor(){}function provById(){}function figOf(){return ''}function qWithFig(t){return t}function isGeoText(){return false}function figureSvg(){return ''}function render(){renderBook()}`,c);
 return {c,node,run:s=>vm.runInContext(s,c)};
}
test('来源目录按试卷标识区分同名卷，旧题按来源归档，缺少来源进入未整理；同题支持多个专题',()=>{
 const items=[...examples,{id:'legacy',source:'数学周练',subject:'数学',created_at:4},{id:'legacy-two',source:'数学周练',subject:'数学',created_at:5}];
 const groups=L.archives(items);assert.equal(groups.length,4);assert.equal(groups[0].items.length,2);assert.equal(groups.at(-1).key,'unfiled');
 const m={...examples[0],book_favorite:true,book_collection_ids:['topic-one','topic-two']};assert.ok(L.inScope(m,{kind:'favorites'}));for(const id of m.book_collection_ids)assert.ok(L.inScope(m,{kind:'collection',id}));
 assert.equal(L.inScope(m,{kind:'source',id:'exam:paper-two'}),false);assert.equal(L.collectionName('  旋转   几何 '),'旋转 几何');assert.throws(()=>L.collectionName(' '));
});
test('首页仅显示目录；预览隐藏答案，详情按需打开；范围搜索和导出一致，关闭详情保留范围',()=>{
 const b=browser();b.run('renderBook()');let html=b.node('#bookBody').innerHTML;assert.match(html,/我的专题|试卷与作业|数学周练|未整理/);assert.doesNotMatch(html,/学生错误答案|正确答案内容|题目一的完整题干/);
 b.run('bookNavigate("source","exam:paper-one")');html=b.node('#bookBody').innerHTML;assert.match(html,/题目一的完整题干/);assert.doesNotMatch(html,/学生错误答案|正确答案内容/);assert.equal(b.run('exportItems("filtered").length'),1);
 b.run('bookDetailOpen("item-one")');assert.match(b.node('#bookDetailBody').innerHTML,/学生错误答案|正确答案内容/);assert.equal(b.node('#bookDetailOverlay').hidden,false);
 b.run('bookDetailClose()');assert.equal(b.node('#bookDetailOverlay').hidden,true);assert.equal(b.run('bookView.scope.id'),'exam:paper-one');
 b.run('bookDetailOpen("item-one");me.prefs.hideAnswers=true;bookDetailRender()');assert.doesNotMatch(b.node('#bookDetailBody').innerHTML,/正确答案内容|解析内容/);
 b.run('bookNavigate("collection","topic-one")');assert.deepEqual(json(b.run('filtered().map(m=>m.id)')),['item-one']);b.run('bookNavigate("home");state.filters.q="另一份"');assert.deepEqual(json(b.run('filtered().map(m=>m.id)')),['item-two']);
});
test('专题保存、重命名、多重归类与删除保留题目；拒绝跨账号操作，失败时不部分修改',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hongbi-library-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const c=vm.createContext({require,__dirname:root,console,Buffer,URL,AbortController,fetch:()=>assert.fail('整理题目不应调用AI'),setTimeout,clearTimeout,setInterval:()=>({unref(){}}),process:{env:{DATA_DIR:dir,SECRET_KEY:'fake-test-key'},on(){}}});
 const src=fs.readFileSync(path.join(root,'server.js'),'utf8').split('const server = http.createServer')[0];
 vm.runInContext(src+`\nrequireUser=req=>({id:req.owner});readBody=async req=>req.body;save=()=>{globalThis.saved=JSON.stringify(db)};globalThis.libraryTest={routes,db};`,c);
 const {routes,db}=c.libraryTest;
 const call=(method,url,body={},owner='teacher',params={})=>routes.find(r=>r.method===method&&r.re.test(url)).fn({owner,body},{},params);
 db.mistakes.push({...examples[0],book_collection_ids:[],user_id:'teacher'},{id:'foreign-item',user_id:'other'});
 const a=(await call('POST','/api/book/collections',{name:'专题一'})).collection,b=(await call('POST','/api/book/collections',{name:'专题二'})).collection;
 const foreign=(await call('POST','/api/book/collections',{name:'专题一'},'other')).collection;
 assert.equal((await call('GET','/api/book/collections')).collections.length,2);
 await assert.rejects(call('PATCH','/api/book/organize',{ids:['item-one','foreign-item'],favorite:true}),/不存在/);assert.equal(db.mistakes[0].book_favorite,undefined);
 await assert.rejects(call('PATCH','/api/book/organize',{ids:['item-one'],add_collection:foreign.id}),/没有这个专题/);
 await call('PATCH','/api/book/organize',{ids:['item-one'],favorite:true,add_collection:a.id});await call('PATCH','/api/book/organize',{ids:['item-one'],add_collection:b.id});
 assert.equal(db.mistakes.length,2);assert.deepEqual(json(db.mistakes[0].book_collection_ids),[a.id,b.id]);
 await call('PATCH','/api/book/collections/'+a.id,{name:' 新专题 '},'teacher',{id:a.id});assert.equal(db.book_collections.find(x=>x.id===a.id).name,'新专题');
 await assert.rejects(call('DELETE','/api/book/collections/'+a.id,{},'other',{id:a.id}),/没有这个专题/);
 await call('DELETE','/api/book/collections/'+a.id,{},'teacher',{id:a.id});assert.equal(db.mistakes.length,2);assert.deepEqual(json(db.mistakes[0].book_collection_ids),[b.id]);
 const persisted=JSON.parse(c.saved);assert.equal(persisted.mistakes[0].book_favorite,true);assert.equal(persisted.book_collections.length,2);assert.equal(db.mistakes[1].book_collection_ids,undefined);
});
test('切换账号后，旧账号迟到的目录加载不会覆盖当前错题与专题',async()=>{
 const b=browser();let finish;b.c.loadGate=new Promise(resolve=>finish=resolve);
 b.run('api=async(method,url)=>{await loadGate;return url.endsWith("collections")?{collections:[{id:"old-topic"}]}:{mistakes:[{id:"old-item"}]}}');
 const pending=b.run('Store.init()');
 b.run('me={id:"new-teacher",prefs:{}};Store.mistakes=[{id:"new-item"}];Store.collections=[{id:"new-topic"}]');
 finish();await pending;
 assert.deepEqual(json(b.run('Store.mistakes.map(m=>m.id)')),['new-item']);assert.deepEqual(json(b.run('Store.collections.map(c=>c.id)')),['new-topic']);
});
