import { setTimeout as wait } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { progressEvent } from '@hongbi/schema';
import type { ProgressEvent } from '@hongbi/schema';
import type { Repositories } from '@hongbi/db';
import { LEASE_MS } from './workflow.js';
import type { Dispatcher, Events, Job, ProviderLimiter, Workflow } from './workflow.js';
export const queueName='hongbi-v2';
const jobKey=(job:Job)=>job.id+'-'+job.generation+(job.deliverySeq?'-'+job.deliverySeq:'');
// Redis Pub/Sub is global across logical DBs; include the DB number in the channel prefix.
const progressPrefix=(url:string)=>'hongbi:progress:'+options(url).db+':';
const options=(s:string)=>{const u=new URL(s);if(!['redis:','rediss:'].includes(u.protocol))throw new Error('Invalid Redis URL');return {host:u.hostname,port:Number(u.port||6379),username:u.username?decodeURIComponent(u.username):undefined,password:u.password?decodeURIComponent(u.password):undefined,db:Number(u.pathname.slice(1)||0),tls:u.protocol==='rediss:'?{}:undefined};};
export class BullDispatcher implements Dispatcher {
  private readonly queue:Queue<Job>;
  constructor(url:string,name=queueName){this.queue=new Queue<Job>(name,{connection:{...options(url),maxRetriesPerRequest:1,commandTimeout:5000}});this.queue.on('error',()=>{});}
  async enqueue(job:Job){await this.queue.add('submission',job,{jobId:jobKey(job),attempts:4,backoff:{type:'exponential',delay:1500},removeOnComplete:true,removeOnFail:{age:86400}});}
  async recover(db:Repositories){
    for(let cursor='';;){
      const page=await db.activeSubmissions(cursor,100);if(!page.length)return;
      for(const s of page){
        const delivery={id:s.id,generation:s.generation,deliverySeq:s.deliverySeq},job=await this.queue.getJob(jobKey(delivery));
        if(!job){if(!s.lease||Date.parse(s.lease.expiresAt)<=await db.clockMs())await this.enqueue(delivery);continue;}
        const state=await job.getState();
        if(state!=='failed')continue;
        const retry=await db.transaction(async r=>{
          // Serialize recovery of this submission only; other scanners or a
          // teacher resuming it cannot race this redelivery decision.
          const live=await r.lock('submissions',s.id);
          if(!live||live.generation!==s.generation||live.deliverySeq!==s.deliverySeq||!['queued','rendering','grading'].includes(live.status)||live.lease&&Date.parse(live.lease.expiresAt)>await r.clockMs())return;
          if(live.deliverySeq===0)return r.put('submissions',{...live,deliverySeq:1});
          await r.put('submissions',{...live,status:'failed',error:'队列重试耗尽，请手动恢复；不会重复已发出的题目请求'});
        });
        if(retry)await this.enqueue({id:retry.id,generation:retry.generation,deliverySeq:retry.deliverySeq});
      }
      cursor=page.at(-1)!.id;
    }
  }
  close(){return this.queue.close();}
}
export function bullWorker(url:string,workflow:Workflow,limiter:RedisLimits,concurrency=8,name=queueName){
  return new Worker<Job>(name,job=>limiter.exclusive('submission:'+job.data.id,signal=>workflow.run(job.data,signal)),{connection:{...options(url),maxRetriesPerRequest:null},concurrency,lockDuration:60000,maxStalledCount:2});
}
export class RedisEvents implements Events {
  private writer:Redis;private reader:Redis;private readonly prefix:string;
  private handlers=new Map<string,{listeners:Set<(e:ProgressEvent)=>void>;ready:Promise<unknown>}>();
  constructor(url:string){
    this.prefix=progressPrefix(url);
    const config={...options(url),db:0,maxRetriesPerRequest:1,commandTimeout:2500};
    this.writer=new Redis(config);this.reader=new Redis(config);
    for(const r of [this.writer,this.reader])r.on('error',()=>{});
    this.reader.on('message',(key,json)=>{
      try{
        const e=progressEvent.parse(JSON.parse(json));if(key!==this.prefix+e.batchId)return;
        for(const f of this.handlers.get(key)?.listeners??[]){try{f(e);}catch{}}
      }catch{/* Ignore malformed messages. */}
    });
  }
  async publish(e:ProgressEvent){await this.writer.publish(this.prefix+e.batchId,JSON.stringify(progressEvent.parse(e)));}
  async subscribe(id:string,f:(e:ProgressEvent)=>void){
    const k=this.prefix+id;
    let entry=this.handlers.get(k);
    if(!entry){entry={listeners:new Set(),ready:this.reader.subscribe(k)};this.handlers.set(k,entry);}
    const {listeners,ready}=entry;listeners.add(f);
    const unsub=()=>{if(listeners.delete(f)&&!listeners.size){this.handlers.delete(k);void this.reader.unsubscribe(k).catch(()=>{});}};
    try{await ready;return unsub;}catch(e){unsub();throw e;}
  }
  close(){this.writer.disconnect();this.reader.disconnect();this.handlers.clear();}
}
const acquire="local t=redis.call('TIME');local n=t[1]*1000+math.floor(t[2]/1000);redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',n);if KEYS[2] and redis.call('EXISTS',KEYS[2])==1 then return 0 end;if redis.call('ZCARD',KEYS[1])>=tonumber(ARGV[1]) then return 0 end;redis.call('ZADD',KEYS[1],n+tonumber(ARGV[2]),ARGV[3]);redis.call('PEXPIRE',KEYS[1],tonumber(ARGV[2])+1000);return 1";
const refresh="local t=redis.call('TIME');local n=t[1]*1000+math.floor(t[2]/1000);local score=redis.call('ZSCORE',KEYS[1],ARGV[2]);if not score or tonumber(score)<=n then return 0 end;redis.call('ZADD',KEYS[1],n+tonumber(ARGV[1]),ARGV[2]);redis.call('PEXPIRE',KEYS[1],tonumber(ARGV[1])+1000);return 1";
export class RedisLimits implements ProviderLimiter {
  private redis:Redis;
  private blocked=new Map<string,number>();
  constructor(url:string,private concurrency=2,private ttl=LEASE_MS){this.redis=new Redis(url,{maxRetriesPerRequest:1,commandTimeout:2500,enableOfflineQueue:false});this.redis.on('error',()=>{});}
  private async ready(signal?:AbortSignal){
    for(let i=0;this.redis.status!=='ready';i++){
      if(i>=25||this.redis.status==='end')throw new Error('Outbound coordinator unavailable');
      await wait(100,undefined,{signal});
    }
  }
  async remainingCooldown(id:string,signal:AbortSignal){
    await this.ready(signal);signal.throwIfAborted();
    const ttl=await this.redis.pttl('hongbi:cooldown:'+id);
    if(ttl===-1)throw new Error('Provider cooldown is missing an expiration');
    return Math.max(0,(this.blocked.get(id)??0)-Date.now(),ttl);
  }
  async slow(id:string,ms:number){
    if(!Number.isSafeInteger(ms)||ms<1)throw new Error('Invalid cooldown');
    const key='hongbi:cooldown:'+id, until=Date.now()+ms;
    this.blocked.set(id,Math.max(this.blocked.get(id)??0,until));
    try{await this.ready();await this.redis.eval("if redis.call('PTTL',KEYS[1])<tonumber(ARGV[1]) then redis.call('SET',KEYS[1],'1','PX',ARGV[1]);end",1,key,ms);if(this.blocked.get(id)===until)this.blocked.delete(id);}
    catch(e){throw new Error('Could not share provider cooldown; blocking this provider locally', {cause:e});}
  }
  run<T>(id:string,fn:(signal:AbortSignal)=>Promise<T>,signal?:AbortSignal){return this.lease('provider:'+id,this.concurrency,fn,'hongbi:cooldown:'+id,signal,id);}
  exclusive<T>(id:string,fn:(signal:AbortSignal)=>Promise<T>){return this.lease(id,1,fn);}
  private async lease<T>(id:string,count:number,fn:(signal:AbortSignal)=>Promise<T>,cooldown?:string,outer?:AbortSignal,provider?:string){
    const key='hongbi:lease:'+id,token=randomUUID(),ttl=this.ttl,keys=cooldown?[key,cooldown]:[key];
    const lost=new AbortController(),signal=outer?AbortSignal.any([lost.signal,outer]):lost.signal;
    await this.ready(signal);
    for(;;){
      signal.throwIfAborted();
      if((!provider||(this.blocked.get(provider)??0)<=Date.now())&&await this.redis.eval(acquire,keys.length,...keys,count,ttl,token)===1)break;
      await wait(100,undefined,{signal});
    }
    let expiry:ReturnType<typeof setTimeout>;
    const arm=()=>{clearTimeout(expiry);expiry=setTimeout(()=>lost.abort(new Error('Redis lease expired')),ttl);expiry.unref();};
    arm();let refreshing=false;
    const timer=setInterval(()=>{if(refreshing||signal.aborted)return;refreshing=true;void this.redis.eval(refresh,1,key,ttl,token).then(v=>{if(v!==1)lost.abort(new Error('Redis lease no longer owned'));else if(!signal.aborted)arm();},e=>lost.abort(e)).finally(()=>{refreshing=false;});},Math.max(10,Math.floor(ttl/4)));timer.unref();
    try{signal.throwIfAborted();return await fn(signal);}finally{clearTimeout(expiry!);clearInterval(timer);await this.redis.zrem(key,token).catch(()=>{});}
  }
  close(){this.redis.disconnect();}
}
