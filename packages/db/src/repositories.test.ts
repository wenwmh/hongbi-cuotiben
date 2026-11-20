import { expect, it } from 'vitest';
import { MemoryRepositories, PgRepositories, Conflict } from './index.js';
import type { Repositories } from './index.js';
import { migrate } from './migrate.js';
import pg from 'pg';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
async function verify(db:Repositories){
  const id=randomUUID(),tag=id.slice(0,8),u={id,username:'user-'+tag,role:'teacher' as const,passwordHash:'test',prefs:{locale:'zh-CN'},createdAt:new Date().toISOString(),disabled:false};
  await db.put('users',u);
  try {
    await expect(db.put('users',{...u,id:randomUUID()})).rejects.toBeInstanceOf(Conflict);
    await expect(db.transaction(async tx=>{await tx.put('users',{...u,disabled:true});throw Error('rollback');})).rejects.toThrow('rollback');
    expect((await db.list('users',{username:u.username,disabled:false}))[0]?.id).toBe(id);
    expect(await db.list('users',{username:u.username,disabled:undefined})).toEqual(await db.list('users',{username:u.username}));
    const m={id:randomUUID(),ownerId:id,title:'Synthetic',content:'Example',favorite:false,topicIds:[],corrections:[],createdAt:u.createdAt,embedding:[1,...Array<number>(1535).fill(0)]};
    const other={...u,id:randomUUID(),username:'other-'+tag};await db.put('users',other);
    const foreign={...m,id:randomUUID(),ownerId:other.id};
    const orthogonal={...m,id:randomUUID(),embedding:[0,1,...Array<number>(1534).fill(0)]};
    try{
      for(const item of [m,foreign,orthogonal])await db.put('mistakes',item);
      expect((await db.semantic(id,m.embedding,10)).map(x=>x.id)).toEqual([m.id,orthogonal.id]);
      expect((await db.semantic(other.id,m.embedding,10)).map(x=>x.id)).toEqual([foreign.id]);
      await expect(db.semantic(id,Array(1536).fill(0),10)).rejects.toThrow('Invalid vector query');
      await expect(db.remove('users',id)).rejects.toBeInstanceOf(Conflict);
    }finally{for(const item of [m,foreign,orthogonal])await db.remove('mistakes',item.id);await db.remove('users',other.id);}
    await expect(db.put('sessions',{id:randomUUID(),userId:'missing',authVersion:1,expiresAt:u.createdAt})).rejects.toBeInstanceOf(Conflict);
    const batch={id:randomUUID(),ownerId:id,title:'Indexed',createdAt:u.createdAt};await db.put('batches',batch);
    const sub={id:randomUUID(),batchId:batch.id,label:'Indexed',sources:[],stage:2,status:'grading' as const,createdAt:u.createdAt};await db.put('submissions',sub);
    const attempts=[2,10].map(revision=>({id:randomUUID(),submissionId:sub.id,questionId:'q',revision,status:'review' as const,startedAt:u.createdAt}));
    try{for(const a of attempts)await db.put('attempts',a);
      expect((await db.latestAttempts(sub.id,'q'))[0].revision).toBe(10);
      expect((await db.latestAttempts(sub.id))[0].revision).toBe(10);
      expect((await db.activeSubmissions('',100)).map(s=>s.id)).toContain(sub.id);
      expect((await db.activeSubmissions(sub.id,100)).map(s=>s.id)).not.toContain(sub.id);
    }finally{for(const a of attempts)await db.remove('attempts',a.id);await db.remove('submissions',sub.id);await db.remove('batches',batch.id);}
  }finally{await db.remove('users',id);}
}
it('memory enforces reference, uniqueness, rollback and semantic ordering',()=>verify(new MemoryRepositories()));
it.skipIf(!process.env.TEST_DATABASE_URL)('real PostgreSQL + pgvector has the same constraints',async()=>{const url=process.env.TEST_DATABASE_URL!;await migrate(url);const db=new PgRepositories(url);try{await verify(db);}finally{await db.close();}});
it.skipIf(!process.env.TEST_DATABASE_URL)('starts with a literal PG password and rejects a fresh API database without bootstrap credentials',async()=>{
  const url=new URL(process.env.TEST_DATABASE_URL!),name='bootstrap_'+randomUUID().replaceAll('-',''),db=new pg.Client({connectionString:url.href});
  await db.connect();
  try{
    await db.query('CREATE DATABASE '+name);
    const migrateBin=fileURLToPath(new URL('../dist/migrate.js',import.meta.url));
    const api=fileURLToPath(new URL('../../../apps/api/dist/main.js',import.meta.url)),run=promisify(execFile);
    const env={...process.env,DATABASE_URL:'',PGHOST:url.hostname,PGPORT:url.port,PGUSER:decodeURIComponent(url.username),PGPASSWORD:decodeURIComponent(url.password)||'synthetic@/#:password',PGDATABASE:name,REDIS_URL:process.env.TEST_REDIS_URL??'redis://127.0.0.1:1',KEY_ENCRYPTION_KEY:'e2'.repeat(32),BOOTSTRAP_ADMIN_PASSWORD:''};
    await run(process.execPath,[migrateBin],{env,timeout:5000});
    const storage=await mkdtemp(join(tmpdir(),'hongbi-bootstrap-')),startEnv={...env,STORAGE_ROOT:storage,PORT:'0'};
    const fresh=new URL(url);fresh.pathname='/'+name;const repo=new PgRepositories(fresh.href);
    const children:ReturnType<typeof spawn>[]=[];
    try{
      await expect(run(process.execPath,[api],{env:startEnv,timeout:5000})).rejects.toMatchObject({code:1,stderr:expect.stringContaining('BOOTSTRAP_ADMIN_PASSWORD')});
      const start=(n:number)=>new Promise<void>((ok,no)=>{
        const child=spawn(process.execPath,[api],{env:{...startEnv,BOOTSTRAP_ADMIN_USERNAME:'cold-'+n,BOOTSTRAP_ADMIN_PASSWORD:'synthetic-only-'+n},stdio:['ignore','pipe','pipe']});children.push(child);
        let logs='';const timer=setTimeout(()=>no(new Error('API start timed out: '+logs)),6000);
        child.on('error',e=>{clearTimeout(timer);no(e);});child.on('exit',code=>{clearTimeout(timer);no(new Error('API exited '+code+': '+logs));});
        child.stdout.on('data',data=>{logs+=data;if(logs.includes('Server listening')){clearTimeout(timer);ok();}});child.stderr.on('data',data=>{logs+=data;});
      });
      await Promise.all([start(1),start(2)]);
      const admins=await repo.list('users',{role:'admin',disabled:false});expect(admins).toHaveLength(1);
      const first=admins[0];expect(first).toMatchObject({id:'bootstrap-admin',username:expect.stringMatching(/^cold-[12]$/),authVersion:1});
      expect(await repo.insertUserIfAbsent({...first,passwordHash:'must-not-replace',authVersion:99})).toBe(false);
      expect(await repo.get('users',first.id)).toEqual(first);
      await repo.put('users',{...first,authVersion:2});await start(3);
      expect(await repo.get('users',first.id)).toEqual({...first,authVersion:2});
    }finally{
      await Promise.all(children.map(child=>new Promise<void>(done=>{if(child.exitCode!==null||child.signalCode!==null)return done();child.once('exit',()=>done());child.kill('SIGTERM');})));await repo.close();await rm(storage,{recursive:true,force:true});
    }
  }finally{await db.query('DROP DATABASE IF EXISTS '+name+' WITH (FORCE)');await db.end();}
});

it.skipIf(!process.env.TEST_DATABASE_URL)('uses PostgreSQL time for atomic competing, renewing and expired lease claims',async()=>{
  const db=new PgRepositories(process.env.TEST_DATABASE_URL!),peer=new PgRepositories(process.env.TEST_DATABASE_URL!),tag=randomUUID();
  const job={id:tag,generation:1,deliverySeq:0},createdAt=new Date().toISOString();
  await db.put('users',{id:tag,username:'clock-'+tag,role:'teacher',passwordHash:'',prefs:{},createdAt});
  await db.put('batches',{id:tag,ownerId:tag,title:'Clock',createdAt});
  await db.put('submissions',{...job,batchId:tag,label:'Clock',sources:[],stage:0,status:'queued',createdAt});
  const original=Date.now;
  try{
    Date.now=()=>original()+86_400_000;
    const claims=await Promise.all([db.claimLease(job,'one',10_000),peer.claimLease(job,'two',10_000)]);
    const [live]=claims.filter(Boolean);expect(claims.filter(Boolean)).toHaveLength(1);
    const lease=live!.lease!,owner={...job,epoch:lease.epoch,executorId:lease.executorId};
    const clock=await db.clockMs();expect(Date.parse(lease.expiresAt)-clock).toBeLessThanOrEqual(10_000);expect(Date.parse(lease.expiresAt)-clock).toBeGreaterThan(0);
    expect(await peer.activeLease(owner)).toBeDefined();expect(await peer.claimLease(job,'three',10)).toBeUndefined();
    expect(await peer.renewLease(owner,120)).toBe(true);
    Date.now=()=>original()-86_400_000;
    await new Promise(r=>setTimeout(r,150));
    expect(await db.activeLease(owner)).toBeUndefined();expect(await db.renewLease(owner,500)).toBe(false);
    expect(await peer.claimLease({...job,deliverySeq:1},'wrong-delivery',1000)).toBeUndefined();
    expect((await peer.claimLease(job,'three',1000))?.lease).toMatchObject({executorId:'three',epoch:lease.epoch+1});
  }finally{Date.now=original;await db.remove('submissions',tag);await db.remove('batches',tag);await db.remove('users',tag);await db.close();await peer.close();}
});
