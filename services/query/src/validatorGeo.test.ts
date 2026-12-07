import { expect, it, vi } from "vitest";
import { locate, openGeo, requireLiteMetadata, type NetworkObservation } from "./validatorGeo.js";
const publicIp=[8,8,4,4].join(".");
it("uses only a matching verified network observation, never application addresses",async()=>{
  const city=vi.fn(()=>({country:{iso_code:"AA"},city:{names:{en:"Synthetic city"}}}));
  const asn=vi.fn(()=>({autonomous_system_number:64500,autonomous_system_organization:"Synthetic provider"}));
  const applications={address:"127.0.0.1",country:"FORGED"};
  expect(applications.country).toBe("FORGED");
  const applicantSource=async()=>({...applications,address:publicIp,source:"application",adnl_id:"adnl",observed_at:90,expires_at:110}) as unknown as NetworkObservation;
  await expect(locate("adnl",applicantSource,{city,asn},()=>100)).rejects.toThrow(/Unbound/);
  expect(await locate("adnl",undefined,{city,asn},()=>100)).toBeNull();
  expect(city).not.toHaveBeenCalled();
  const network=vi.fn(async()=>({source:"verified-dht" as const,adnl_id:"adnl",address:publicIp,observed_at:90,expires_at:110}));
  expect(await locate("adnl",network,{city,asn},()=>100)).toMatchObject({public_address:publicIp,country:"AA",city:"Synthetic city",asn:64500,provider:"Synthetic provider",data_center:null,license:"CC BY 4.0"});
  expect(city).toHaveBeenCalledWith(publicIp);
  await expect(locate("another",network,{city,asn},()=>100)).rejects.toThrow(/Unbound/);
  await expect(locate("adnl",network,{city,asn},()=>111)).rejects.toThrow(/expired/);
  const privateNetwork=async()=>({...await network(),address:"127.0.0.1"});
  await expect(locate("adnl",privateNetwork,{city,asn},()=>100)).rejects.toThrow(/public unicast/);
});
it("requires both offline databases and has no online lookup fallback",async()=>{
  expect(await openGeo()).toBeUndefined();
  await expect(openGeo("city-only")).rejects.toThrow(/Both/);
});

it("does not label an unrelated database with the Lite licence",()=>{
 expect(()=>requireLiteMetadata("DBIP-City-Lite","DBIP-ASN-Lite")).not.toThrow();
 expect(()=>requireLiteMetadata("Other-City","Other-ASN")).toThrow(/licence/);
 // The December 2026 Lite ASN file names its compatible record layout.
 expect(()=>requireLiteMetadata("DBIP-City-Lite","DBIP-ASN-Lite (compat=GeoLite2-ASN)")).not.toThrow();
 expect(()=>requireLiteMetadata("DBIP-City-Lite (compat=GeoLite2-City)","DBIP-ASN-Lite")).not.toThrow();
 for(const asn of ["DBIP-ASN (compat=GeoLite2-ASN)","DBIP-ASN-Lite (compat=GeoLite2-ASN) extra","DBIP-ASN-Lite(compat=GeoLite2-ASN)","DBIP-ASN-Lite (paid=yes)","GeoLite2-ASN","DBIP-ASN-Lite (compat=)"])
  expect(()=>requireLiteMetadata("DBIP-City-Lite",asn)).toThrow(/licence/);
});

it("samples the clock after lookup and preserves expiry and bounded future-skew refusals",async()=>{
 let now=100;
 const lookup=async()=>{await Promise.resolve();now=110;return {source:"verified-dht" as const,adnl_id:"adnl",address:publicIp,observed_at:108,expires_at:200};};
 expect(await locate("adnl",lookup,undefined,()=>now)).toMatchObject({observed_at:108});
 const skewed=async()=>({...await lookup(),observed_at:115});
 expect(await locate("adnl",skewed,undefined,()=>now)).toMatchObject({observed_at:115});
 await expect(locate("adnl",async()=>({...await lookup(),observed_at:116}),undefined,()=>now)).rejects.toThrow(/Unbound/);
 await expect(locate("adnl",async()=>({...await lookup(),expires_at:110}),undefined,()=>now)).rejects.toThrow(/expired/);
});
