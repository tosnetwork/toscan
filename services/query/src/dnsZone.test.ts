import { expect, it } from "vitest";
import { parseDnsZone } from "./db.js";

const ROOT = `-1:${"AB".repeat(32)}`, COLLECTION = `0:${"cd".repeat(32)}`;

it("accepts the source's zone status in its documented shapes", () => {
  expect(parseDnsZone({ state: "resolved", code: null, reason: null, root: ROOT, collection: COLLECTION, mc_seqno: 7 }, 99))
    .toEqual({ state: "resolved", code: null, reason: null, root: ROOT.toLowerCase(), collection: COLLECTION, mc_seqno: 7, observed_at: 99 });
  expect(parseDnsZone({ state: "unavailable", code: "dns_root_not_configured", reason: "ConfigParam 4 is absent", root: null, collection: null, mc_seqno: 0 }, 1))
    .toMatchObject({ state: "unavailable", code: "dns_root_not_configured", root: null });
  // Fields the source omits read as null.
  expect(parseDnsZone({ state: "unavailable", code: "dns_zone_read_failed", mc_seqno: 3 }, 1)).toMatchObject({ reason: null, root: null, collection: null });
});

it("reads anything else as unknown rather than showing it", () => {
  const base = { state: "unavailable", code: "dns_root_not_deployed", reason: "r", root: ROOT, collection: null, mc_seqno: 1 };
  for (const bad of [
    null, "resolved", [], {},
    { ...base, state: "unknown" },
    { ...base, code: null },                                  // unavailable without a code
    { state: "resolved", code: null, reason: null, root: ROOT, collection: null, mc_seqno: 1 }, // resolved without a Collection
    { ...base, code: "Not-A-Code" },
    { ...base, code: 5 },
    { ...base, reason: "x".repeat(513) },
    { ...base, root: "0:short" },
    { ...base, root: "<script>" },
    { ...base, mc_seqno: -1 },
    { ...base, mc_seqno: 1.5 },
    { ...base, mc_seqno: "1" },
  ]) expect(parseDnsZone(bad, 1)).toBeNull();
});
