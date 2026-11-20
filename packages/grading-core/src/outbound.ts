import {setTimeout as delay} from 'node:timers/promises';

// The callback must hand I/O to the transport synchronously. The admission
// lock covers that handoff, not the lifetime of the HTTP request.
export type Dispatch = (<T>(send:()=>Promise<T>,signal?:AbortSignal,check?:()=>Promise<void>)=>Promise<T>) & {onRateLimitHeader?:(ms:number)=>void};
export interface OutboundCoordinator {
  run<T>(id:string,fn:(signal:AbortSignal)=>Promise<T>,signal?:AbortSignal):Promise<T>;
  slow(id:string,ms:number):Promise<void>;
  remainingCooldown(id:string,signal:AbortSignal):Promise<number>;
}
export class LocalProviderLimiter implements OutboundCoordinator {
  private held=new Map<string,number>();private cooldown=new Map<string,number>();
  constructor(private concurrency=2){}
  async remainingCooldown(id:string,signal:AbortSignal){signal.throwIfAborted();return Math.max(0,(this.cooldown.get(id)??0)-Date.now());}
  async slow(id:string,ms:number){this.cooldown.set(id,Math.max(this.cooldown.get(id)??0,Date.now()+ms));}
  async run<T>(id:string,fn:(signal:AbortSignal)=>Promise<T>,signal=new AbortController().signal){
    while((this.cooldown.get(id)??0)>Date.now()||(this.held.get(id)??0)>=this.concurrency)await delay(100,undefined,{signal});
    signal.throwIfAborted();this.held.set(id,(this.held.get(id)??0)+1);
    try{return await fn(signal);}finally{const n=this.held.get(id)!-1;if(n)this.held.set(id,n);else this.held.delete(id);}
  }
}
