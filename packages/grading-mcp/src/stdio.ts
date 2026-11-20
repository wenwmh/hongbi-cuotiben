import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { id, pageAsset, z } from '@hongbi/schema';
import { LocalFsStorageAdapter, PyToolsClient } from '@hongbi/grading-core';
import { createGradingMcp } from './index.js';
const config=z.object({submissionId:id,questionId:id,pages:z.array(pageAsset).min(1).max(200),expiresAt:z.number().int(),storageRoot:z.string().min(1),pyUrl:z.url(),phase:z.enum(['BLIND_READ','VERIFY_AND_GRADE']).default('BLIND_READ'),references:z.record(id,z.string()).default({})}).parse(JSON.parse(process.env.HONGBI_TASK_SCOPE??'null'));
// The trusted launcher may start a fresh Phase B process only after committing the lock.
// No client tool can switch phases or provide file paths; Pi uses a live in-process callback.
if(config.expiresAt<=Date.now()||config.expiresAt>Date.now()+300000) throw new Error('Invalid task scope expiration');
const server=createGradingMcp({...config,phase:()=>config.phase},{storage:new LocalFsStorageAdapter(config.storageRoot),py:new PyToolsClient(config.pyUrl)});
await server.connect(new StdioServerTransport());
