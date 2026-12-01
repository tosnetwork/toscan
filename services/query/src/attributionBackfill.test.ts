import { afterEach,expect,it,vi } from "vitest";
import { AttributionBackfill, type AttributionJob } from "./attributionBackfill.js";
import { TosRpc } from "./rpc.js";
import type { ProjectionDb } from "./db.js";
import type { AttributionResult } from "./blockObservation.js";
import fixture from "./fixtures/block-observation.json";
afterEach(()=>vi.unstubAllGlobals());
function store(){
 let now=100,status="unavailable",due=0,attempts=0,claim="";
 const results:AttributionResult[]=[];
 const db={claimAttribution:vi.fn(async(token:string,time:number)=>{
  if(status!=="unavailable"||time<due)return null;
  claim=token;attempts++;due=time+300;
  return {...fixture.id,gen_utime:fixture.expected.gen_utime,attribution_claim:claim,attribution_attempts:attempts};
 }),finishAttribution:vi.fn(async(job:AttributionJob,result:AttributionResult,retry:number)=>{
  expect(job.attribution_claim).toBe(claim);results.push(result);status=result.attribution_status;due=status==="unavailable"?retry:0;return true;
 })} as unknown as ProjectionDb;
 return {db,results,get now(){return now;},set now(value:number){now=value;},get due(){return due;}};
}
it("retries unavailable attribution after backoff and recovers without reindexing transactions",async()=>{
 const s=store();let available=false;
 const reader=vi.fn(async()=>{if(!available)throw Object.assign(new Error("not installed"),{code:"ENOENT"});return Buffer.from(fixture.boc,"base64");});
 const rpc=new TosRpc({baseUrl:"http://node",blockReader:reader});
 const worker=new AttributionBackfill(s.db,rpc,()=>s.now);
 await worker.cycle();expect(s.results[0]).toMatchObject({attribution_status:"unavailable",creator_id:null});expect(s.due).toBe(160);
 s.now=159;await worker.cycle();expect(reader).toHaveBeenCalledTimes(1);
 s.now=160;available=true;await worker.cycle();
 expect(s.results.at(-1)).toMatchObject({attribution_status:"available",creator_id:fixture.expected.creator_id,software_version:fixture.expected.software.version});
 expect(reader).toHaveBeenCalledTimes(2);
});
it("refuses invalid evidence for attribution only and never retries it as unavailable",async()=>{
 const s=store(),reader=vi.fn(async()=>Buffer.from("invalid block"));
 const rpc=new TosRpc({baseUrl:"http://node",blockReader:reader});
 const worker=new AttributionBackfill(s.db,rpc,()=>s.now);
 await worker.cycle();expect(s.results[0]).toMatchObject({attribution_status:"invalid",creator_id:null,production_set_hash:null});
 s.now=10000;await worker.cycle();expect(reader).toHaveBeenCalledTimes(1);
});
it("bounds a pass to four jobs and alternates fresh and retry preference",async()=>{
 const preferences:boolean[]=[];
 const db={claimAttribution:vi.fn(async(token:string,_now:number,retry:boolean)=>{preferences.push(retry);return {...fixture.id,gen_utime:fixture.expected.gen_utime,attribution_claim:token,attribution_attempts:1};}),finishAttribution:async()=>true} as unknown as ProjectionDb;
 const reader=vi.fn(async()=>{throw new Error("offline");});
 const worker=new AttributionBackfill(db,new TosRpc({baseUrl:"http://node",blockReader:reader}),()=>100);
 await worker.cycle();expect(reader).toHaveBeenCalledTimes(4);expect(preferences).toEqual([false,true,false,true]);
});
it("starts no backfill when disabled and prevents concurrent passes",async()=>{
 const s=store();await new AttributionBackfill(s.db,new TosRpc({baseUrl:"http://node"})).cycle();expect(s.db.claimAttribution).not.toHaveBeenCalled();
 let finish!:(value:Buffer)=>void;
 const reader=vi.fn(()=>new Promise<Buffer>(resolve=>{finish=resolve;}));
 const worker=new AttributionBackfill(s.db,new TosRpc({baseUrl:"http://node",blockReader:reader}),()=>100);
 const first=worker.cycle();await vi.waitFor(()=>expect(reader).toHaveBeenCalledTimes(1));
 await worker.cycle();expect(reader).toHaveBeenCalledTimes(1);
 finish(Buffer.from("invalid"));await first;
});
it("does not write a late result after the worker is aborted",async()=>{
 const s=store(),abort=new AbortController();
 const rpc=new TosRpc({baseUrl:"http://node",blockReader:async()=>{abort.abort();return Buffer.from(fixture.boc,"base64");}});
 await new AttributionBackfill(s.db,rpc,()=>100).cycle(abort.signal);
 expect(s.db.finishAttribution).not.toHaveBeenCalled();
});
