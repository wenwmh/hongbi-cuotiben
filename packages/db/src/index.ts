import { entities } from '@hongbi/schema';
import type { Entities, EntityInput } from '@hongbi/schema';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { setTimeout as delay } from 'node:timers/promises';
import { and, eq, sql, cosineDistance } from 'drizzle-orm';
import pg from 'pg';
import { databaseConfig } from './migrate.js';
import { relations, tables } from './tables.js';
export { tables };
export const pgFromEnv=()=>new PgRepositories(new pg.Pool(databaseConfig()));
export type Entity=keyof Entities;
export type Filter<K extends Entity>=Partial<{[P in keyof Entities[K]]:string|number|boolean|undefined}>;
const activeStatuses=['queued','rendering','grading'];
type Submission=Entities['submissions'];
export type LeaseJob=Pick<Submission,'id'|'generation'|'deliverySeq'>;
export type LeaseOwner=LeaseJob & Pick<NonNullable<Submission['lease']>,'executorId'|'epoch'>;
const matchesJob=(s:Submission|undefined,job:LeaseJob)=>s?.generation===job.generation&&s.deliverySeq===job.deliverySeq&&activeStatuses.includes(s.status)?s:undefined;
const ownsLease=(s:Submission|undefined,owner:LeaseOwner,at:number)=>s?.lease?.executorId===owner.executorId&&s.lease.epoch===owner.epoch&&Date.parse(s.lease.expiresAt)>at;
const leaseDate=(at:number)=>new Date(at).toISOString();
// Clock is read after taking the row lock; a blocked transaction must not reuse its start time.
const claimLease=(db:Repositories,job:LeaseJob,executorId:string,ms:number,signal?:AbortSignal)=>db.transaction(async r=>{
  const live=matchesJob(await r.lock('submissions',job.id),job),at=await r.clockMs();
  if(!live||signal?.aborted||live.lease&&Date.parse(live.lease.expiresAt)>at)return;
  return r.put('submissions',{...live,lease:{executorId,epoch:(live.lease?.epoch??0)+1,expiresAt:leaseDate(at+ms)}});
});
async function activeLease(r:Repositories,owner:LeaseOwner,lock=false){
  const live=matchesJob(await (lock?r.lock('submissions',owner.id):r.get('submissions',owner.id)),owner);
  return ownsLease(live,owner,await r.clockMs())?live:undefined;
}
const renewLease=(db:Repositories,owner:LeaseOwner,ms:number)=>db.transaction(async r=>{
  const live=matchesJob(await r.lock('submissions',owner.id),owner),at=await r.clockMs();
  if(!live||!ownsLease(live,owner,at))return false;
  await r.put('submissions',{...live,lease:{executorId:owner.executorId,epoch:owner.epoch,expiresAt:leaseDate(at+ms)}});return true;
});
const releaseLease=(db:Repositories,owner:LeaseOwner)=>db.transaction(async r=>{
  const live=await r.lock('submissions',owner.id);
  if(live?.lease?.executorId===owner.executorId&&live.lease.epoch===owner.epoch)
    await r.put('submissions',{...live,lease:{...live.lease,expiresAt:leaseDate(await r.clockMs())}});
});
export class Conflict extends Error {}
export interface Repositories {
  get<K extends Entity>(k:K,id:string):Promise<Entities[K]|undefined>;
  list<K extends Entity>(k:K,filter?:Filter<K>):Promise<Entities[K][]>;
  lock<K extends Entity>(k:K,id:string):Promise<Entities[K]|undefined>;
  activeSubmissions(after:string,limit:number):Promise<Entities['submissions'][]>;
  clockMs():Promise<number>;
  claimLease(job:LeaseJob,executorId:string,ms:number,signal?:AbortSignal):Promise<Submission|undefined>;
  activeLease(owner:LeaseOwner,lock?:boolean):Promise<Submission|undefined>;
  renewLease(owner:LeaseOwner,ms:number):Promise<boolean>;
  releaseLease(owner:LeaseOwner):Promise<void>;
  insertUserIfAbsent(value:EntityInput<'users'>):Promise<boolean>;
  withProviderAdmission<T>(id:string,fn:(r:Repositories)=>Promise<T>,signal?:AbortSignal):Promise<T>;
  withSubmissionHandoff<T>(id:string,fn:(r:Repositories)=>Promise<T>,signal?:AbortSignal):Promise<T>;
  providerCooldown(id:string):Promise<number>;
  extendProviderCooldown(id:string,until:number):Promise<void>;
  latestAttempts(submissionId:string,questionId?:string):Promise<Entities['attempts'][]>;
  put<K extends Entity>(k:K,value:EntityInput<K>):Promise<Entities[K]>;
  remove<K extends Entity>(k:K,id:string):Promise<void>;
  transaction<T>(fn:(r:Repositories)=>Promise<T>):Promise<T>;
  semantic(ownerId:string,embedding:number[],limit:number):Promise<Entities['mistakes'][]>;
}
const valid=<K extends Entity>(k:K,v:unknown)=>entities[k].parse(v) as Entities[K];
const matches=(v:object,filter:object)=>Object.entries(filter).every(([k,x])=>x===undefined||Object.is((v as Record<string,unknown>)[k],x));
const rules=Object.entries(relations) as [Entity,{links?:readonly (readonly [string,Entity])[];unique?:readonly (readonly string[])[]}][];
const f32=(v:number[])=>v.map(Math.fround);
const vectorValid=(v:number[],limit:number)=>{if(v.length!==1536||!v.every(x=>Number.isFinite(Math.fround(x)))||!v.some(x=>Math.fround(x)!==0)||!Number.isInteger(limit)||limit<1||limit>100) throw new Error('Invalid vector query');};
const vectorScore=(a:number[],b:number[])=>a.reduce((s,n,i)=>s+n*b[i],0)/(Math.hypot(...a)*Math.hypot(...b));
export class MemoryRepositories implements Repositories {
  private data=new Map<Entity,Map<string,Entities[Entity]>>();
  private pending=Promise.resolve();
  private cooldown=new Map<string,number>();
  private admission=new Map<string,Promise<void>>();
  private async withLock<T>(key:string,fn:(r:Repositories)=>Promise<T>,signal?:AbortSignal):Promise<T>{
    const previous=this.admission.get(key);let release!:()=>void;
    const held=new Promise<void>(r=>{release=r;});this.admission.set(key,held);
    try{await previous;signal?.throwIfAborted();return await fn(this);}
    finally{release();if(this.admission.get(key)===held)this.admission.delete(key);}
  }
  withProviderAdmission<T>(id:string,fn:(r:Repositories)=>Promise<T>,signal?:AbortSignal):Promise<T>{return this.withLock('provider:'+id,fn,signal);}
  withSubmissionHandoff<T>(id:string,fn:(r:Repositories)=>Promise<T>,signal?:AbortSignal):Promise<T>{return this.withLock('submission:'+id,fn,signal);}
  async providerCooldown(id:string){return this.cooldown.get(id)??0;}
  async extendProviderCooldown(id:string,until:number){this.cooldown.set(id,Math.max(await this.providerCooldown(id),this.cooldown.get(id)??0,until));}
  private inside=false;
  constructor(private readonly clock:()=>number=Date.now){}
  async clockMs(){return this.clock();}
  claimLease(...args:Parameters<Repositories['claimLease']>){return claimLease(this,...args);}
  activeLease(...args:Parameters<Repositories['activeLease']>){return activeLease(this,...args);}
  renewLease(...args:Parameters<Repositories['renewLease']>){return renewLease(this,...args);}
  releaseLease(...args:Parameters<Repositories['releaseLease']>){return releaseLease(this,...args);}
  async insertUserIfAbsent(value:EntityInput<'users'>){
    if(!this.inside)return this.transaction(r=>r.insertUserIfAbsent(value));
    if(await this.get('users',value.id)||(await this.list('users',{username:value.username})).length)return false;
    await this.put('users',value);return true;
  }
  async get<K extends Entity>(k:K,id:string){return structuredClone(this.data.get(k)?.get(id)) as Entities[K]|undefined;}
  async lock<K extends Entity>(k:K,id:string){if(!this.inside)throw new Error('Row lock requires a transaction');return this.get(k,id);}
  async activeSubmissions(after:string,limit:number){return (await this.list('submissions')).filter(s=>s.id>after&&activeStatuses.includes(s.status)).slice(0,limit);}
  async latestAttempts(submissionId:string,questionId?:string){const selected=new Map<string,Entities['attempts']>();for(const a of await this.list('attempts',{submissionId,questionId}))if((selected.get(a.questionId)?.revision??0)<a.revision)selected.set(a.questionId,a);return [...selected.values()];}
  async list<K extends Entity>(k:K,filter:Filter<K>={} as Filter<K>){return structuredClone([...(this.data.get(k)?.values()??[])].filter(v=>matches(v,filter)).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0)) as Entities[K][];}
  async put<K extends Entity>(k:K,value:EntityInput<K>):Promise<Entities[K]>{
    if(!this.inside) return this.transaction(r=>r.put(k,value));
    const v=valid(k,value), rec=v as unknown as Record<string,unknown>, rule=rules.find(r=>r[0]===k)?.[1];
    for(const [f,target] of rule?.links??[]) if(rec[f]!=null&&!await this.get(target,String(rec[f]))) throw new Conflict('Invalid reference: '+f);
    for(const f of rule?.unique??[]) if(f.every(n=>rec[n]!=null)&&[...(this.data.get(k)?.values()??[])].some(row=>row.id!==v.id&&matches(row,Object.fromEntries(f.map(n=>[n,rec[n]]))))) throw new Conflict('Duplicate '+k);
    if(!this.data.has(k)) this.data.set(k,new Map());this.data.get(k)!.set(v.id,structuredClone(v));return v;
  }
  async remove<K extends Entity>(k:K,id:string):Promise<void>{
    if(!this.inside) return this.transaction(r=>r.remove(k,id));
    if(!await this.get(k,id)) return;
    for(const [t,rule] of rules) for(const [f,target] of rule.links??[]) if(target===k&&(await this.list(t,{[f]:id})).length) throw new Conflict('Resource is referenced');
    this.data.get(k)?.delete(id);
  }
  async transaction<T>(fn:(r:Repositories)=>Promise<T>):Promise<T>{
    if(this.inside) throw new Error('Nested transactions are not supported');
    const before=this.pending;let release!:()=>void;this.pending=new Promise<void>(r=>{release=r;});await before;
    try{const db=new MemoryRepositories(this.clock);db.data=structuredClone(this.data);db.inside=true;const result=await fn(db);this.data=db.data;return result;}finally{release();}
  }
  async semantic(ownerId:string,embedding:number[],limit:number){
    vectorValid(embedding,limit);const query=f32(embedding);
    return (await this.list('mistakes',{ownerId})).flatMap(m=>{
      const vector=m.embedding&&f32(m.embedding);return vector?.some(x=>x!==0)?[{m,score:vectorScore(vector,query)}]:[];
    }).sort((a,b)=>b.score-a.score).slice(0,limit).map(x=>x.m);
  }
}
type DB=NodePgDatabase;
type Tx=Parameters<Parameters<DB['transaction']>[0]>[0];
const uniqueError=(e:unknown)=>{const c=(e as {cause?:{code?:string}})?.cause?.code;if(c==='23505'||c==='23503') throw new Conflict('Duplicate or referenced resource');throw e;};
export class PgRepositories implements Repositories {
  private readonly db:DB|Tx;
  private readonly pool?:pg.Pool;
  private readonly client?:pg.PoolClient;
  constructor(connection:string|pg.Pool|DB|Tx,private readonly inside=false,client?:pg.PoolClient){this.client=client;if(typeof connection==='string'||connection instanceof pg.Pool){this.pool=typeof connection==='string'?new pg.Pool({connectionString:connection}):connection;this.db=drizzle(this.pool);}else this.db=connection;}
  async close(){await this.pool?.end();}
  // Unlike transaction-start NOW(), clock_timestamp() stays current after a row-lock wait.
  async clockMs(){const out=await this.db.execute<{ms:string}>(sql`SELECT floor(extract(epoch from clock_timestamp())*1000)::text AS ms`);return Number(out.rows[0].ms);}
  claimLease(...args:Parameters<Repositories['claimLease']>){return claimLease(this,...args);}
  activeLease(...args:Parameters<Repositories['activeLease']>){return activeLease(this,...args);}
  renewLease(...args:Parameters<Repositories['renewLease']>){return renewLease(this,...args);}
  releaseLease(...args:Parameters<Repositories['releaseLease']>){return releaseLease(this,...args);}
  async insertUserIfAbsent(value:EntityInput<'users'>){const body=valid('users',value),t=tables.users;return (await this.db.insert(t).values({id:body.id,body}).onConflictDoNothing().returning({id:t.id})).length===1;}
  private async withAdvisoryLock<T>(namespace:string,id:string,fn:(r:Repositories)=>Promise<T>,signal?:AbortSignal):Promise<T>{
    // Hold across the ledger commit and transport handoff, not the HTTP response.
    const key="hashtextextended('hongbi:' || $1 || ':' || $2, 0)";
    if(this.client){
      for(;;){
        signal?.throwIfAborted();
        const locked=(await this.client.query<{locked:boolean}>('SELECT pg_try_advisory_lock('+key+') AS locked',[namespace,id])).rows[0].locked;
        if(locked){
          try{signal?.throwIfAborted();return await fn(this);}
          finally{await this.client.query('SELECT pg_advisory_unlock('+key+')',[namespace,id]).catch(()=>{});}
        }
        await delay(20,undefined,{signal});
      }
    }
    if(!this.pool)throw new Error('Advisory lock requires a dedicated pool connection');
    for(;;){
      signal?.throwIfAborted();
      const client=await this.pool.connect();let locked=false,broken=false;
      try{
        signal?.throwIfAborted();
        locked=(await client.query<{locked:boolean}>('SELECT pg_try_advisory_lock('+key+') AS locked',[namespace,id])).rows[0].locked;
        if(locked){signal?.throwIfAborted();return await fn(new PgRepositories(drizzle(client),false,client));}
      }finally{
        if(locked)try{await client.query('SELECT pg_advisory_unlock('+key+')',[namespace,id]);}catch{broken=true;}
        client.release(broken);
      }
      // Never occupy a pool connection just waiting for another sender.
      await delay(20,undefined,{signal});
    }
  }
  withProviderAdmission<T>(id:string,fn:(r:Repositories)=>Promise<T>,signal?:AbortSignal):Promise<T>{return this.withAdvisoryLock('provider',id,fn,signal);}
  withSubmissionHandoff<T>(id:string,fn:(r:Repositories)=>Promise<T>,signal?:AbortSignal):Promise<T>{return this.withAdvisoryLock('submission',id,fn,signal);}
  async providerCooldown(id:string){const result=await this.db.execute<{until:string}>(sql`SELECT until_ms::text AS until FROM provider_cooldown WHERE id=${id}`);return Number(result.rows[0]?.until??0);}
  async extendProviderCooldown(id:string,until:number){await this.db.execute(sql`INSERT INTO provider_cooldown(id,until_ms) VALUES(${id},${until}) ON CONFLICT(id) DO UPDATE SET until_ms=GREATEST(provider_cooldown.until_ms,excluded.until_ms)`);}
  async get<K extends Entity>(k:K,id:string){const t:typeof tables.users=tables[k] as unknown as typeof tables.users;const [rec]=await this.db.select({body:t.body}).from(t).where(eq(t.id,id));return rec?valid(k,rec.body):undefined;}
  async lock<K extends Entity>(k:K,id:string){if(!this.inside)throw new Error('Row lock requires a transaction');const t=tables[k] as typeof tables.users;const [rec]=await this.db.select({body:t.body}).from(t).where(eq(t.id,id)).for('update');return rec?valid(k,rec.body):undefined;}
  async activeSubmissions(after:string,limit:number){const t=tables.submissions;return (await this.db.select({body:t.body}).from(t).where(sql`status IN ('queued','rendering','grading') AND ${t.id}>${after}`).orderBy(t.id).limit(limit)).map(r=>valid('submissions',r.body));}
  async latestAttempts(submissionId:string,questionId?:string){const t=tables.attempts;if(questionId!==undefined)return (await this.db.select({body:t.body}).from(t).where(sql`"submissionId"=${submissionId} AND "questionId"=${questionId}`).orderBy(sql.raw('revision::int DESC')).limit(1)).map(r=>valid('attempts',r.body));return (await this.db.selectDistinctOn([sql.raw('"questionId"')],{body:t.body}).from(t).where(sql`"submissionId"=${submissionId}`).orderBy(sql.raw('"questionId", revision::int DESC'))).map(r=>valid('attempts',r.body));}
  async list<K extends Entity>(k:K,filter:Filter<K>={} as Filter<K>){const t=tables[k] as unknown as typeof tables.users;const list=await this.db.select({body:t.body}).from(t).where(and(...Object.entries(filter).filter(([,v])=>v!==undefined).map(([f,v])=>{
    const rule=rules.find(r=>r[0]===k)?.[1];
    // Generated columns store text; keep JSON type semantics for mismatched filter types.
    const indexed=rule?.links?.some(([n])=>n===f)||rule?.unique?.some(fields=>fields.includes(f));
    const numeric=(k==='pages'&&f==='page')||(k==='attempts'&&f==='revision');
    return indexed&&typeof v===(numeric?'number':'string')?sql`${sql.identifier(f)} = ${String(v)}`:sql`(${t.body} -> ${f}::text) = ${JSON.stringify(v)}::jsonb`;
  }))).orderBy(t.id);return list.map(row=>valid(k,row.body));}
  async put<K extends Entity>(k:K,value:EntityInput<K>):Promise<Entities[K]>{
    if(!this.inside) return this.transaction(r=>r.put(k,value));
    const v=valid(k,value);
    try{
      if(k==='mistakes'){const t=tables.mistakes, body=v as Entities['mistakes'], embedding=body.embedding??null;await this.db.insert(t).values({id:v.id,body,embedding}).onConflictDoUpdate({target:t.id,set:{body,embedding}});}
      else{const t=tables[k] as unknown as typeof tables.users, body=v as Entities['users'];await this.db.insert(t).values({id:v.id,body}).onConflictDoUpdate({target:t.id,set:{body}});}
    }catch(e){uniqueError(e);}return v;
  }
  async remove<K extends Entity>(k:K,id:string):Promise<void>{if(!this.inside) return this.transaction(r=>r.remove(k,id));const t=tables[k];try{await this.db.delete(t).where(eq(t.id,id));}catch(e){uniqueError(e);}}
  async transaction<T>(fn:(r:Repositories)=>Promise<T>):Promise<T>{if(this.inside) throw new Error('Nested transactions are not supported');return this.db.transaction(tx=>fn(new PgRepositories(tx,true)));}
  async semantic(ownerId:string,embedding:number[],limit:number){vectorValid(embedding,limit);const t=tables.mistakes;const d=cosineDistance(t.embedding,embedding);const results=await this.db.select({body:t.body}).from(t).where(sql`${sql.identifier('ownerId')} = ${ownerId} AND ${t.embedding} IS NOT NULL AND vector_norm(${t.embedding}) > 0`).orderBy(d,t.id).limit(limit);return results.map(r=>valid('mistakes',r.body));}
}
