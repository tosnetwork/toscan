<script setup lang="ts">
import { computed, watch } from "vue";
import { useRoute } from "vue-router";
import BlockFinality from "@/components/BlockFinality.vue";
import AppIcon from "@/components/AppIcon.vue";
import CopyButton from "@/components/CopyButton.vue";
import LoadState from "@/components/LoadState.vue";
import PageHeading from "@/components/PageHeading.vue";
import PaginationBar from "@/components/PaginationBar.vue";
import TransactionRows from "@/components/TransactionRows.vue";
import { getBlock, getBlockTransactionsPage } from "@/api/explorer";
import { useAsyncData } from "@/composables/useAsyncData";
import { useCursorPagination } from "@/composables/useCursorPagination";
import { compact, formatDate, formatInteger } from "@/utils/format";
import { parseSeqno, parseWorkchain } from "@/api/identifiers";
import { rememberedFailureKind } from "@/api/failure";

const route = useRoute();
const identity = computed(() => `${route.params.workchain}:${route.params.shard}:${route.params.seqno}`);
// The loader validates the raw route values; these only label the page.
const workchain = computed(() => parseWorkchain(String(route.params.workchain)) ?? Number.NaN);
const seqno = computed(() => parseSeqno(String(route.params.seqno)) ?? Number.NaN);
const seqnoLabel = computed(() => Number.isNaN(seqno.value) ? "" : `#${formatInteger(seqno.value)}`);
const chainLabel = computed(() => workchain.value === -1 ? "Masterchain" : workchain.value === 0 ? "Basechain" : "Block");
const { data, loading, error, refresh } = useAsyncData(() => getBlock(
  String(route.params.workchain), String(route.params.shard), String(route.params.seqno),
), [identity]);
const transactionLimit = 50;
const transactionPagination = useCursorPagination(transactionLimit);
const {
  data: transactionPage,
  loading: transactionsLoading,
  error: transactionsError,
  refresh: refreshTransactions,
} = useAsyncData(() => getBlockTransactionsPage(
  String(route.params.workchain),
  String(route.params.shard),
  String(route.params.seqno),
  transactionPagination.offset.value,
  transactionLimit,
  transactionPagination.cursor.value,
), [identity, transactionPagination.cursor]);
watch(identity, () => transactionPagination.reset());
// Masterchain and basechain number their blocks separately, and a plain number
// in the search box opens the masterchain block. When the block is not found,
// offer the same number on the other chain (single-shard basechain). Block 0
// is a zerostate on both chains, so it has no other block to offer.
const otherChain = computed(() => {
  if (!error.value || rememberedFailureKind(error.value) !== "not_found" || !(seqno.value > 0)) return null;
  if (workchain.value === -1) return { workchain: "0", label: "basechain" };
  if (workchain.value === 0) return { workchain: "-1", label: "masterchain" };
  return null;
});
</script>

<template>
  <div class="container page-container">
    <nav class="breadcrumbs" aria-label="Breadcrumb"><RouterLink to="/blocks">Blocks</RouterLink><AppIcon name="chevron" :size="13" /><span>{{ seqnoLabel || "Invalid block" }}</span></nav>
    <PageHeading :title="Number.isNaN(seqno) ? 'Block' : `Block ${formatInteger(seqno)}`" description="Finalized block and its indexed transactions." :eyebrow="chainLabel">
      <span v-if="data" class="status-badge" data-tone="positive">Finalized</span>
    </PageHeading>
    <p v-if="otherChain" class="other-chain-hint" data-other-chain>
      <RouterLink :to="{ name: 'block', params: { workchain: otherChain.workchain, shard: '-9223372036854775808', seqno: String(seqno) } }">Looking for {{ otherChain.label }} block {{ formatInteger(seqno) }}?</RouterLink>
    </p>
    <LoadState :loading="loading" :error="error" @retry="refresh">
      <template v-if="data">
        <section class="detail-grid">
          <div class="surface detail-summary">
            <h2>Overview</h2>
            <dl class="detail-list">
              <div><dt>Sequence number</dt><dd>{{ formatInteger(data.summary.seqno) }}</dd></div>
              <div><dt>Generated</dt><dd>{{ formatDate(data.summary.time) }}</dd></div>
              <div><dt>Transactions</dt><dd>{{ transactionPage?.total ?? data.summary.txCount }}</dd></div>
              <div><dt>Workchain</dt><dd>{{ data.summary.workchain }}</dd></div>
              <div><dt>Shard</dt><dd class="mono">{{ data.summary.shard }}</dd></div>
              <div><dt>Logical time</dt><dd class="mono">{{ data.header.start_lt }} → {{ data.header.end_lt }}</dd></div>
              <div><dt>Key block</dt><dd>{{ data.header.is_key_block ? "Yes" : "No" }}</dd></div>
              <div><dt>Catchain seqno</dt><dd>{{ formatInteger(data.header.catchain_seqno) }}</dd></div>
            </dl>
          </div>
          <div class="surface detail-hashes">
            <h2>Identifiers</h2>
            <div class="hash-field"><small>Root hash</small><p class="mono">{{ data.summary.root_hash }}</p><CopyButton :value="data.summary.root_hash" label="root hash" /></div>
            <div class="hash-field"><small>File hash</small><p class="mono">{{ data.summary.file_hash }}</p><CopyButton :value="data.summary.file_hash" label="file hash" /></div>
            <div class="hash-field"><small>Validator list hash</small><p class="mono">{{ data.header.validator_list_hash_short }}</p></div>
            <div v-if="data.header.prev_blocks[0]" class="previous-block">
              <small>Previous block</small>
              <RouterLink :to="{ name: 'block', params: { workchain: data.header.prev_blocks[0].workchain, shard: data.header.prev_blocks[0].shard, seqno: data.header.prev_blocks[0].seqno } }">
                #{{ formatInteger(data.header.prev_blocks[0].seqno) }} · {{ compact(data.header.prev_blocks[0].root_hash) }} <AppIcon name="chevron" :size="14" />
              </RouterLink>
            </div>
          </div>
        </section>
        <BlockFinality v-if="data.summary.workchain === -1" :block="data.summary" />
        <section class="surface page-surface detail-transactions">
          <header class="section-heading"><div><h2>Transactions</h2><p>{{ transactionPage?.complete === false ? "A bounded node window" : "Complete indexed block history" }}</p></div><span>{{ transactionPage?.total ?? 0 }} indexed</span></header>
          <LoadState :loading="transactionsLoading" :error="transactionsError" :empty="!transactionPage?.items.length" @retry="refreshTransactions">
            <TransactionRows v-if="transactionPage?.items.length" :transactions="transactionPage.items" />
          </LoadState>
          <PaginationBar
            v-if="transactionPage"
            :total="transactionPage.total"
            :offset="transactionPagination.offset.value"
            :limit="transactionPage.limit"
            :complete="transactionPage.complete"
            cursor-mode
            :next-cursor="transactionPage.nextCursor"
            @navigate="(direction) => transactionPagination.navigate(direction, transactionPage?.nextCursor)"
          />
        </section>
      </template>
    </LoadState>
  </div>
</template>
