import { expect,it } from "vitest";
import { decodeBlockObservation } from "./blockObservation.js";
import fixture from "./fixtures/block-observation.json";
it("matches the block-json serializer's independent canonical block fixture",()=>{
 const bytes=Buffer.from(fixture.boc,"base64");
 expect(decodeBlockObservation(bytes,fixture.id)).toMatchObject(fixture.expected);
 expect(()=>decodeBlockObservation(bytes,{...fixture.id,file_hash:"0".repeat(64)})).toThrow(/file hash/);
 expect(()=>decodeBlockObservation(bytes,{...fixture.id,root_hash:"0".repeat(64)})).toThrow(/root hash/);
 expect(()=>decodeBlockObservation(bytes,{...fixture.id,seqno:1})).toThrow(/coordinates/);
});
