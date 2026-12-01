/** Durable bounded enrichment; never runs under the core projection lease. */
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import type { BlockId } from "./types.js";
import type { ProjectionDb } from "./db.js";
import type { TosRpc } from "./rpc.js";
export interface AttributionJob extends BlockId {gen_utime:number;attribution_attempts:number;attribution_claim:string}
export class AttributionBackfill {
 private busy=false;
 constructor(private db:ProjectionDb,private rpc:TosRpc,private clock=()=>Math.floor(Date.now()/1000)){}
 async cycle(signal?:AbortSignal):Promise<void>{
  if(this.busy || !this.rpc.attributionEnabled || signal?.aborted)return;
  this.busy=true;
  try{
   for(let i=0;i<4 && !signal?.aborted;i++){
    // Alternate fresh and retry work so neither category starves the other.
    const job=await this.db.claimAttribution(randomUUID(),this.clock(),i%2===1);
    if(!job || signal?.aborted)break;
    const result=await this.rpc.attributeBlock(job);
    if(signal?.aborted)return;
    if(!Number.isInteger(job.attribution_attempts)||job.attribution_attempts<1||job.attribution_attempts>16)throw new Error("Invalid attribution attempt count");
    const backoff=Math.min(3600,60*2**Math.min(job.attribution_attempts-1,6));
    await this.db.finishAttribution(job,result,this.clock()+backoff);
   }
  }finally{this.busy=false;}
 }
 async run(signal:AbortSignal):Promise<void>{
  if(!this.rpc.attributionEnabled)return;
  while(!signal.aborted){
   try{await this.cycle(signal);}catch{if(!signal.aborted)console.warn("Optional block attribution backfill unavailable");}
   await delay(250,undefined,{signal}).catch(()=>undefined);
  }
 }
}
