import { createHash } from "node:crypto";
import { mkdir,writeFile,access } from "node:fs/promises";
import { dirname,join } from "node:path";
import { expect,it,vi } from "vitest";
import { dhtObserver,nativeBlockReader } from "./nativeObservers.js";
import { locate } from "./validatorGeo.js";
import fixture from "./fixtures/block-observation.json";
it("invokes only the fixed read-only lite command and cleans its bounded scratch",async()=>{
 let scratch="";
 const runner=vi.fn(async(binary:string,args:string[])=>{
  expect(binary).toBe("lite-reader");expect(args.slice(0,2)).toEqual(["-C","global-config.json"]);
  scratch=args[3]!;const file=fixture.id.file_hash.toUpperCase();
  const path=join(scratch,...[0,2,4,6].map(i=>file.slice(i,i+2)),file+".boc");await mkdir(dirname(path),{recursive:true});await writeFile(path,Buffer.from(fixture.boc,"base64"));
  expect(args.at(-1)).toContain(`getblock (0,2000000000000000,${fixture.id.seqno}):`);return "";
 });
 expect(await nativeBlockReader("lite-reader","global-config.json",runner)(fixture.id)).toEqual(Buffer.from(fixture.boc,"base64"));
 await expect(access(scratch)).rejects.toThrow();expect(runner).toHaveBeenCalledTimes(1);
});
it("resolves signed-owner network addresses, caches them, and works without geo databases",async()=>{
 const key=Buffer.alloc(36,4),id=createHash("sha256").update(key).digest("hex");
 let now=100,wrong=false;
 const runner=vi.fn(async(_binary:string,args:string[])=>{
  expect(args.slice(4,10)).toEqual(["-k",id,"-n","address","-i","0"]);
  await writeFile(args.at(-1)!,JSON.stringify({"@type":"adnl.addressList",expire_at:0,addrs:[{"@type":"adnl.address.udp",ip:0x08080404,port:30001}]}));
  return `KEY: ${(wrong?Buffer.alloc(36):key).toString("base64")}\n`;
 });
 const observer=dhtObserver("resolver","global-config.json",2380,runner,()=>now);
 const result=await locate(id,observer,undefined,()=>now);
 expect(result).toMatchObject({public_address:[8,8,4,4].join("."),public_port:30001,country:null,database:"not installed"});
 await observer(id);expect(runner).toHaveBeenCalledTimes(1);
 now=401;wrong=true;expect(await observer(id)).toBeNull();expect(runner).toHaveBeenCalledTimes(2);
});
it("fails closed on resolver errors and malformed/expired lists",async()=>{
 const key=Buffer.alloc(36,5),id=createHash("sha256").update(key).digest("hex");
 for(const list of [{"@type":"wrong"},{"@type":"adnl.addressList",expire_at:90,addrs:[]}]){
  const observer=dhtObserver("resolver","config",2380,async(_b,args)=>{await writeFile(args.at(-1)!,JSON.stringify(list));return `KEY: ${key.toString("base64")}\n`;},()=>100);
  expect(await observer(id)).toBeNull();
 }
 expect(await dhtObserver("resolver","config",2380,async()=>{throw new Error("unavailable");})(id)).toBeNull();
});
