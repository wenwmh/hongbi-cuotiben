'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
test('文件组件加载失败或超时后可手动重试，同一次并发读取只加载一次，不涉及 AI',async()=>{
 const scripts=[],timers=new Map();let timerId=0,removed=0;
 const c=vm.createContext({console,window:{pdfjsLib:{GlobalWorkerOptions:{}}},document:{addEventListener(){},createElement:()=>({remove(){removed++}}),head:{appendChild:s=>scripts.push(s)}},
  setTimeout(fn){const id=++timerId;timers.set(id,fn);return id},clearTimeout:id=>timers.delete(id)});
 vm.runInContext(fs.readFileSync(path.join(__dirname,'../public/js/files.js'),'utf8'),c);
 for(const name of ['ensurePdf','ensureMammoth','ensureHeic']){
  const n=scripts.length,first=vm.runInContext(name+'()',c);assert.equal(vm.runInContext(name+'()',c),first);assert.equal(scripts.length,n+1);
  scripts.at(-1).onerror();await assert.rejects(first,/组件未加载成功.*重试/);assert.equal(timers.size,0);
  const retry=vm.runInContext(name+'()',c);assert.equal(scripts.length,n+2);scripts.at(-1).onload();await retry;assert.equal(timers.size,0);
 }
 assert.equal(c.window.pdfjsLib.GlobalWorkerOptions.workerSrc,'/vendor/pdfjs/build/pdf.worker.min.js');
 const stalled=vm.runInContext('loadScript("/vendor/mammoth/mammoth.browser.min.js")',c);const onTimeout=[...timers.values()][0];onTimeout();
 await assert.rejects(stalled,/加载超时/);assert.equal(removed,4);assert.equal(timers.size,0);
});
