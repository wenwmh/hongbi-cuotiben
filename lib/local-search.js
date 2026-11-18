"use strict";
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),{execFile}=require('node:child_process');
const source=path.join(__dirname,'../native/local-search.swift');
const available=process.platform==='darwin';
let compilation=null,tail=Promise.resolve();
function execute(file,args,options={}){
 return new Promise((resolve,reject)=>execFile(file,args,{timeout:60000,maxBuffer:1024*1024,...options},(error,stdout)=>{
  if(error){reject(Object.assign(Error(options.signal?.aborted?'本机图片识别已暂停':'本机图片识别未完成，请检查原图后重试'),{code:options.signal?.aborted?'cancelled':'local_search'}));return}resolve(stdout);
 }));
}
async function binary(cacheDir){
 const hash=crypto.createHash('sha256').update(fs.readFileSync(source)).update(process.arch).digest('hex').slice(0,16);
 const target=path.join(cacheDir,'vision-'+hash);
 if(fs.existsSync(target))return target;
 if(!compilation)compilation=(async()=>{
  fs.mkdirSync(cacheDir,{recursive:true});
  const temp=target+'.'+process.pid+'.tmp';
  try{
   // 有些 Mac 同时装了多个 SDK；优先使用与当前系统同代的版本，避免预览版 SDK 与编译器不匹配。
   const sdk=(await execute('/usr/bin/xcrun',['--show-sdk-path'])).trim();
   const major=(await execute('/usr/bin/sw_vers',['-productVersion'])).trim().split('.')[0];
   const root=path.dirname(sdk),all=fs.readdirSync(root).filter(n=>/^MacOSX\d+(?:\.\d+)?\.sdk$/.test(n));
   const candidates=[...new Set([...all.filter(n=>n.startsWith('MacOSX'+major+'.')).map(n=>path.join(root,n)),sdk,...all.map(n=>path.join(root,n))].map(p=>fs.realpathSync(p)))];
   let compiled=false;
   for(const candidate of candidates){
    try{await execute('/usr/bin/xcrun',['swiftc','-sdk',candidate,'-O','-module-cache-path',path.join(cacheDir,'modules'),source,'-o',temp],{timeout:120000});compiled=true;break}catch(e){}
   }
   if(!compiled)throw Error('compile');
   fs.renameSync(temp,target);return target;
  }
  catch(e){try{fs.unlinkSync(temp)}catch(_){}throw Error('本机识别组件尚未就绪，请确认 Mac 已安装命令行开发工具；普通文字搜索仍可使用。')}
 })().finally(()=>{compilation=null});
 return compilation;
}
function recognize({file,box,cacheDir,signal}){
 if(!available)return Promise.reject(Error('图片本机识别目前支持 Mac；普通文字搜索仍可使用。'));
 const work=tail.then(async()=>{
  if(signal?.aborted)throw {code:'cancelled'};
  const executable=await binary(cacheDir);
  if(signal?.aborted)throw {code:'cancelled'};
  const raw=await execute(executable,[file,...(box?[box.join(',')]:[])],{signal});
  const result=JSON.parse(raw);if(result.error)throw Error('原图无法识别，请换清晰图片后重试');return result;
 });
 tail=work.catch(()=>{});return work;
}
module.exports={available,recognize};
