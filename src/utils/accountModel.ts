// Readable names for the account models the node reports. The node's code
// stays visible beside the name, so nothing is lost when a model is new.
const ACCOUNT_MODEL_NAMES: Record<string, string> = {
  "default.wallet.v1": "Standard wallet",
  "advanced.wallet.highload": "Highload wallet",
  "advanced.wallet.pq_highload": "Post-quantum highload wallet",
  "advanced.wallet.multisig": "Multisig wallet",
  "advanced.wallet.restricted": "Restricted wallet",
  "advanced.wallet.session": "Session wallet",
  "advanced.wallet.quantum": "Post-quantum wallet",
  "advanced.wallet.quantum_self_pay": "Post-quantum wallet (self-paying)",
  "advanced.auth_module.quantum": "Post-quantum authorization module",
  "advanced.fee_vault.quantum": "Post-quantum fee vault",
  "contract.agent.account": "Agent account",
  "contract.pool.nominator": "Nominator pool",
  "advanced.unknown": "Smart contract",
  "unknown.wallet": "Wallet of an unrecognized type",
  "state.active": "Active account without code",
  "state.uninitialized": "Not deployed",
  "state.frozen": "Frozen account",
  unknown: "Unclassified account",
};

/** A readable account model name; an unlisted model is shown as reported. */
export function accountModelName(model: string | null | undefined): string {
  if (!model) return "Not classified by the node";
  return ACCOUNT_MODEL_NAMES[model] ?? model;
}
