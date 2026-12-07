import { afterEach,expect,it,vi } from "vitest";
import { AttributionBackfill, STATE_NOT_RETAINED_RETRY_SECONDS, type AttributionJob } from "./attributionBackfill.js";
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
it("retries a block whose pre-state the node has pruned only once a day",async()=>{
 const s=store();
 const rpc=new TosRpc({baseUrl:"http://node",blockReader:async()=>Buffer.from(fixture.boc,"base64")});
 vi.spyOn(rpc,"attributeBlock").mockResolvedValue({attribution_status:"unavailable",creator_id:null,production_set_hash:null,software_version:null,software_capabilities:null,state_not_retained:true});
 await new AttributionBackfill(s.db,rpc,()=>s.now).cycle();
 expect(s.due).toBe(100+STATE_NOT_RETAINED_RETRY_SECONDS);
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
 expect(await worker.cycle()).toBe(4);expect(reader).toHaveBeenCalledTimes(4);expect(preferences).toEqual([false,true,false,true]);
});
it("fills a pass from the other queue when the preferred one has nothing due, and reports an idle pass",async()=>{
 for(const due of ["retry","fresh"] as const){
  const preferences:boolean[]=[];
  const db={claimAttribution:vi.fn(async(token:string,_now:number,retry:boolean)=>{preferences.push(retry);return retry===(due==="retry")?{...fixture.id,gen_utime:fixture.expected.gen_utime,attribution_claim:token,attribution_attempts:1}:null;}),finishAttribution:async()=>true} as unknown as ProjectionDb;
  const reader=vi.fn(async()=>{throw new Error("offline");});
  const worker=new AttributionBackfill(db,new TosRpc({baseUrl:"http://node",blockReader:reader}),()=>100);
  // Only one queue has work, yet the pass still finishes four blocks.
  expect(await worker.cycle()).toBe(4);expect(reader).toHaveBeenCalledTimes(4);
  expect(preferences).toEqual(due==="retry"?[false,true,true,false,true,true]:[false,true,false,false,true,false]);
 }
 const preferences:boolean[]=[];
 const empty={claimAttribution:vi.fn(async(_token:string,_now:number,retry:boolean)=>{preferences.push(retry);return null;}),finishAttribution:vi.fn()} as unknown as ProjectionDb;
 expect(await new AttributionBackfill(empty,new TosRpc({baseUrl:"http://node",blockReader:async()=>Buffer.from("")}),()=>100).cycle()).toBe(0);
 expect(preferences).toEqual([false,true]);
});
it("waits between passes only when a pass found nothing",async()=>{
 const abort=new AbortController();
 const worker=new AttributionBackfill({} as ProjectionDb,new TosRpc({baseUrl:"http://node",blockReader:async()=>Buffer.from("")}),()=>100);
 const passes=[4,4,0,4];let calls=0;
 vi.spyOn(worker,"cycle").mockImplementation(async()=>{const done=passes[calls++]??0;if(calls>=passes.length)abort.abort();return done;});
 const started=performance.now();
 await worker.run(abort.signal);
 const elapsed=performance.now()-started;
 // One 250 ms wait after the idle pass; waiting after every pass would take 750 ms.
 expect(calls).toBe(4);
 expect(elapsed).toBeGreaterThanOrEqual(240);
 expect(elapsed).toBeLessThan(600);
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
