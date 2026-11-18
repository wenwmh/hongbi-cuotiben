'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'..'),M=require('../public/js/math-figure.js');
const plain=x=>JSON.parse(JSON.stringify(x));
function browser(){
  const nodes=new Map(),node=s=>{if(!nodes.has(s))nodes.set(s,{innerHTML:'',textContent:'',scrollTop:0,querySelectorAll:()=>[]});return nodes.get(s)};
  const c=vm.createContext({console,setTimeout,clearTimeout,AbortController,window:{},document:{querySelector:node,addEventListener(){}},fetch:()=>assert.fail('配图测试不能请求网络'),BookLibrary:require('../public/js/book-library.js'),BookSearch:require('../public/js/book-search.js'),BookImages:require('../public/js/book-images.js')});
  for(const f of ['core','math-figure','grade','book'])vm.runInContext(fs.readFileSync(path.join(root,'public/js',f+'.js'),'utf8'),c);
  const run=s=>vm.runInContext(s,c);
  run('me={id:"teacher",prefs:{}};function hasAI(){return true}function hideAns(){return false}function render(){}function provFor(){return "existing-provider"}function provById(){return {vision:false}}');
  return {c,node,run};
}
const plot=(label,b=0)=>({axes:{x_min:-3,x_max:5,y_min:-6,y_max:4},plots:[{type:'linear',a:1,b,label}]});
test('旧几何图继续可用，曲线不强制带点；只接受数值系数且转义模型文字',()=>{
  const b=browser();b.c.legacy={points:{A:[0,3],B:[0,0],C:[4,0]},segments:[['A','B'],['B','C'],['A','C']],right_angles:[['A','B','C']]};
  assert.match(b.run('figureSvg(legacy)'),/viewBox="0 0 260 210"/);assert.match(b.run('figureSvg(legacy)'),/class="ra"/);
  assert.match(b.run('figureSvg({...legacy,note:"示意图；取AB=3"})'),/示意图；取AB=3/);
  b.c.figure={...plot('<script>alert(1)</script>'),note:'<img onerror=bad>'};
  const svg=b.run('figureSvg(figure)');assert.match(svg,/<path/);assert.doesNotMatch(svg,/<script|<img/);assert.match(svg,/&lt;script&gt;/);
  for(const p of [{type:'expression',expression:'globalThis.bad=true'},{type:'linear',a:'process.exit()',b:0},{type:'quadratic',a:Infinity,b:0,c:1},{type:'reciprocal',k:0}])assert.equal(M.fields({plots:[p]}).plots.length,0);
  assert.equal(b.run('cleanFigure({plots:[{type:"expression",expression:"1"}]})'),null);
  assert.equal(b.run('cleanFigure({...legacy,plots:[{type:"expression",expression:"1"}]})'),null);
  assert.match(b.run('figOf("/api/images/sample",1,[.1,.1,.6,.6],null)'),/figcrop/);
});
test('函数取值、等比例坐标和反比例渐近线断开；曲线坐标始终落在视窗',()=>{
  assert.equal(M.value({type:'quadratic',a:1,b:-2,c:-3},1),-4);
  assert.equal(M.value({type:'linear',a:1,b:-5.1},2),-3.0999999999999996);
  const v={x_min:-3,x_max:5,y_min:-6,y_max:6},p={type:'reciprocal',k:-4},branches=M.paths(p,v);
  assert.equal(branches.length,2);
  for(const line of branches){const sign=Math.sign(line[0][0]);for(const [x,y] of line){assert.equal(Math.sign(x),sign);assert.ok(Number.isFinite(y)&&y>=v.y_min-1e-8&&y<=v.y_max+1e-8)}}
  // 代表截图第 24(3) 题的一组合法示意参数，验证 P 在 Q 之间和竖线端点。
  const t=-5.1,px=[(3-Math.sqrt(21+4*t))/2,(3+Math.sqrt(21+4*t))/2],qx=[(-t-Math.sqrt(t*t-16))/2,(-t+Math.sqrt(t*t-16))/2];
  assert.ok(qx[0]<px[0]&&px[1]<qx[1]);for(const x of px){assert.ok(Math.abs(x*x-2*x-3-(x+t))<1e-10);assert.ok(Number.isFinite(M.value(p,x)))}
  const b=browser();b.c.fig={axes:{x_min:-2,x_max:2,y_min:-2,y_max:2},points:{A:[0,0],B:[1,0],C:[0,1]}};
  const svg=b.run('figureSvg(fig)'),centers=[...svg.matchAll(/<circle cx="([\d.]+)" cy="([\d.]+)" r="2.4"/g)].map(m=>[+m[1],+m[2]]);
  assert.equal(centers[1][0]-centers[0][0],centers[0][1]-centers[2][1]);
});
test('使用现有接口仅保存当前小问，失败保留旧图，提示不包含学生答案',async()=>{
  const b=browser();b.c.aiFigure=plot('saved');
  b.run('Store.mistakes=[{id:"one",group_id:"group",stem:"共用已知条件",question:"当前小问的抛物线",student_answer:"错误作答不可参考"},{id:"two",group_id:"group",figure:{keep:true}}];globalThis.updates=[];Store.update=async(id,patch)=>{updates.push(id);Object.assign(Store.mistakes.find(x=>x.id===id),patch)};aiJson=async(prompt,options)=>{globalThis.sent={prompt,options};return {figure:aiFigure}}');
  await b.run('drawFigureFor(Store.mistakes[0])');
  assert.deepEqual(plain(b.run('updates')),['one']);assert.deepEqual(plain(b.run('Store.mistakes[1].figure')),{keep:true});
  assert.match(b.c.sent.prompt,/共用已知条件/);assert.doesNotMatch(b.c.sent.prompt,/错误作答不可参考/);assert.equal(b.c.sent.options.provider,'existing-provider');
  const saved=plain(b.run('Store.mistakes[0].figure'));b.run('aiJson=async()=>({figure:null})');
  await assert.rejects(b.run('drawFigureFor(Store.mistakes[0])'));assert.deepEqual(plain(b.run('Store.mistakes[0].figure')),saved);
});
test('各小问都有配图按钮，网页与导出保留不同图，旧共享图导出仅一次；导出不调用AI',async()=>{
  const b=browser();b.c.items=[{id:'one',no:'24(2)',group_id:'group',group_no:'24',stem:'共用题干抛物线',question:'当前小问一',figure:plot('first-curve')},{id:'two',no:'24(3)',group_id:'group',group_no:'24',stem:'共用题干抛物线',question:'当前小问二',figure:plot('second-curve',1)}];
  b.run('Store.mistakes=items;bookView.detailId="one";aiJson=async()=>{throw Error("导出不能调用AI")};bookDetailRender()');
  let html=b.node('#bookDetailBody').innerHTML;assert.equal((html.match(/data-act="fig"/g)||[]).length,2);assert.match(html,/first-curve/);assert.match(html,/second-curve/);
  html=await b.run('buildHtml(items,{ans:"end",img:false,orig:false,sim:false})');assert.equal((html.match(/<svg /g)||[]).length,2);assert.equal((html.match(/共用题干抛物线/g)||[]).length,1);assert.match(html,/first-curve/);assert.match(html,/second-curve/);
  b.run('items[1].figure=items[0].figure');html=await b.run('buildHtml(items,{ans:"none",img:false,orig:false,sim:false})');assert.equal((html.match(/<svg /g)||[]).length,1);
});
