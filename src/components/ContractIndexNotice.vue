<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { getContractIndexProgress } from "@/api/explorer";
import type { ExplorerIndexStatus } from "@/api/types";
import { useAsyncData } from "@/composables/useAsyncData";
import { useLocale } from "@/i18n";
import { formatInteger } from "@/utils/format";
import { runtime } from "@/stores/runtime";

const props = defineProps<{
  /** What on the page comes from the contract index (staking reads elector rewards elsewhere). */
  scope?: "page" | "staking";
  /**
   * For a page that does not reload its records: once shown, the notice stays
   * for the page view, and says when the index has caught up. Pages that
   * refresh their records just show it while the index is behind.
   */
  sticky?: boolean;
}>();

/**
 * Healthy lag: the source scans every 10 s and Query copies its records every
 * 60 s (QUERY_CONTRACT_SYNC_MS), so at about two blocks a second the published
 * progress is up to about 150 blocks behind between copies. Beyond twice that
 * it is a real backlog.
 *
 * Advisory, and meant for real backlogs. Its absence is not a guarantee of
 * completeness: the height is the source's scan progress, and the source can
 * still hold individual contracts back after scanning past them (for example
 * while their historical proof is unavailable); and a list read just before a
 * large catch-up can meet a status read just after it.
 */
const CONTRACT_INDEX_NOTICE_LAG = 300;

type Progress = NonNullable<ExplorerIndexStatus["contract_index"]>;
const { data } = useAsyncData(getContractIndexProgress, [], { refreshInterval: 30_000, retry: false });
const behind = ref<Progress | null>(null);
watch(data, (index) => {
  if (!props.sticky) {
    // No answer is not "caught up": only reported progress clears it.
    if (index) behind.value = index.masterchain_lag > CONTRACT_INDEX_NOTICE_LAG ? index : null;
    return;
  }
  // Sticky: the page's lists were loaded while the index was behind and are
  // not reloaded when it catches up, so clearing the notice would vouch for them.
  if (!index) return;
  if (behind.value !== null || index.masterchain_lag > CONTRACT_INDEX_NOTICE_LAG) behind.value = index;
});
// Preview data has no index to be behind, even if a live answer lands late.
const visible = computed(() => behind.value !== null && runtime.mode.value !== "preview");
const { t } = useLocale();
// Shown earlier, now within the healthy lag: say so, and that this page's
// lists predate it.
const caughtUp = computed(() => behind.value !== null && behind.value.masterchain_lag <= CONTRACT_INDEX_NOTICE_LAG);
const progress = computed(() => behind.value
  ? t("Its scan has reached masterchain block #{indexed}; the chain is at #{head}.")
    .replace("{indexed}", formatInteger(behind.value.masterchain_indexed))
    .replace("{head}", formatInteger(behind.value.masterchain_head))
  : "");
const consequence = computed(() => caughtUp.value
  ? t("Parts of this page were loaded while it was behind; reload to see the latest records.")
  : props.scope === "staking"
  ? t("Recently created nominator pools may be missing, so pool records and totals below may be incomplete.")
  : t("Recently created records may be missing, so the lists and counts below may be incomplete."));
</script>

<template>
  <!-- The live region is always mounted, so the warning is announced when it appears. -->
  <div role="status" class="contract-index-status">
    <div v-if="visible" class="contract-index-notice" data-contract-index-lag>
      <strong>{{ caughtUp ? t('The contract index has caught up') : t('The contract index is catching up') }}</strong>
      <span>{{ progress }} {{ consequence }}</span>
    </div>
  </div>
</template>

<style scoped>
.contract-index-notice { display: flex; flex-wrap: wrap; gap: 4px 10px; margin: 0 0 16px; padding: 10px 14px; color: #754a05; background: #fff0c9; border: 1px solid #ecd9ab; border-radius: 8px; font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; }
:root[data-theme="dark"] .contract-index-notice { color: #f3c472; background: #35270f; border-color: #4d3917; }
</style>
