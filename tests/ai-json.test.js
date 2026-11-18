'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
function parser(){
 const c=vm.createContext({window:{addEventListener(){}},document:{addEventListener(){},querySelector:()=>({addEventListener(){}})},URL,TextDecoder,AbortController,setTimeout,clearTimeout,Response,console});
 for(const name of ['core','ai'])vm.runInContext(fs.readFileSync(path.join(__dirname,'../public/js',name+'.js'),'utf8'),c);
 return text=>{c.input=text;return JSON.parse(JSON.stringify(vm.runInContext('parseJsonLoose(input)',c)))};
}
test('数学返回中的字符串换行、制表符和末尾多余逗号可本地解析，保留公式与文本',()=>{
 const parse=parser(),raw=String.raw`{"questions":[{"no":"22(2)","correct_answer":"$\frac{2}{5}$","explanation":"第一行
第二行	继续","labels":["a", "b",],},]}`;
 const result=parse(raw);assert.equal(result.questions[0].correct_answer,'$\\frac{2}{5}$');assert.equal(result.questions[0].explanation,'第一行\n第二行\t继续');assert.deepEqual(result.questions[0].labels,['a','b']);
 assert.deepEqual(parse('```json\n'+raw+'\n```'),result);
});
test('合法JSON及字符串内的括号逗号引号反斜杠原样保留，不补齐截断或猜测答案',()=>{
 const parse=parser(),value={text:'字符串里的 ,}、,] 和 "引号"\n下一行',path:'a\\b',formula:'$\\sqrt{3}$',list:[1,{value:null}]};
 assert.deepEqual(parse(JSON.stringify(value)),value);
 for(const raw of ['{"questions":[{"no":"22(2)","verdict":"blank"}', '{"questions":[{"correct_answer":"未结束', '{"score":,"verdict":"blank"}', '{"verdict":"correct"}{"verdict":"wrong"}', '{"x":undefined}'])assert.throws(()=>parse(raw),e=>e.code==='invalid_json');
});
