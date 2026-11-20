import type {Dispatch} from '@hongbi/grading-core';
import type {ExecutionTrace} from '@hongbi/schema';

export type Usage=ExecutionTrace['token_usage'];
export type PaidResult={usage:Usage|null;ok:boolean;response?:unknown;retryAfterMs?:number;cooldownRecorded?:boolean;validation_error?:boolean;decode_error?:boolean};
// The sender supplies actual I/O to the dispatch gate after local preflight.
export type PaidCall=<T>(send:(requestId:string,dispatch:Dispatch)=>Promise<T>,record:(value:T)=>PaidResult,signal?:AbortSignal)=>Promise<T>;
export class CallStopped extends Error {}
export class Deadline extends Error {}
export function questionScope<T extends {deadlineAt?:number;signal?:AbortSignal;timeoutMs?:number;thinking?:string}>(i:T){
  const deadlineAt=i.deadlineAt??Date.now()+(i.timeoutMs??(i.thinking==='high'?150000:90000));
  const remaining=deadlineAt-Date.now(),deadline=remaining<=0?AbortSignal.abort(new DOMException('Question deadline elapsed','TimeoutError')):AbortSignal.timeout(remaining);
  return {...i,deadlineAt,signal:i.signal?AbortSignal.any([i.signal,deadline]):deadline};
}
export const deadlineElapsed=(signal:AbortSignal,deadlineAt:number)=>signal.reason?.name==='TimeoutError'||Date.now()>=deadlineAt;
export async function abortable<T>(promise:Promise<T>,signal:AbortSignal):Promise<T>{let stop!:()=>void;
  try{return await Promise.race([promise,new Promise<never>((_,reject)=>{stop=()=>reject(signal.reason);signal.addEventListener('abort',stop,{once:true});if(signal.aborted)stop();})]);}
  finally{signal.removeEventListener('abort',stop);}
}
