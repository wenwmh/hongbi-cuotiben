import { createCipheriv, createDecipheriv, randomBytes, scrypt, timingSafeEqual, createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { Agent, request } from 'undici';
import ipaddr from 'ipaddr.js';
import type { Dispatch } from './outbound.js';
const derive=(pass:string,salt:Buffer)=>new Promise<Buffer>((ok,no)=>scrypt(pass,salt,64,(e,b)=>e?no(e):ok(b)));
export async function hashPassword(pass:string){const salt=randomBytes(16);return salt.toString('hex')+':'+(await derive(pass,salt)).toString('hex');}
export async function verifyPassword(pass:string,hash:string){if(!/^[\da-f]{32}:[\da-f]{128}$/.test(hash)) return false;const [s,h]=hash.split(':');return timingSafeEqual(await derive(pass,Buffer.from(s,'hex')),Buffer.from(h,'hex'));}
export const newSessionToken=()=>randomBytes(32).toString('base64url');
export const sessionId=(token:string)=>createHash('sha256').update(token).digest('hex');
export class SecretBox {
  private readonly key:Buffer;
  constructor(hex:string){if(!/^[a-f0-9]{64}$/i.test(hex)) throw new Error('KEY_ENCRYPTION_KEY must be 32 bytes in hex');this.key=Buffer.from(hex,'hex');}
  seal(value:string,context:string){const iv=randomBytes(12), c=createCipheriv('aes-256-gcm',this.key,iv);c.setAAD(Buffer.from(context));const out=Buffer.concat([c.update(value,'utf8'),c.final()]);return Buffer.concat([iv,c.getAuthTag(),out]).toString('base64url');}
  open(value:string,context:string){const b=Buffer.from(value,'base64url');const d=createDecipheriv('aes-256-gcm',this.key,b.subarray(0,12));d.setAAD(Buffer.from(context));d.setAuthTag(b.subarray(12,28));return Buffer.concat([d.update(b.subarray(28)),d.final()]).toString('utf8');}
}
export class LoginLimiter {
  private readonly buckets=new Map<string,{count:number,until:number}>();
  constructor(private readonly max=8,private readonly windowMs=60000){}
  take(key:string,now=Date.now()){
    if(this.buckets.size>=10000&&!this.buckets.has(key)){for(const [k,v] of this.buckets) if(v.until<=now) this.buckets.delete(k);if(this.buckets.size>=10000) return false;}
    const b=this.buckets.get(key);if(!b||b.until<=now){this.buckets.set(key,{count:1,until:now+this.windowMs});return true;}return b.count++<this.max;
  }
}
const host=(url:URL)=>url.hostname.replace(/^\[|\]$/g,'').toLowerCase();
async function boundedLookup(hostname:string){
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{return await Promise.race([lookup(hostname,{all:true}),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('模型地址解析超时')),5000);})]);}
  finally{clearTimeout(timer);}
}
function publicIp(ip:string){try{const a=ipaddr.process(ip);return a.range()==='unicast'&&(a.kind()==='ipv4'||a.match(ipaddr.parse('2000::'),3));}catch{return false;}}
export async function checkProviderUrl(raw:string,admin=false) {
  let u:URL;try{u=new URL(raw);}catch{throw new Error('无效的模型地址');}
  if(!(admin?['https:','http:']:['https:']).includes(u.protocol)||u.username||u.password||u.search||u.hash) throw new Error('模型地址协议或格式不安全');
  const h=host(u);
  if(!admin&&(h==='localhost'||h.endsWith('.localhost')||h.endsWith('.local')||(!h.includes('.')&&!ipaddr.isValid(h)))) throw new Error('禁止访问内网模型地址');
  const records=ipaddr.isValid(h)?[{address:h,family:ipaddr.parse(h).kind()==='ipv4'?4:6}]:await boundedLookup(h);
  if(!records.length||records.some(r=>{
    const range=ipaddr.process(r.address).range();
    return ['linkLocal','multicast','unspecified','broadcast','carrierGradeNat'].includes(range)||!admin&&!publicIp(r.address);
  })) throw new Error('禁止访问非公网模型地址');
  return {url:u,records};
}
function headerRetryAfter(headers:unknown):string|undefined{
  if(!headers)return undefined;
  if(Array.isArray(headers)){
    for(let i=0;i+1<headers.length;i+=2)if(String(headers[i]).toLowerCase()==='retry-after')return String(headers[i+1]);
    return undefined;
  }
  if(typeof headers==='object'){
    for(const [k,v] of Object.entries(headers as Record<string,unknown>))if(k.toLowerCase()==='retry-after')return Array.isArray(v)?String(v[0]??''):typeof v==='string'?v:undefined;
  }
  return undefined;
}
function pinnedAgent(records: Awaited<ReturnType<typeof checkProviderUrl>>['records'], onRateLimitHeader?:(ms:number)=>void) {
  const raw=new Agent({connect:{lookup:(_h,opt,cb)=>{if(opt.all) cb(null,records);else cb(null,records[0].address,records[0].family);}}});
  if(!onRateLimitHeader)return {dispatcher:raw,destroy:()=>raw.destroy()};
  const dispatcher=raw.compose(dispatch=>(opts,handler)=>{
    const h=handler as {onResponseStart?:(...args:unknown[])=>unknown;onHeaders?:(...args:unknown[])=>unknown};
    let notified=false;
    const notify=(statusCode:unknown,headers:unknown)=>{if(!notified&&statusCode===429){notified=true;onRateLimitHeader(retryDelay(headerRetryAfter(headers)));}};
    if(typeof h.onResponseStart==='function'){
      const orig=h.onResponseStart.bind(handler);
      h.onResponseStart=(controller:unknown,statusCode:unknown,headers:unknown,statusMessage:unknown)=>{notify(statusCode,headers);return orig(controller,statusCode,headers,statusMessage);};
    }
    if(typeof h.onHeaders==='function'){
      const orig=h.onHeaders.bind(handler);
      h.onHeaders=(statusCode:unknown,rawHeaders:unknown,resume:unknown,statusText:unknown)=>{notify(statusCode,rawHeaders);return orig(statusCode,rawHeaders,resume,statusText);};
    }
    return dispatch(opts,handler);
  });
  return {dispatcher,destroy:()=>raw.destroy()};
}
export async function providerTransport(base:string,admin:boolean,onRateLimitHeader?:(ms:number)=>void) {
  let activeHint=onRateLimitHeader;
  const {url,records}=await checkProviderUrl(base,admin),agent=pinnedAgent(records,ms=>{activeHint?.(ms);});
  const guarded=(input:Parameters<typeof fetch>[0],init?:RequestInit,dispatch?:Dispatch)=>{
    const next=new URL(input instanceof Request?input.url:input);
    if(next.origin!==url.origin||next.username||next.password) throw new Error('Unexpected provider origin');
    if(dispatch?.onRateLimitHeader)activeHint=dispatch.onRateLimitHeader;
    const options={...init,dispatcher:agent.dispatcher,redirect:'error' as const};
    const send=()=>fetch(input,options);return dispatch?dispatch(send,init?.signal??undefined):send();
  };
  return {fetch:guarded,close:()=>agent.destroy()};
}
// DNS is pinned at connection time. Redirects are never followed and the original TLS hostname is retained.
export function retryDelay(value?:string){
  const raw=value?.trim();if(!raw)return 15000;
  const ms=/^\d+(?:\.\d+)?$/.test(raw)?Number(raw)*1000:Date.parse(raw)-Date.now();
  return Number.isFinite(ms)?Math.max(1,Math.min(Number.MAX_SAFE_INTEGER-Date.now(),Math.ceil(ms))):15000;
}
export async function providerJSON(base:string,suffix:string,options:{admin:boolean; headers:Record<string,string>; body?:unknown; signal?:AbortSignal; dispatch?:Dispatch; settleInFlight?:boolean; onRateLimit?:(ms:number)=>Promise<void>|void; onRateLimitHeader?:(ms:number)=>void}) {
  const {url,records}=await checkProviderUrl(base,options.admin);
  url.pathname=url.pathname.replace(/\/$/,'')+'/'+suffix;
  const body=options.body===undefined?undefined:JSON.stringify(options.body);
  const agent=pinnedAgent(records,options.onRateLimitHeader??options.dispatch?.onRateLimitHeader);
  const timed=AbortSignal.timeout(45000), signal=options.signal?AbortSignal.any([timed,options.signal]):timed;
  try {
    // Use the question signal until handoff; a paid JSON response can then
    // settle under its independent transport timeout.
    const send=()=>{
      signal.throwIfAborted();
      return request(url,{dispatcher:agent.dispatcher,method:options.body===undefined?'GET':'POST',headers:{...options.headers,'content-type':'application/json'},body,signal:options.settleInFlight?timed:signal});
    };
    const response=await (options.dispatch?options.dispatch(send,signal):send());
    if(response.statusCode>=300){
      const retryAfterMs=response.statusCode===429?retryDelay(Array.isArray(response.headers['retry-after'])?response.headers['retry-after'][0]:response.headers['retry-after']):undefined;
      // Do not wait for a stalled error/429 body before publishing cooldown.
      response.body.on('error',()=>{});
      response.body.destroy();
      let cooldownRecorded=false;
      if(retryAfterMs!==undefined&&options.onRateLimit){await options.onRateLimit(retryAfterMs);cooldownRecorded=true;}
      throw Object.assign(new Error('Provider HTTP '+response.statusCode),{status:response.statusCode,retryAfterMs,cooldownRecorded});
    }
    const chunks:Buffer[]=[];let size=0;
    for await(const b of response.body){size+=b.length;if(size>4*1024*1024) throw new Error('Provider response too large');chunks.push(b);}
    try{return JSON.parse(Buffer.concat(chunks).toString()) as unknown;}catch{throw Object.assign(new Error('Provider response is not JSON'),{validation:true,decode_error:true,usageMissing:true,response:{status:response.statusCode,decode_error:true}});}
  } finally {await agent.destroy();}
}
