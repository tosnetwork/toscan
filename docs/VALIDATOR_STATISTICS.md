# Validator statistics and evidence boundaries

The public page combines independent read-only chain/network observations with
the coordinator's published tally. Missing evidence is unknown, never zero or a
healthy status. Reward decisions remain governed by Reward Acceptance.

After six hours, cached coordinator signing, uptime, delinquency and composite
scores become unavailable everywhere on the page. The original tally still
anchors network identity; independently fresh chain figures can remain visible
with their separate source labels.

| Figure | Source / computation |
| --- | --- |
| Identity | Coordinator machine aliases, pool/validator ids, PQ key ids and ADNL hashes. Website/description/icon remain not provided; application metadata is never imported. |
| Weight / stake | CP34 voting weight is distinct from Elector monetary stake. CP1/15/34 and Elector state are read at one named checkpoint. Active/future/older frozen principal, unfinished election contributions and unclaimed credits are separate. |
| Commission | Zero for the specified single-nominator model; no arbitrary pool classification or delegator count is inferred from an address. |
| Rewards | Exact Elector distribution: non-banned member bonus is `floor(total_bonus * member_stake / total_stake)`. Frozen allocations are provisional until unfreeze. The index locates the exact unfreeze transition, uses the final frozen dictionary (including complaints/bans), and checks the owner's net credit increase against all distributions in that block. Realized reward is credited amount minus stake; no wallet receipt is required and wallet claiming is not implied. Same-block recovery or another credit effect that obscures the net delta stays unknown. |
| Signing / availability | Coordinator verified sample credits, ratio to best, last signed window and term history. Missing/pending latest evidence is unknown, never delinquent. Standby probes count as availability, not signing credits. |
| Production | Canonical masterchain BlockExtra `created_by`, mapped to the pre-block CP34 stable validator id. Produced/reference uses voting-weight share of indexed blocks; the scheduler's uniform reference is distinct. Neither is an inventory of scheduled/skipped slots. |
| Software | Per-validator protocol version and capabilities from BlockInfo `gen_software` in its own blocks. Client release: not broadcast. |
| Location | Owner-verified DHT address list, resolved from CP34 ADNL id, plus optional offline City/ASN databases. Show the observed public address/port even without geo files; country/city/ASN remain unknown. No application or hostname fallback. |
| Score | Mean of signing-best ratio, availability and weight-production-reference ratio, each capped at 100. All three required; informational, never a reward rule. |
| Term / totals | CP34 intervals and CP15 offsets, elected count, stake/weight and known delinquent weight. Actual failed elections may retain the serving set. |
| Concentration | Exact integer strict >1/3 and >2/3 sets; unknown location/protocol coverage stays in the denominator. |
| History | Latest statistics snapshot per serving set/term, 64 retained; reward records retained for 64 elections. Historical gaps are absent rather than fabricated. |

## Canonical block and key mapping

Set `QUERY_GLOBAL_CONFIG` to the approved public network config and install the
matching node build's `lite-client` and `dht-resolve` executables. Override their
paths with `QUERY_LITE_CLIENT` and `QUERY_DHT_RESOLVE`. Neither needs a validator
key. These are clients of the same chain, not a second statistics authority.

The block reader invokes `lite-client getblock` for the full id already selected
by the RPC, then independently checks the file SHA-256, root cell hash and block
coordinates. It decodes the same BlockInfo/BlockExtra fields as block-json.
Native attribution is optional background work: core RPC blocks/transactions are
committed before any download and never wait for it. Each block exposes
`attribution_status`: `unavailable`, `available` or `invalid`. Missing executables,
timeouts and network/state-read failures remain unavailable. Invalid bytes or
contradictory identities refuse attribution only; no partial evidence is accepted.
Invalid entries are not automatically retried and require investigation of the
source/tool before an approved query reindex, never an override of the evidence.

One native block download runs at a time, with a 20-second process bound and a
16 MiB BOC bound; private temporary directories are removed after each read.
An independent committed block-json BOC/expected-output fixture checks decoding.

Backfill uses the indexed masterchain block rows as its durable inbox. One worker
claims at most four jobs per pass, then pauses 250 ms. Fresh/retry preference
alternates, and failed reads back off from one minute to one hour. A five-minute
claim lease makes interrupted work eligible again; an opaque claim token plus
full block id fences late completions and replacements. No database lock spans
native/network I/O. Attribution writes never modify transactions or the indexing
checkpoint. Same-block reindexing preserves completed metadata; a replacement
resets it. Shard attribution remains unavailable unless supplied by the node;
this backfill computes masterchain production only.

Unavailable/invalid blocks remain in the unknown production bucket at the named
checkpoint. A partial backfill cannot turn into a complete production ratio.
Concurrent indexing beyond that checkpoint is excluded from the counts.

In the PQ protocol, `block-producer.cpp` passes
`bus.local_id->validator_id` into CollateParams.creator; the collator writes that
stable identity to BlockExtra. `bridge.cpp` builds it from CP34's `validator_id`.
It is **not** the ML-DSA key id or ADNL id. The RPC reader binds it to CP34 at the
previous block, so a switching block is attributed to the set that produced it,
not its output set. The CP34 cell hash is stored per block; aggregation uses that
hash, not timestamp guesses. Shards are not included in masterchain counts.

The requested weight reference is `indexed_blocks * weight / total_weight`.
Simplex's actual scheduler rotates uniform leader windows; a second uniform
reference is retained for that distinction. No true skipped-slot claim is made.
Protocol capabilities remain decimal strings, including values above 2^53.
At most 16 observed protocol variants per creator are returned; further variants
are folded into an unknown-protocol bucket without losing production counts.

## DHT and offline location installation

The query process invokes the existing `dht-resolve` with key name `address`,
index zero and the CP34 ADNL id. That client checks DHT key/value signatures,
expiry and requested-key binding. The adapter also checks the returned serialized
owner key hashes to the requested id. Only public unicast UDP addresses qualify.
Failures become unknown and are negatively cached; one peer cannot stop indexing.
Statistics/economics and DHT lookups run outside the core cycle, with one running
and one latest-wins pending snapshot. Slow or stuck enrichment cannot queue an
unbounded number of snapshots or delay transactions, governance or assets.
Observation timestamps use the wall clock after the asynchronous lookup completes,
with at most five seconds of future clock skew. Expiry is never extended by that
allowance; expired entries are discarded before publication.

Lookups are serialized, at least two seconds apart, with a five-second native
query timeout and a 20-second process ceiling. Positive results live at most
five minutes (or the published address-list expiry); failures retry after one
minute. Each statistics refresh resolves at most four current identities, rotating
through the set; cached observations remain visible until their recorded expiry.
The cache is bounded to 256 identities. `QUERY_DHT_PORT` selects a free
unprivileged local UDP port (default 2380). Permit outbound DHT traffic and its
replies; never expose a validator console or provide consensus keys.

Install **DB-IP Lite City** and **DB-IP Lite ASN** MMDB files outside Git. Both
are **Creative Commons Attribution 4.0**; obtain the current Lite downloads from
[the database publisher](https://db-ip.com/db/lite.php), decompress locally,
record their SHA-256/date/licence in the deployment inventory, and set
`QUERY_GEO_CITY_DATABASE` and `QUERY_GEO_ASN_DATABASE`. Both regular files are
required and each is capped at 512 MiB. Their metadata must name the Lite family.
For a host deployment after the existing database setup, build the two native
clients and check the downloaded files before setting the environment:

```bash
cmake --build <node-build> --target lite-client dht-resolve
sha256sum <city.mmdb> <asn.mmdb>
QUERY_GLOBAL_CONFIG=<global-config.json> \
QUERY_LITE_CLIENT=<node-build>/lite-client/lite-client \
QUERY_DHT_RESOLVE=<node-build>/dht/dht-resolve \
QUERY_GEO_CITY_DATABASE=<city.mmdb> \
QUERY_GEO_ASN_DATABASE=<asn.mmdb> pnpm query:start
```

Use the actual installed binary paths if the build layout differs. Restart the
query process through the normal deployment procedure to reload the databases.
The page provides the required DB-IP attribution. No paid or online IP lookup is
used. ASN/provider is not a proven physical data centre.

For a host query process, the native executable paths and public config are
ordinary read-only files. The default query container does not bundle native
clients or databases: mount a reviewed directory read-only through a deployment
override, containing executables built for that runtime (including required
libraries), the public global config and MMDB files, and set the paths inside
the container. The supplied compose file forwards the variables. A glibc binary
cannot simply be copied into an Alpine runtime. No image build/deployment is
performed by the tests. If native clients/config or geo files are absent, their
respective observations remain explicitly unavailable.

## Reward retention and database migration

Frozen records are collected through the existing Elector snapshot cadence.
When an election disappears, bounded binary search between the two named
checkpoints locates its exact unfreeze block. Adjacent state reads supply the
final allocation and credit delta; the finalized block id is kept with the
realized record. This avoids transaction receipts and whole-account histories.
If historical state was already pruned before this index observed the transition,
it cannot reconstruct that delta; it preserves the old checkpoint, reports the
gap, and retries. Run continuously or use an archive-capable source. There is no
claim of complete reward history from before indexing began.

Migrations 9–11 add the statistics projection, block-to-set index, reward state
and durable optional-attribution status/claims. Migration 11 adds no BOC archive;
it stores only bounded scalar retry metadata alongside each existing block. Back up the query database
before migrating. Rollback requires that backup or reindex; old binaries refuse
newer schema versions. Reindexing the explorer never resets a validator.
Election membership, Elector dictionary decoding and reward allocation share a
4096-member per-election safety bound. Serving membership is always returned in
full. A normal 256-row response budget is filled with the newest non-serving
identities (open/frozen/reward history), ranked by latest election id and then
identity. When serving membership alone exceeds that budget, all serving rows
remain and no historical rows are added; the API accepts up to 4096 serving rows.
`history_rows` reports the non-serving total, returned count, omitted count and
truncation flag, shown explicitly on the page. Reward transition search is bounded
to 64 disappearing elections per refresh. Historical enrichment errors retain the
last published checkpoint with its original age and a warning; they cannot skip
governance or asset synchronization. Primary membership/proof refusals retain their
existing behavior. Full BOC reads add indexing I/O and must be capacity-tested in
the deployment environment;
fixture tests do not claim a performance improvement.

The application projection is absent upstream. Native block/DHT retrieval and
Elector distribution reuse the existing node paths; no consensus, contract,
validator configuration or node software is changed.
