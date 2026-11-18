'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'..'),src=f=>fs.readFileSync(path.join(root,'public',f),'utf8');
const plain=x=>JSON.parse(JSON.stringify(x));
function browser(){
  const nodes=new Map(),listeners=new Map(),boxes=[];
  const node=s=>{if(!nodes.has(s))nodes.set(s,{id:s.startsWith('#')?s.slice(1):'',innerHTML:'',textContent:'',scrollTop:0,dataset:{},focus(){},scrollIntoView(){},querySelectorAll:()=>[]});return nodes.get(s)};
  const c=vm.createContext({console,setTimeout,clearTimeout,queueMicrotask,AbortController,ACCEPT:'image/*,.pdf,.docx,.txt',CSS:{escape:s=>s},window:{scrollTo(){}},location:{hash:''},history:{replaceState(a,b,hash){c.location.hash=hash}},document:{activeElement:null,querySelector:node,querySelectorAll:s=>s==='[data-book-correction]'?boxes:[],getElementById:id=>node('#'+id),addEventListener(type,fn){if(!listeners.has(type))listeners.set(type,[]);listeners.get(type).push(fn)}},BookLibrary:require('../public/js/book-library.js'),BookSearch:require('../public/js/book-search.js'),BookImages:require('../public/js/book-images.js'),fetch:()=>assert.fail('订正界面测试不能调用真实服务')});
  const run=s=>vm.runInContext(s,c);
  for(const f of ['core','book','fix'])run(src('js/'+f+'.js'));
  run('me={id:"teacher",prefs:{}};Store.loaded=true;Store.mistakes=[{id:"one",group_id:"group",group_no:"24",no:"24(2)",stem:"共用题干",question:"第一小问",hint:"先看已知条件",student_answer:"旧作答",correct_answer:"答案一",explanation:"解析一"},{id:"two",group_id:"group",no:"24(3)",stem:"共用题干",question:"第二小问",correct_answer:"答案二"}];bookView.owner=me.id;bookView.detailId="one";globalThis.calls=[];globalThis.messages=[];function toast(s){messages.push(s)}function errText(e){return e.message}function hasAI(){return true}function provFor(){return "existing"}function provById(){return {vision:true}}function figOf(){return ""}function qWithFig(t){return t}function isGeoText(){return false}function figureSvg(){return ""}function thumbsHtml(files){return files.map(f=>esc(f.name)).join(",")}function render(){bookDetailRender()}Store.update=async(id,patch)=>{calls.push({id,patch});Object.assign(Store.mistakes.find(m=>m.id===id),patch);render()};');
  const app=src('js/app.js');run(app.slice(app.indexOf('async function bookClick('),app.indexOf('body.addEventListener("click",bookClick)')));
  for(const id of ['one','two']){const box=node('correction-'+id);box.dataset.bookCorrection=id;boxes.push(box)}
  const click=(id,act)=>Promise.all((listeners.get('click')||[]).map(fn=>fn({target:{closest:s=>s==='[data-fx]'?{dataset:{fx:act},closest:()=>({dataset:{id}})}:null}})));
  const toggle=id=>c.bookClick({target:{closest:s=>s==='[data-act]'?{dataset:{act:'fix'},closest:()=>({dataset:{id}})}:null}});
  return {c,node,boxes,run,click,toggle};
}
test('订正入口位于每个小问的操作栏，原地展开；答案可控制，收起和换题保留各自草稿',async()=>{
  const b=browser();b.run('bookDetailRender()');let html=b.node('#bookDetailBody').innerHTML;
  assert.equal((html.match(/data-act="fix"/g)||[]).length,2);assert.doesNotMatch(html,/<textarea/);
  await b.toggle('one');html=b.node('#bookDetailBody').innerHTML;assert.match(html,/data-book-fix-toggle="one" aria-expanded="true"/);assert.match(html,/<textarea id="fx-one"/);assert.doesNotMatch(html,/<textarea id="fx-two"|答案一|解析一/);assert.match(html,/答案二/);
  b.run('fixOf("one").attempt="我的订正草稿"');await b.click('one','ans');assert.match(b.node('#bookDetailBody').innerHTML,/答案一|解析一/);
  await b.click('one','close');await b.toggle('two');b.run('fixOf("two").attempt="第二份草稿"');await b.toggle('one');
  assert.equal(b.run('fixOf("one").attempt'),'我的订正草稿');assert.equal(b.run('fixOf("two").attempt'),'第二份草稿');
  b.run('me.prefs.hideAnswers=true');await b.click('one','ans');html=b.node('#bookDetailBody').innerHTML;assert.doesNotMatch(html,/答案一|答案二|解析一|data-fx="ans"/);
});
test('文字与上传沿用订正流程；只点AI判断才请求，忙时不重复提交，反馈保留在本题',async()=>{
  const b=browser();await b.toggle('one');await b.click('one','check');assert.match(b.c.messages.at(-1),/先写下/);
  b.run('readInto=async(file,entry)=>{entry.kind="image";entry.pages=[{blob:"synthetic-image"}]};aiJson=async(prompt,options)=>{globalThis.sent={prompt,options};return {ok:true,feedback:"关键步骤正确"}}');
  await b.run('addFixFiles("one",[{name:"手写订正.png"}])');assert.match(b.boxes[0].innerHTML,/手写订正.png/);
  await b.click('one','check');assert.equal(b.c.sent.options.provider,'existing');assert.deepEqual(plain(b.c.sent.options.images),['synthetic-image']);assert.match(b.boxes[0].innerHTML,/关键步骤正确/);assert.equal(b.run('fixOf("two").fb'),null);
  assert.equal(b.run('Store.mistakes[0].mastered'),undefined);await b.click('one','master');assert.equal(b.run('Store.mistakes[0].mastered'),true);
  let finish;b.c.gate=new Promise(resolve=>finish=resolve);b.run('globalThis.aiCalls=0;aiJson=async()=>{aiCalls++;await gate;return {ok:false,feedback:"再检查条件"}}');
  const pending=b.click('one','check');await b.click('one','check');assert.equal(b.run('aiCalls'),1);finish();await pending;assert.equal(b.run('fixOf("one").busy'),false);
});
test('切换账号不带入旧草稿，迟到的判断与提示不覆盖新账号；失败保留输入和附件',async()=>{
  const b=browser();await b.toggle('one');b.run('fixOf("one").attempt="保留的作答";aiJson=async()=>{throw Error("暂时失败")}');await b.click('one','check');assert.equal(b.run('fixOf("one").attempt'),'保留的作答');assert.equal(b.run('fixOf("one").busy'),false);
  let finish;b.c.gate=new Promise(resolve=>finish=resolve);b.run('aiJson=async()=>{await gate;return {ok:true,feedback:"旧账号反馈",hint:"旧账号提示"}}');
  const check=b.click('one','check'),hint=b.run('genHint(Store.mistakes[0])');
  b.run('me={id:"new-teacher",prefs:{}};fixReset();Store.mistakes=[{id:"one",question:"新账号题目"}];fixOf("one").attempt="新账号草稿"');finish();await check;await hint;
  assert.equal(b.run('fixOf("one").attempt'),'新账号草稿');assert.equal(b.run('fixOf("one").fb'),null);assert.equal(b.run('Store.mistakes[0].hint'),undefined);assert.equal(b.c.calls.length,0);
});
test('顶部不再单列订正页，旧订正链接进入错题本，设置说明与新入口一致',()=>{
  const b=browser(),html=src('index.html'),app=src('js/app.js');assert.doesNotMatch(html,/tab-fix|view-fix|订正页/);assert.match(html,/错题详情点击“订正”/);
  b.run(app.slice(app.indexOf('function go('),app.indexOf('/* ---------------- events')));b.run('render=()=>{};go("fix")');assert.equal(b.run('state.view'),'book');assert.equal(b.c.location.hash,'#book');
});
