<script setup lang="ts">
import { computed } from "vue";
import { getExplorerStatus } from "@/api/explorer";
import { useAsyncData } from "@/composables/useAsyncData";
import { useLocale } from "@/i18n";
import { formatInteger } from "@/utils/format";

const props = defineProps<{
  /** What on the page comes from the contract index (staking reads elector rewards elsewhere). */
  scope?: "page" | "staking";
}>();

/**
 * The source scans every 10 s, so a lag of a few dozen blocks is its normal
 * rhythm (the chain makes about two a second). Beyond this it is catching up.
 */
const CONTRACT_INDEX_NOTICE_LAG = 60;

const { data } = useAsyncData(getExplorerStatus, [], { refreshInterval: 30_000, retry: false });
const behind = computed(() => {
  const index = data.value?.contract_index;
  return index && index.masterchain_lag > CONTRACT_INDEX_NOTICE_LAG ? index : null;
});
const { t } = useLocale();
const progress = computed(() => behind.value
  ? t("Its scan has reached masterchain block #{indexed}; the chain is at #{head}.")
    .replace("{indexed}", formatInteger(behind.value.masterchain_indexed))
    .replace("{head}", formatInteger(behind.value.masterchain_head))
  : "");
const consequence = computed(() => props.scope === "staking"
  ? t("Recently created nominator pools may be missing, so pool records and totals below may be incomplete.")
  : t("Recently created records may be missing, so the lists and counts below may be incomplete."));
</script>

<template>
  <!-- The live region is always mounted, so the warning is announced when it appears. -->
  <div role="status" class="contract-index-status">
    <div v-if="behind" class="contract-index-notice" data-contract-index-lag>
      <strong>{{ t('The contract index is catching up') }}</strong>
      <span>{{ progress }} {{ consequence }}</span>
    </div>
  </div>
</template>

<style scoped>
.contract-index-notice { display: flex; flex-wrap: wrap; gap: 4px 10px; margin: 0 0 16px; padding: 10px 14px; color: #754a05; background: #fff0c9; border: 1px solid #ecd9ab; border-radius: 8px; font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; }
:root[data-theme="dark"] .contract-index-notice { color: #f3c472; background: #35270f; border-color: #4d3917; }
</style>
