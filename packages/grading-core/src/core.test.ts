import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { question } from '@hongbi/schema';
import { BlindReadGate, PDF_BYTES, PyToolsClient, validateGrade, aggregate, booleanAnswer, checkProviderUrl, csv, gradeGuard, hashPassword, LocalFsStorageAdapter, nearMiss, S3StorageAdapter, SecretBox, verifyAlignment, verifyPassword } from './index.js';
const q=question.parse({id:'q',no:'1',kind:'choice',stem:'?',maxScore:1,referenceAnswer:'B',rubric:[{id:'r',max:1,description:'answer'}]});
const grade={verdict:'correct',earned_score:1,max_score:1,rubric_breakdown:[{item_id:'r',earned:1,max:1,evidence:'B on page'}],explanation:'',hint:'',knowledge_points:[],review_needed:false,confidence:0.91} as const;
describe('deterministic grading',()=>{
  it('requires complete blank coverage, immutable lock, and full matching rubric',()=>{
    const gate=new BlindReadGate(q,[1,2]);expect(()=>gate.rubric()).toThrow();expect(()=>gate.submit(grade)).toThrow();
    expect(()=>gate.lockWork({answer_kind:'blank',legibility:'blank',transcript:'',uncertainties:[],checked_pages:[1]})).toThrow();
    gate.lockWork({answer_kind:'text',legibility:'clear',transcript:'B',answer_page:1,answer_bbox:[0,0,20,20],uncertainties:[],checked_pages:[1]});
    const copy=gate.lock!;copy.transcript='C';expect(gate.lock!.transcript).toBe('B');expect(()=>gate.submit(grade)).toThrow('读取评分标准');expect(gate.rubric().reference_answer).toBe('B');gate.confirmRubricRead();
    expect(()=>gate.submit({...grade,hint:'Pick B'})).toThrow();expect(()=>gate.submit({...grade,earned_score:0})).toThrow();expect(gate.submit(grade).verdict).toBe('correct');
    expect(gradeGuard({...grade,confidence:0.4},q,gate.lock).verdict).toBe('review');
  });
  it('accepts fractional rubric totals and components within the shared score tolerance',()=>{
    const fractional=question.parse({...q,maxScore:.3,rubric:[{id:'one',max:.1,description:'one'},{id:'two',max:.2,description:'two'}]});
    expect(validateGrade({...grade,earned_score:.1+.2,max_score:.3,rubric_breakdown:fractional.rubric.map(r=>({item_id:r.id,earned:r.max,max:r.max,evidence:'seen'}))},fractional).verdict).toBe('correct');
  });
  it('handles numerical near misses, alignment, and scaled scores',()=>{
    expect(booleanAnswer('constructor')).toBeUndefined();expect(booleanAnswer('对')).toBe('true');
    expect(nearMiss('-3','3')).toBe(true);expect(nearMiss('100','-34567')).toBe(false);
    expect(verifyAlignment([{questionId:'q',no:'1',regions:[{bbox:[0,0,100,100],page:1}]}],[1,2])).toHaveLength(1);
    const one={questionId:'q',no:'1',regions:[{bbox:[0,0,100,100] as [number,number,number,number],page:1}]};
    expect(verifyAlignment([one,{...one,no:'3',questionId:'q3',regions:[{bbox:[200,0,300,100],page:1}]}],[1])).toContain('题号不连续');
    expect(verifyAlignment([one,{...one,no:'3',questionId:'q3',regions:[]},{...one,no:'附加题',questionId:'extra',regions:[]}],[1])).toEqual(['题号需确认：附加题','题号不连续']);
    expect(verifyAlignment(['1(1)','1(3)','2(1)','2(2)','附加题'].map((no,i)=>({...one,no,questionId:'group-'+i,regions:i?[]:one.regions})),[1])).toEqual(['题号需确认：附加题','题号不连续（1）：1, 3']);
    expect(verifyAlignment([{...one,regions:[...one.regions,...one.regions]}],[1])).toContain('同页重复题框：1 / 1');
    expect(aggregate([q],new Map([['q',{...grade,knowledge_points:[],rubric_breakdown:[...grade.rubric_breakdown]}]]),100).final).toBe(100);
    expect(csv([['=formula',-2]])).toContain("'=formula");
  });
});
it('defends authentication, encryption, SSRF address validation and asset paths',async()=>{
  const h=await hashPassword('synthetic-password');expect(await verifyPassword('synthetic-password',h)).toBe(true);expect(await verifyPassword('wrong',h)).toBe(false);
  const box=new SecretBox('ab'.repeat(32));const sealed=box.seal('synthetic','one');expect(box.open(sealed,'one')).toBe('synthetic');expect(()=>box.open(sealed,'two')).toThrow();
  for(const url of ['https://127.0.0.1','https://[::1]','http://8.8.8.8','https://169.254.169.254','https://user@8.8.8.8'])await expect(checkProviderUrl(url)).rejects.toThrow();
  const dir=await mkdtemp(join(tmpdir(),'hongbi-core-'));try{const fs=new LocalFsStorageAdapter(dir);await expect(fs.get('../escape')).rejects.toThrow();await fs.put('src/ok',Buffer.from('x'));expect((await fs.get('src/ok')).toString()).toBe('x');}finally{await rm(dir,{recursive:true,force:true});}
});
it('enforces the cumulative merge limit before making a py-tools request',async()=>{const client=new PyToolsClient('http://127.0.0.1:1');await expect(client.merge([Buffer.alloc(PDF_BYTES/2),Buffer.alloc(PDF_BYTES/2+1)])).rejects.toThrow('byte budget');});
it('uses the S3 HTTP protocol against a local test endpoint and rejects invalid keys',async()=>{
  const objects=new Map<string,Buffer>();const server=createServer(async(req,res)=>{
    const key=new URL(req.url!,'http://localhost').pathname;
    if(req.method==='PUT'){const chunks:Buffer[]=[];for await(const b of req)chunks.push(b);objects.set(key,Buffer.concat(chunks));res.end();}
    else if(req.method==='GET'){const body=objects.get(key);if(body)res.end(body);else res.writeHead(404).end('<Error><Code>NoSuchKey</Code></Error>');}
    else if(req.method==='DELETE'){objects.delete(key);res.writeHead(204).end();}
    else res.writeHead(405).end();
  });
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const addr=server.address();if(!addr||typeof addr==='string')throw new Error('No port');
  const s3=new S3StorageAdapter('synthetic',{region:'us-east-1',endpoint:`http://127.0.0.1:${addr.port}`,forcePathStyle:true,credentials:{accessKeyId:'synthetic',secretAccessKey:'synthetic'}},'v2');
  try{
    await s3.put('pages/one.jpg',Buffer.from('image'));expect(objects.has('/synthetic/v2/pages/one.jpg')).toBe(true);
    expect((await s3.get('pages/one.jpg')).toString()).toBe('image');
    await expect(s3.get('../escape')).rejects.toThrow('Invalid storage key');
    await s3.delete('pages/one.jpg');expect(objects.size).toBe(0);
  }finally{s3.close();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}
});
