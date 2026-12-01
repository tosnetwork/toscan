# Validator statistics and evidence boundaries

The public page combines two independent read-only sources. It never treats the
coordinator projection as chain authority, and it never turns unavailable data
into zero, a healthy status or a reward decision.

| Figure | Source / computation |
| --- | --- |
| Public identities | Coordinator public aliases, pool id, PQ key ids and ADNL hashes. Website/description/icon are explicitly not provided; no application metadata is imported. |
| Voting weight and share | Query service, current CP34. Weight is **not** a TOS balance. |
| Active/effective, activating, held and credit | Query service decodes the Elector at the same named masterchain block as CP1/15/34. Current frozen members/weights must match CP34 and its saved commitment. Held total includes current/future/older frozen principal plus an unfinished election's pending principal; finished elections use selected frozen stake, not the pre-selection submitted amount. Deactivating excludes the incoming set. Amounts remain integer strings. Returned credit means unclaimed Elector credit, not money already received. |
| Rewards | Retained per-election bonus allocation follows `floor(bonuses * member_stake / total_stake)` for non-banned members. This is **not realized payment**. Estimated APY uses that allocation and the retained duration; non-finite/banned results are unavailable. Individual realized rewards require settlement receipts and remain unavailable. Network-level realized staking history remains on the existing staking page. |
| Commission / delegators | The specified single-nominator model has zero commission. There is no multi-delegator count to infer from CP34; other pool types are not classified from an address alone. |
| Signing | Coordinator verified finality samples, not individual vote-message counts. Credits are signed sample windows; ratio to best uses the same unit. Missing or pending evidence is unknown, never delinquent. Last signed time is the start of a signed window, not a precise last-vote timestamp. Standby probes never become signing credits. |
| Availability history | Coordinator schedule grouped by term. Signing and standby availability keep their separate assessment bases, and future terms remain pending. |
| Production | Query service retains creator metadata only when the node supplies it with the matching block identity. Produced/reference compares against uniform leadership windows: the Simplex scheduler rotates by index, **not voting weight**. It is not a true skipped-slot measure. Missing creator coverage or header-selected set binding leaves the ratio unknown. Masterchain counters never include shards. |
| Term / election timing | CP34 since/until plus CP15 scheduling offsets; actual failed elections may retain the serving set. Ordinals come from the published coordinator schedule, not a guessed genesis time. |
| Concentration | Exact integer weight sums. Halting is the smallest descending-weight set strictly exceeding one third; control strictly exceeds two thirds. Equal-weight ties use identity order. Unknown geo/client coverage stays in the denominator. |
| Score | Mean of signing-credit ratio to best, cumulative availability, and uniform-production-reference ratio, each capped at 100. All three are required. Informational only; never used by reward acceptance. |
| Time series | Query service retains one latest statistics snapshot per actual term, capped at 64 terms. Historical points before indexing are absent, not backfilled estimates. Coordinator signing/availability history is separate from chain stake/count snapshots. |

## Current source gaps: full parity is not yet available

The existing node API does not expose everything needed for the requested
statistics. These are explicit source limitations, not zero-valued measurements:

- The header endpoint asks the lite server for mode zero. `BlockExtra` is pruned;
  its `created_by` is therefore unavailable. Production also needs header-selected
  set binding, not timestamp-only attribution at a handover. The default
  projection cannot mark that evidence complete. The extra-bearing proof requires
  mode 16. The JSON header also omits `gen_software` even though BlockInfo carries
  it. The query service cannot reconstruct a creator from the set of signers.
- `gen_software` reports supported protocol version/capabilities, not the binary
  release or client string. Exact client/version adoption needs an additional
  network observation.
- No verified DHT address lookup is exposed to the query service. ADNL hashes
  cannot be converted to IPs. The observer interface is deliberately absent in
  the default runtime, so location remains unknown. It has no application,
  roster, intake, hostname or reverse-DNS fallback.
- Retained Elector allocations do not establish that an individual payment was
  delivered. Realized per-validator rewards need archived settlement receipts.
- Uniform production reference is not a scheduled leader-slot inventory. Actual
  skipped/late votes, root slot, scheduled/skipped slots and physical data-centre
  identity are not fabricated from canonical block counts or an ASN.

The relevant reference paths are `validator/impl/liteserver.cpp`
(`continue_getBlockHeader`, mode 16), `validator-engine/json-rpc-server-blocks.cpp`
(`handle_getBlockHeader`, mode zero), `validator/consensus/simplex/collator-schedule.cpp`
(uniform leader windows), and `crypto/smartcont/elector-code.fc`
(`unfreeze_with_bonuses`) in the node repository. No node code is changed here.

## Offline location databases

The implemented lookup adapter accepts only a verified, owner-bound DHT observer
result for the CP34 ADNL identity, with a current lifetime and a public unicast
address. The observer must verify the DHT signature/owner; merely copying an
address and labelling it "network" is not an implementation. The default runtime
has no such observer and returns unknown.

The optional readers use **DB-IP Lite City** and **DB-IP Lite ASN**, both under
**Creative Commons Attribution 4.0**. See the publisher's
[licence and downloads](https://db-ip.com/db/lite.php). The page includes the
required DB-IP attribution link. Location is approximate; an ASN organization is
not a proven physical facility. No paid or online lookup service is used.

An operator can supply the offline MMDB files through `QUERY_GEO_CITY_DATABASE`
and `QUERY_GEO_ASN_DATABASE`; both must be regular files no larger than 512 MiB.
Keep downloads outside Git, pin their digests in the deployment inventory, and
retain the licence/date. Installing databases alone does not supply a verified
network observer, and does not make location coverage available.

## Deployment / resource considerations

Deploy the matching publisher schema and page together before public sampling.
The open initial schema is extended in place before launch; an older partial
file is refused rather than silently defaulted.

Query schema migration 9 adds nullable creator/protocol columns, a term-time
index, and the bounded per-term statistics table. Take the normal database backup
before migrating. An old query binary cannot open a newer schema: rollback needs
the pre-migration database backup or a fresh reindex, never a validator reset.
Production observations are collected during block indexing, not by coordinator
sampling or public browser RPC. Economics refreshes with the existing contract
sync cadence and is retained once per term. The public history omits repeated
per-validator payloads. Projection currently bounds candidate statistics at 256
identities; it refuses larger projections rather than silently truncating them.

The offline database readers can consume up to their configured file sizes in
memory; leave them unset until the observer integration exists. No performance
improvement or live deployment is claimed by fixture tests.
