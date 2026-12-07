/**
 * Names the chain's own system contracts from configuration, so their pages
 * and search show "Elector contract" instead of an anonymous address. Only
 * addresses the chain itself names in configuration are labelled.
 */
import { Cell } from "@ton/core";
import type { TosRpc } from "./rpc.js";

export interface SystemLabel {
  address: string;
  label: string;
  category: "system";
  source: string;
}

/** Configuration parameters that hold a masterchain account id. */
export const SYSTEM_CONTRACT_PARAMS = [
  { param: 0, label: "Config contract" },
  { param: 1, label: "Elector contract" },
] as const;

/** A config parameter that is one 256-bit masterchain account id. */
export function accountFromParam(bytes: string): string {
  const roots = Cell.fromBoc(Buffer.from(bytes, "base64"));
  if (roots.length !== 1) throw new Error("Config parameter is not one cell");
  const slice = roots[0]!.beginParse();
  if (slice.remainingBits !== 256 || slice.remainingRefs !== 0) throw new Error("Config parameter is not an account id");
  return `-1:${slice.loadBuffer(32).toString("hex")}`;
}

export async function readSystemLabels(rpc: TosRpc, seqno: number): Promise<SystemLabel[]> {
  const labels: SystemLabel[] = [];
  for (const { param, label } of SYSTEM_CONTRACT_PARAMS) {
    const answer = await rpc.call<{ config?: { bytes?: string } }>("getConfigParam", { param, seqno });
    if (!answer.config?.bytes) throw new Error(`Config parameter ${param} missing`);
    labels.push({ address: accountFromParam(answer.config.bytes), label, category: "system", source: `chain: config param ${param} at masterchain ${seqno}` });
  }
  if (new Set(labels.map((entry) => entry.address)).size !== labels.length) throw new Error("System contracts share an address");
  return labels;
}
