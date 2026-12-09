<script setup lang="ts">
import ContractIndexNotice from "@/components/ContractIndexNotice.vue";
import { computed, ref, watch } from "vue";
import LoadState from "@/components/LoadState.vue";
import PageHeading from "@/components/PageHeading.vue";
import PaginationBar from "@/components/PaginationBar.vue";
import StatusBadge from "@/components/StatusBadge.vue";
import { getDnsDomainsPage, getDnsZoneStatus } from "@/api/explorer";
import { useAsyncData } from "@/composables/useAsyncData";
import { compact, formatDate, formatInteger } from "@/utils/format";

const status = ref("");
const safe = ref("");
const offset = ref(0);
const limit = 50;
const dependency = computed(() => `${status.value}:${safe.value}:${offset.value}`);
const { data, loading, error, refresh } = useAsyncData(
  () => getDnsDomainsPage(offset.value, limit, status.value || undefined,
    safe.value === "" ? undefined : safe.value === "true"),
  [dependency],
);
watch([status, safe], () => { offset.value = 0; });

// Why no domains are indexed, as the indexer reports it. Advisory: a failed
// read shows no notice and never hides the list.
const { data: zone } = useAsyncData(() => getDnsZoneStatus().catch(() => null), []);
// Each says what the indexer could establish at the reported checkpoint, not
// whether domain contracts exist anywhere on the chain.
const ZONE_REASONS: Record<string, string> = {
  dns_root_not_configured: "At this checkpoint the network configuration names no .tos root, so the indexer cannot identify a canonical .tos Collection and indexes no new domains.",
  dns_root_config_invalid: "At this checkpoint the .tos root entry in the network configuration is not a valid address, so the indexer cannot identify a canonical .tos Collection.",
  dns_root_answer_invalid: "At this checkpoint the .tos root did not name a domain Collection the indexer could recognise.",
  dns_zone_read_failed: "The indexer could not read the .tos zone at the reported checkpoint and will try again.",
};
// Where the root the indexer used is named, as the status reports it.
const ROOT_ORIGIN: Record<string, string> = {
  config_param_4: "named in the network configuration",
  configured: "set in this explorer's indexer configuration",
};
function zoneReason(code: string | null, rootSource: string | null | undefined): string | undefined {
  if (code === "dns_root_not_deployed") {
    const origin = rootSource ? ROOT_ORIGIN[rootSource] : undefined;
    return `At this checkpoint the .tos root ${origin ? `${origin} ` : "the indexer uses "}is not deployed, so the indexer cannot identify a canonical .tos Collection.`;
  }
  return code ? ZONE_REASONS[code] : undefined;
}
const zoneNotice = computed(() => {
  const value = zone.value;
  if (!value || value.state !== "unavailable") return null;
  return {
    // A failed read is temporary; the other codes describe the network.
    title: value.code === "dns_zone_read_failed" ? "The .tos zone could not be read" : "The indexer recognises no .tos zone at this checkpoint",
    text: `${zoneReason(value.code, value.root_source) ?? "The .tos zone is unavailable to the indexer."} Domains indexed earlier stay listed.`,
    code: value.code,
    checkpoint: value.mc_seqno,
  };
});
</script>

<template>
  <div class="container page-container">
    <PageHeading title=".tos domains" description="Canonical Domain Items observed at finalized masterchain checkpoints." eyebrow="TOS DNS">
      <div class="heading-actions">
        <select v-model="status" class="filter-select" aria-label="Filter DNS lifecycle"><option value="">All lifecycle states</option><option value="auction">Auction</option><option value="auction-ended-unfinalized">Ended, unfinalized</option><option value="leased">Leased</option><option value="releasable">Releasable</option></select>
        <select v-model="safe" class="filter-select" aria-label="Filter resolution safety"><option value="">All records</option><option value="true">Safe to resolve</option><option value="false">Unsafe to resolve</option></select>
      </div>
    </PageHeading>
    <ContractIndexNotice sticky />
    <div v-if="zoneNotice" class="dns-zone-notice" role="status" data-dns-zone>
      <strong>{{ zoneNotice.title }}</strong>
      <span>{{ zoneNotice.text }}</span>
      <small class="mono">{{ zoneNotice.code }} · checkpoint #{{ formatInteger(zoneNotice.checkpoint) }}</small>
    </div>
    <section class="surface page-surface">
      <LoadState :loading="loading" :error="error" :empty="Boolean(data && !data.items.length)" empty-title="No .tos domains indexed yet" @retry="refresh">
        <template v-if="data?.items.length">
          <div class="table-caption"><span>{{ formatInteger(data.total) }} canonical domains</span><span>Checkpoint-bound history</span></div>
          <div class="data-table-wrap"><table class="data-table"><thead><tr><th>Name</th><th>Lifecycle</th><th>Owner</th><th>Renewal deadline</th><th>Checkpoint</th></tr></thead><tbody>
            <tr v-for="domain in data.items" :key="domain.address">
              <td><RouterLink class="table-entity" :to="{ name: 'domain', params: { name: domain.name } }"><span><strong>{{ domain.name }}</strong><small class="mono">{{ compact(domain.address, 12, 10) }}</small></span></RouterLink></td>
              <td><StatusBadge :status="domain.status" /></td>
              <td class="mono">{{ domain.owner ? compact(domain.owner, 10, 8) : 'Unassigned' }}</td>
              <td>{{ domain.renewal_deadline ? formatDate(domain.renewal_deadline) : 'After finalization' }}</td>
              <td>#{{ formatInteger(domain.observed_mc_seqno) }}</td>
            </tr>
          </tbody></table></div>
          <PaginationBar :offset="offset" :limit="data.limit" :total="data.total" :complete="data.complete" @change="(nextOffset) => { offset = nextOffset; }" />
        </template>
      </LoadState>
    </section>
    <aside class="truth-note"><strong>Authority boundary</strong><p>A name is discovery metadata, never identity or authorization. “Safe to resolve” means only that the Domain Item is finalized and within its inherited 366-day renewal window at the displayed checkpoint.</p></aside>
  </div>
</template>

<style scoped>
/* The same advisory look as the contract index notice. */
.dns-zone-notice { display: flex; flex-wrap: wrap; gap: 4px 10px; margin: 0 0 16px; padding: 10px 14px; color: #754a05; background: #fff0c9; border: 1px solid #ecd9ab; border-radius: 8px; font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; }
:root[data-theme="dark"] .dns-zone-notice { color: #f3c472; background: #35270f; border-color: #4d3917; }
</style>
