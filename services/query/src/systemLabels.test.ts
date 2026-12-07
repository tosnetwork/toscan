import { beginCell } from "@ton/core";
import { expect, it } from "vitest";
import { accountFromParam, readSystemLabels } from "./systemLabels.js";
import type { TosRpc } from "./rpc.js";

const param = (hex: string) => beginCell().storeBuffer(Buffer.from(hex, "hex")).endCell().toBoc().toString("base64");
const CONFIG = "5".repeat(64), ELECTOR = "3".repeat(64);

it("reads a masterchain account id from a config parameter and refuses anything else", () => {
  expect(accountFromParam(param(ELECTOR))).toBe(`-1:${ELECTOR}`);
  expect(() => accountFromParam(param("33"))).toThrow(/not an account id/);
  expect(() => accountFromParam(beginCell().storeBuffer(Buffer.from(ELECTOR, "hex")).storeBit(true).endCell().toBoc().toString("base64"))).toThrow(/not an account id/);
  expect(() => accountFromParam(beginCell().storeBuffer(Buffer.from(ELECTOR, "hex")).storeRef(beginCell().endCell()).endCell().toBoc().toString("base64"))).toThrow(/not an account id/);
});

it("names the config and elector contracts at the given block, and refuses missing or shared addresses", async () => {
  const calls: unknown[] = [];
  const rpc = (answers: Record<number, string | undefined>) => ({
    call: async (_method: string, params: { param: number; seqno: number }) => { calls.push(params); return { config: answers[params.param] === undefined ? undefined : { bytes: answers[params.param] } }; },
  }) as unknown as TosRpc;
  expect(await readSystemLabels(rpc({ 0: param(CONFIG), 1: param(ELECTOR) }), 42)).toEqual([
    { address: `-1:${CONFIG}`, label: "Config contract", category: "system", source: "chain: config param 0 at masterchain 42" },
    { address: `-1:${ELECTOR}`, label: "Elector contract", category: "system", source: "chain: config param 1 at masterchain 42" },
  ]);
  expect(calls).toEqual([{ param: 0, seqno: 42 }, { param: 1, seqno: 42 }]);
  await expect(readSystemLabels(rpc({ 0: param(CONFIG) }), 42)).rejects.toThrow(/parameter 1 missing/);
  await expect(readSystemLabels(rpc({ 0: param(CONFIG), 1: param(CONFIG) }), 42)).rejects.toThrow(/share an address/);
});
