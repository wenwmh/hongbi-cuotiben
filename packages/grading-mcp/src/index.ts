import { randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { toolInputs as t, toolOutputs as out, visionOutput, z } from '@hongbi/schema';
import type { Box, Entities } from '@hongbi/schema';
import type { PyToolsClient, StorageAdapter } from '@hongbi/grading-core';
import sharp from 'sharp';

export interface TaskScope {
  submissionId:string;questionId:string;pages:Entities['pages'][];references:Record<string,string>;
  phase:()=> 'BLIND_READ'|'VERIFY_AND_GRADE'; signal?:AbortSignal; maxCrops?:number; expiresAt?:number; artifactPrefix?:string;
}
export interface ScopeOptions {storage:StorageAdapter;py:PyToolsClient;}
const text=(x:unknown)=>({type:'text' as const,text:JSON.stringify(x)});
const limits={limitInputPixels:30_000_000};
export function createGradingMcp(scope:TaskScope, opts:ScopeOptions, state={crops:0}) {
  if(!scope.pages.length||scope.pages.some(p=>p.submissionId!==scope.submissionId)) throw new Error('Invalid grading scope pages');
  const server=new McpServer({name:'grading',version:'2.0.0'});
  const pages=new Map(scope.pages.map(p=>[p.page,structuredClone(p)])), refs=new Map(Object.entries(scope.references));
  if(pages.size!==scope.pages.length) throw new Error('Duplicate scope page');
  const maxCrops=Math.min(5,scope.maxCrops??5);
  const active=(phaseB=false)=>{
    scope.signal?.throwIfAborted();
    if(scope.expiresAt!==undefined&&Date.now()>=scope.expiresAt) throw new Error('Scope expired');
    if(phaseB&&scope.phase()!=='VERIFY_AND_GRADE') throw new Error('Blind read must be locked first');
  };
  const get=(n:number)=>{const p=pages.get(n);if(!p) throw new Error('Page is not authorized for this question');return p;};
  async function crop(n:number,box:Box,zoom=1){
    const p=get(n);
    if(state.crops>=maxCrops) throw new Error('Crop budget exhausted');state.crops++;
    const full=await opts.storage.get(p.fullKey), meta=await sharp(full,limits).metadata();
    const w=meta.width,h=meta.height;
    const left=Math.floor(box[0]*w/1000),top=Math.floor(box[1]*h/1000),width=Math.ceil(box[2]*w/1000)-left,height=Math.ceil(box[3]*h/1000)-top;
    const pixels={left,top,width,height};
    const extracted=await sharp(full,limits).extract(pixels).jpeg().toBuffer();
    return {pixels,buf:await sharp(extracted,limits).resize({width:Math.min(2400,Math.ceil(width*zoom)),height:Math.min(2400,Math.ceil(height*zoom)),fit:'inside'}).jpeg({quality:92}).toBuffer()};
  }
  async function image(buf:Buffer,crop?:z.infer<typeof visionOutput>['crop'],save=false):Promise<CallToolResult>{
    const {width,height}=await sharp(buf,limits).metadata();
    const artifact_key=save&&scope.artifactPrefix?scope.artifactPrefix+'/'+randomUUID()+'.jpg':undefined;
    if(artifact_key) await opts.storage.put(artifact_key,buf);
    const meta=visionOutput.parse({width,height,crop,artifact_key});
    return {content:[{type:'image',data:buf.toString('base64'),mimeType:'image/jpeg'},text(meta)],structuredContent:meta};
  }
  server.registerTool('view_page',{description:'View an authorized student page (1-indexed).',inputSchema:t.view_page,outputSchema:out.view_page}, async a=>{active();const p=get(a.page);return image(await sharp(await opts.storage.get(a.resolution==='full'?p.fullKey:p.previewKey),limits).jpeg().toBuffer());});
  server.registerTool('crop_and_zoom',{description:'Read student work inside normalized bbox (0–1000).',inputSchema:t.crop_and_zoom,outputSchema:out.crop_and_zoom},async a=>{active();const c=await crop(a.page,a.bbox,a.scale??2);return image(c.buf,c.pixels,true);});
  server.registerTool('enhance_crop',{description:'Enhance a cropped student region (0–1000).',inputSchema:t.enhance_crop,outputSchema:out.enhance_crop},async (a,extra)=>{active();const c=await crop(a.page,a.bbox);const result=await opts.py.call('/image/enhance',{data:c.buf.toString('base64'),mode:a.mode},z.object({data:z.base64()}),extra.signal);return image(Buffer.from(result.data,'base64'),c.pixels,true);});
  server.registerTool('compare_visual',{description:'Phase B only. Compare authorized teacher and student images side by side.',inputSchema:t.compare_visual,outputSchema:out.compare_visual},async a=>{
    active(true);const reference=refs.get(a.reference_asset_id);if(!reference) throw new Error('Reference is not authorized');
    const aImg=await crop(a.student.page,a.student.bbox);
    const [student,teacher]=await Promise.all([aImg.buf,await opts.storage.get(reference)].map(b=>sharp(b,limits).resize(950,1000,{fit:'contain',background:'#fff'}).flatten({background:'#fff'}).jpeg().toBuffer()));
    return image(await sharp({create:{width:1920,height:1000,channels:3,background:'#ddd'}}).composite([{input:student,left:0,top:0},{input:teacher,left:970,top:0}]).jpeg().toBuffer(),aImg.pixels,true);
  });
  server.registerTool('verify_math_equivalence',{description:'Phase B only. Compare mathematical expressions using SymPy.',inputSchema:t.verify_math_equivalence,outputSchema:out.verify_math_equivalence},async(a,extra)=>{active(true);const result=await opts.py.equivalence(a,scope.signal?AbortSignal.any([scope.signal,extra.signal]):extra.signal);return {content:[text(result)],structuredContent:result};});
  server.registerTool('run_sympy_check',{description:'Phase B only. Compute mathematical expressions with a restricted SymPy AST.',inputSchema:t.run_sympy_check,outputSchema:out.run_sympy_check},async(a,extra)=>{active(true);const result=await opts.py.sympy(a.script,scope.signal?AbortSignal.any([scope.signal,extra.signal]):extra.signal);return {content:[text(result)],structuredContent:result};});
  return server;
}
export function createGradingLink(scope:TaskScope,opts:ScopeOptions){const server=createGradingMcp(scope,opts),[client,transport]=InMemoryTransport.createLinkedPair();return {client,start:()=>server.connect(transport),close:()=>server.close()};}
/** A bearer grants exactly one server-side scope; the caller never supplies file keys or phase. */
export class TaskScopeRegistry {
  #entries=new Map<string,{scope:TaskScope;state:{crops:number}}>();
  constructor(private readonly opts:ScopeOptions){}
  grant(scope:TaskScope,ttlMs=120000){
    for(const [k,v] of this.#entries) if(v.scope.expiresAt!<=Date.now())this.#entries.delete(k);
    if(this.#entries.size>=1024) throw new Error('Too many MCP scopes');
    if(!Number.isFinite(ttlMs)||ttlMs<=0)throw new Error('Invalid scope lifetime');
    const token=randomBytes(32).toString('base64url'), scoped={...scope,pages:structuredClone(scope.pages),references:{...scope.references},expiresAt:Math.min(scope.expiresAt??Infinity,Date.now()+Math.min(ttlMs,300000))};
    this.#entries.set(token,{scope:scoped,state:{crops:0}});return token;
  }
  revoke(token:string){const x=this.#entries.get(token);if(x){x.scope.expiresAt=0;this.#entries.delete(token);}}
  async handle(req:IncomingMessage,res:ServerResponse){
    const token=req.headers.authorization?.match(/^Bearer ([a-zA-Z0-9_-]{43})$/)?.[1], entry=token&&this.#entries.get(token);
    if(!entry||entry.scope.expiresAt!<=Date.now()){res.writeHead(401).end();return;}
    const server=createGradingMcp(entry.scope,this.opts,entry.state);
    const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
    res.once('close',()=>{void server.close().catch(()=>{});});
    await server.connect(transport);
    await transport.handleRequest(req,res);
  }
}
