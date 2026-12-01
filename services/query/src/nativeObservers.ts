/** Read-only native clients. No shell, application metadata or signing identity. */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, stat, unlink, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ipaddr from "ipaddr.js";
import { InvalidAttributionEvidence, type BlockReader } from "./blockObservation.js";
import type { NetworkObservation, NetworkObserver } from "./validatorGeo.js";
import { normalizedId } from "./validatorStatistics.js";
export type Runner = (binary:string,args:string[])=>Promise<string>;
const execute:Runner = (binary,args)=>new Promise((resolve,reject)=>execFile(binary,args,{timeout:20000,maxBuffer:2*1024*1024,encoding:"utf8",env:{PATH:process.env.PATH,LANG:"C"}},(error,stdout)=>error?reject(new Error("Native observation failed")):resolve(stdout)));
async function clean(path:string):Promise<void>{for(const entry of await readdir(path,{withFileTypes:true})){const p=join(path,entry.name);if(entry.isDirectory())await clean(p);else await unlink(p);}await rmdir(path);}
class Lane {
  private tail=Promise.resolve();
  run<T>(fn:()=>Promise<T>):Promise<T>{const result=this.tail.then(fn);this.tail=result.then(()=>undefined,()=>undefined);return result;}
}
export function nativeBlockReader(binary:string,config:string,runner:Runner=execute):BlockReader {
 const lane=new Lane();
 return id=>lane.run(async()=>{
  if(!Number.isSafeInteger(id.seqno)||id.seqno<1||!Number.isInteger(id.workchain)||! /^-?[0-9]{1,20}$/.test(id.shard))throw new InvalidAttributionEvidence("Invalid block coordinates");
  const root=normalizedId(id.root_hash),file=normalizedId(id.file_hash).toUpperCase();
  const dir=await mkdtemp(join(tmpdir(),"explorer-block-"));
  try {
   await runner(binary,["-C",config,"-D",dir,"-t","15","-c",`getblock (${id.workchain},${BigInt.asUintN(64,BigInt(id.shard)).toString(16).padStart(16,"0")},${id.seqno}):${root}:${file}`]);
   const path=join(dir,...[0,2,4,6].map(i=>file.slice(i,i+2)),`${file}.boc`);
   const size=await stat(path);if(!size.isFile()||size.size>16*1024*1024)throw new InvalidAttributionEvidence("Block exceeds observation bound");
   return await readFile(path);
  } finally {await clean(dir);}
 });
}
export function dhtObserver(binary:string,config:string,port=2380,runner:Runner=execute,clock=()=>Math.floor(Date.now()/1000)):NetworkObserver {
 if(!Number.isInteger(port)||port<1024||port>65535)throw new Error("Invalid DHT client port");
 const lane=new Lane(),cache=new Map<string,{expires:number;value:NetworkObservation|null}>();
 let next=0;
 const save=(id:string,value:NetworkObservation|null,expires:number)=>{if(cache.size>=256&&!cache.has(id))cache.delete(cache.keys().next().value!);cache.set(id,{expires,value});};
 return id=>lane.run(async()=>{
  id=normalizedId(id);const now=clock(),cached=cache.get(id);if(cached&&cached.expires>now)return cached.value;
  // At most one lookup every two seconds, including unsuccessful resolutions.
  if(Date.now()<next)await new Promise(r=>setTimeout(r,next-Date.now()));next=Date.now()+2000;
  const dir=await mkdtemp(join(tmpdir(),"explorer-dht-"));
  try {
   const path=join(dir,"address.json");
   const stdout=await runner(binary,["-C",config,"-p",String(port),"-k",id,"-n","address","-i","0","-t","5","-j",path]);
   const key=stdout.match(/^KEY: ([A-Za-z0-9+/=]+)\s*$/m)?.[1];
   if(!key||createHash("sha256").update(Buffer.from(key,"base64")).digest("hex")!==id)throw new Error("DHT owner differs");
   const size=await stat(path);if(size.size>65536)throw new Error("DHT address list exceeds bound");
   const list=JSON.parse(await readFile(path,"utf8"));
   if(list["@type"]!=="adnl.addressList"||!Array.isArray(list.addrs)||list.addrs.length>64||!Number.isInteger(list.expire_at)||list.expire_at<0)throw new Error("Invalid DHT address list");
   const expires=list.expire_at===0?now+300:Math.min(now+300,list.expire_at);
   if(expires<=now)throw new Error("Expired DHT address list");
   let value:NetworkObservation|null=null;
   for(const a of list.addrs){
    let address:string|undefined;
    if(a["@type"]==="adnl.address.udp"&&Number.isInteger(a.ip)&&a.ip>=-2147483648&&a.ip<=2147483647){const n=a.ip>>>0;address=[n>>>24,(n>>>16)&255,(n>>>8)&255,n&255].join(".");}
    if(a["@type"]==="adnl.address.udp6"&&typeof a.ip==="string"){const bytes=Buffer.from(a.ip,"base64");if(bytes.length===16)address=ipaddr.fromByteArray([...bytes]).toString();}
    if(address&&Number.isInteger(a.port)&&a.port>0&&a.port<=65535&&ipaddr.process(address).range()==="unicast"){value={adnl_id:id,address,port:a.port,observed_at:now,expires_at:expires,source:"verified-dht"};break;}
   }
   save(id,value,expires);return value;
  }catch{save(id,null,now+60);return null;}finally{await clean(dir);}
 });
}
