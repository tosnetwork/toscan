/** Durable bounded enrichment; never runs under the core projection lease. */
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import type { BlockId } from "./types.js";
import type { ProjectionDb } from "./db.js";
import type { TosRpc } from "./rpc.js";
/** Retry interval for a block whose preceding state the node has pruned. */
export const STATE_NOT_RETAINED_RETRY_SECONDS=86_400;
export interface AttributionJob extends BlockId {gen_utime:number;attribution_attempts:number;attribution_claim:string}
export class AttributionBackfill {
 private busy=false;
 constructor(private db:ProjectionDb,private rpc:TosRpc,private clock=()=>Math.floor(Date.now()/1000)){}
 /** Runs one bounded pass and returns the number of blocks it finished. */
 async cycle(signal?:AbortSignal):Promise<number>{
  if(this.busy || !this.rpc.attributionEnabled || signal?.aborted)return 0;
  this.busy=true;
  let done=0;
  try{
   for(let i=0;i<4 && !signal?.aborted;i++){
    // Alternate fresh and retry work so neither category starves the other.
    // When the preferred one has nothing due, take the other rather than end
    // the pass: new blocks arrive about once a second, so the fresh queue is
    // usually empty and would otherwise stall a backlog of retries.
    const preferRetry=i%2===1;
    const job=await this.db.claimAttribution(randomUUID(),this.clock(),preferRetry)
      ?? (signal?.aborted ? null : await this.db.claimAttribution(randomUUID(),this.clock(),!preferRetry));
    if(!job || signal?.aborted)break;
    const result=await this.rpc.attributeBlock(job);
    if(signal?.aborted)return done;
    if(!Number.isInteger(job.attribution_attempts)||job.attribution_attempts<1||job.attribution_attempts>16)throw new Error("Invalid attribution attempt count");
    const backoff=result.state_not_retained ? STATE_NOT_RETAINED_RETRY_SECONDS : Math.min(3600,60*2**Math.min(job.attribution_attempts-1,6));
    await this.db.finishAttribution(job,result,this.clock()+backoff);
    done++;
   }
  }finally{this.busy=false;}
  return done;
 }
 async run(signal:AbortSignal):Promise<void>{
  if(!this.rpc.attributionEnabled)return;
  while(!signal.aborted){
   let idle=true;
   try{idle=await this.cycle(signal)===0;}catch{if(!signal.aborted)console.warn("Optional block attribution backfill unavailable");}
   // Wait only when there was nothing to do; a busy backlog continues at
   // once, paced by the RPC budget and the single block reader.
   await delay(idle?250:0,undefined,{signal}).catch(()=>undefined);
  }
 }
}
