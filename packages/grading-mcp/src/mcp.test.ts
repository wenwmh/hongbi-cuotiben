import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { PyToolsClient, LocalFsStorageAdapter } from '@hongbi/grading-core';
import { createGradingLink, TaskScopeRegistry } from './index.js';
import type { TaskScope } from './index.js';
import sharp from 'sharp';
it('MCP lists six real tools; scope rejects wrong pages, traversal, references and crop overruns over in-memory, HTTP and stdio',async()=>{
 const root=await mkdtemp(join(tmpdir(),'mcp-test-')),storage=new LocalFsStorageAdapter(root),py=new PyToolsClient(process.env.TEST_PY_URL??'http://127.0.0.1:1');
 const jpeg=await sharp({create:{width:100,height:80,channels:3,background:'#bababa'}}).jpeg().toBuffer();await storage.put('a.jpg',jpeg);
 let locked=false;const scope:TaskScope={submissionId:'s',questionId:'q',pages:[{id:'p',submissionId:'s',page:1,previewKey:'a.jpg',fullKey:'a.jpg',width:100,height:80,rotation:0,matrix:[1,0,0,1,0,0],sourceIndex:0,sourcePage:1}],references:{teacher:'a.jpg'},phase:()=>locked?'VERIFY_AND_GRADE':'BLIND_READ',maxCrops:2,artifactPrefix:'trace/q'};
 const link=createGradingLink(scope,{storage,py}),registry=new TaskScopeRegistry({storage,py}),bearer=registry.grant(scope);
 const web=createServer((req,res)=>{void registry.handle(req,res).catch(()=>{if(!res.headersSent)res.writeHead(500);res.end();});});
 await new Promise<void>(r=>web.listen(0,'127.0.0.1',r));const address=web.address();if(!address||typeof address==='string')throw new Error('No address');const url=new URL('http://127.0.0.1:'+address.port+'/mcp');
 const client=()=>new Client({name:'test-client',version:'1.0.0'});const c=client(), h=client(), s=client();
 const args={page:1,bbox:[0,0,500,500]};
 try{
   await link.start();await c.connect(link.client);expect((await c.listTools()).tools).toHaveLength(6);
   expect((await c.callTool({name:'view_page',arguments:{page:2}})).isError).toBe(true);
   expect((await c.callTool({name:'compare_visual',arguments:{student:args,reference_asset_id:'teacher'}})).isError).toBe(true);
   const crop=await c.callTool({name:'crop_and_zoom',arguments:args});expect(crop.structuredContent).toMatchObject({width:100,height:80});expect(crop.content).toEqual(expect.arrayContaining([expect.objectContaining({type:'image'})]));
   locked=true;expect((await c.callTool({name:'compare_visual',arguments:{student:args,reference_asset_id:'teacher'}})).isError).not.toBe(true);
   expect((await c.callTool({name:'crop_and_zoom',arguments:args})).isError).toBe(true);
   if(process.env.TEST_PY_URL){
     const math=await c.callTool({name:'verify_math_equivalence',arguments:{student_latex:'1+1',reference_latex:'2'}});expect(math.structuredContent).toMatchObject({equivalent:true});
     const script=await c.callTool({name:'run_sympy_check',arguments:{script:'x = 2 + 3\nprint(x)'}});expect(script.structuredContent).toMatchObject({stdout:'5',values:{x:'5'}});
   }
   expect((await fetch(url,{method:'POST'})).status).toBe(401);
   await h.connect(new StreamableHTTPClientTransport(url,{requestInit:{headers:{Authorization:'Bearer '+bearer}}}));expect((await h.listTools()).tools).toHaveLength(6);
   expect((await h.callTool({name:'view_page',arguments:{page:1}})).structuredContent).toMatchObject({width:100});
   expect((await h.callTool({name:'compare_visual',arguments:{student:args,reference_asset_id:'../teacher'}})).isError).toBe(true);
   expect((await h.callTool({name:'view_page',arguments:{page:2}})).isError).toBe(true);
   if(process.env.TEST_PY_URL)expect((await h.callTool({name:'enhance_crop',arguments:{...args,mode:'grayscale'}})).structuredContent).toMatchObject({width:50,height:40});
   await h.callTool({name:'crop_and_zoom',arguments:args});
   if(process.env.TEST_PY_URL)expect((await h.callTool({name:'crop_and_zoom',arguments:args})).isError).toBe(true);
   registry.revoke(bearer);expect((await fetch(url,{method:'POST',headers:{Authorization:'Bearer '+bearer}})).status).toBe(401);
   await s.connect(new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('../dist/stdio.js',import.meta.url))],env:{HONGBI_TASK_SCOPE:JSON.stringify({submissionId:'s',questionId:'q',pages:scope.pages,expiresAt:Date.now()+60000,storageRoot:root,pyUrl:py.url})},stderr:'pipe'}));
   expect((await s.callTool({name:'view_page',arguments:{page:1}})).structuredContent).toMatchObject({width:100});
   expect((await s.callTool({name:'compare_visual',arguments:{student:args,reference_asset_id:'teacher'}})).isError).toBe(true);
   await s.close();
   await s.connect(new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('../dist/stdio.js',import.meta.url))],env:{HONGBI_TASK_SCOPE:JSON.stringify({submissionId:'s',questionId:'q',pages:scope.pages,expiresAt:Date.now()+60000,storageRoot:root,pyUrl:py.url,phase:'VERIFY_AND_GRADE',references:scope.references})},stderr:'pipe'}));
   expect((await s.callTool({name:'compare_visual',arguments:{student:args,reference_asset_id:'teacher'}})).structuredContent).toMatchObject({width:1920});
 }finally{await Promise.allSettled([c.close(),h.close(),s.close(),link.close()]);registry.revoke(bearer);web.closeAllConnections();await new Promise<void>(r=>web.close(()=>r()));await rm(root,{recursive:true,force:true});}
});
