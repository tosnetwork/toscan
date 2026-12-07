import { expect, it } from "vitest";
import { accountModelName } from "./accountModel";

it("names every account model the node reports and shows a new one as reported", () => {
  expect(accountModelName("advanced.unknown")).toBe("Smart contract");
  expect(accountModelName("default.wallet.v1")).toBe("Standard wallet");
  expect(accountModelName("contract.pool.nominator")).toBe("Nominator pool");
  expect(accountModelName("state.uninitialized")).toBe("Not deployed");
  expect(accountModelName("advanced.wallet.future_kind")).toBe("advanced.wallet.future_kind");
  expect(accountModelName(undefined)).toBe("Not classified by the node");
  // The node's full list: none may fall through to its raw code.
  for (const model of ["default.wallet.v1","advanced.wallet.highload","advanced.wallet.pq_highload","advanced.wallet.multisig","advanced.wallet.restricted","advanced.wallet.session","advanced.wallet.quantum","advanced.wallet.quantum_self_pay","advanced.auth_module.quantum","advanced.fee_vault.quantum","contract.agent.account","contract.pool.nominator","advanced.unknown","unknown.wallet","state.active","state.uninitialized","state.frozen","unknown"])
    expect(accountModelName(model)).not.toBe(model);
});
