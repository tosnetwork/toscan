import type { ValidatorMember } from "../services/query/src/types.js";
import { bytes } from "../services/query/src/pq.js";

const suites = [
  { name: "mldsa44", id: 1, publicKeyBytes: 1312 },
  { name: "mldsa65", id: 6, publicKeyBytes: 1952 },
  { name: "mldsa87", id: 5, publicKeyBytes: 2592 },
];

export function requireConsensusSuites(members: ValidatorMember[], expected = "mldsa44"): number[] {
  const required = new Set<number>();
  for (const name of expected.split(",")) {
    const suite = suites.find((entry) => entry.name === name);
    if (!suite) throw new Error(`Unknown suite ${JSON.stringify(name)}`);
    if (required.has(suite.id)) throw new Error(`Repeated expected suite ${name}`);
    required.add(suite.id);
  }
  const observed = new Set<number>();
  for (const member of members) {
    const suite = suites.find((entry) => entry.id === member.algorithm_id);
    if (!suite || member.public_key !== null ||
        !bytes(member.validator_id, 32, 32) || !bytes(member.key_id, 32, 32)) {
      throw new Error("Expected a PQ validator descriptor with a supported suite and key identity");
    }
    if (!bytes(member.pq_public_key, suite.publicKeyBytes, suite.publicKeyBytes)) {
      throw new Error(`Malformed PQ public key for suite ${suite.id}`);
    }
    observed.add(suite.id);
  }
  if (required.size !== observed.size || [...required].some((suite) => !observed.has(suite))) {
    throw new Error(`Unexpected consensus suite set: expected ${[...required]}, observed ${[...observed]}`);
  }
  return [...observed].sort((left, right) => left - right);
}
