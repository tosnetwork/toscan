<script setup lang="ts">
import { computed, ref } from "vue";
import { useRoute } from "vue-router";
import AppIcon from "@/components/AppIcon.vue";
import CopyButton from "@/components/CopyButton.vue";
import LoadState from "@/components/LoadState.vue";
import PageHeading from "@/components/PageHeading.vue";
import StatusBadge from "@/components/StatusBadge.vue";
import PaginationBar from "@/components/PaginationBar.vue";
import WatchButton from "@/components/WatchButton.vue";
import { getAssetActivityPage, getAssetHoldersPage, getCollectionItemsPage, getIndexedAsset, getToken } from "@/api/explorer";
import { useAsyncData } from "@/composables/useAsyncData";
import { compact, formatInteger, formatTokenUnits } from "@/utils/format";

const route = useRoute();
const address = computed(() => String(route.params.address));
const holderOffset = ref(0);
const itemOffset = ref(0);
const activityOffset = ref(0);
const pageLimit = 25;
const hint = computed(() => String(route.query.kind || ""));
const { data, loading, error, refresh } = useAsyncData(
  () => getToken(address.value, hint.value),
  [address, hint],
  { refreshInterval: 30_000 },
);
const { data: indexed } = useAsyncData(() => getIndexedAsset(address.value), [address]);
const { data: holders } = useAsyncData(() => getAssetHoldersPage(address.value, holderOffset.value, pageLimit), [address, holderOffset]);
const { data: items } = useAsyncData(() => getCollectionItemsPage(address.value, itemOffset.value, pageLimit), [address, itemOffset]);
const { data: activity } = useAsyncData(() => getAssetActivityPage(activityOffset.value, pageLimit, address.value), [address, activityOffset]);
const token = computed(() => data.value?.["@type"] === "ext.tokens.tokenMasterData" ? data.value : null);
// Supply in whole token units, only when the contract committed its decimals.
const supply = computed(() => token.value ? formatTokenUnits(token.value.total_supply, token.value.token_decimals) : null);
const unit = computed(() => token.value?.token_symbol ? ` ${token.value.token_symbol}` : "");
/** A holder's balance in token units, or raw base units when decimals are unknown. */
function holderAmount(balance: string | null | undefined): string {
  if (balance === null || balance === undefined) return "Not read yet";
  const units = token.value ? formatTokenUnits(balance, token.value.token_decimals) : null;
  return units === null ? `${balance} (raw)` : `${units}${unit.value}`;
}
/** Share of total supply to two decimals, exact in integers. */
function supplyShare(balance: string | null | undefined): string | null {
  if (!token.value || balance === null || balance === undefined || !/^\d+$/.test(balance) || !/^\d+$/.test(token.value.total_supply ?? "")) return null;
  const total = BigInt(token.value.total_supply);
  if (total === 0n) return null;
  const basis = BigInt(balance) * 10_000n / total;
  return `${basis / 100n}.${(basis % 100n).toString().padStart(2, "0")}%`;
}
// Recorded balances against the supply the master reports now. They are
// read at different times, so a recent mint or transfer can make them differ.
const coverage = computed(() => {
  const page = holders.value;
  if (!token.value || !page?.balanceTotal || page.balanceUnknown > 0) return null;
  return {
    matches: page.balanceTotal === token.value.total_supply,
    total: holderAmount(page.balanceTotal),
    supply: holderAmount(token.value.total_supply),
  };
});
const nft = computed(() => data.value?.["@type"] === "ext.tokens.nftItemData" ? data.value : null);
const collection = computed(() => data.value?.["@type"] === "ext.tokens.nftCollectionData" ? data.value : null);
// Until the node has said what the contract is, do not guess a kind.
const kind = computed(() => token.value ? "Token master" : nft.value ? "NFT item" : collection.value ? "NFT collection" : "Asset");
const fingerprint = computed(() => indexed.value ? JSON.stringify([indexed.value.updated_at, indexed.value.holder_count, indexed.value.data]) : null);
</script>

<template>
  <div class="container page-container">
    <nav class="breadcrumbs" aria-label="Breadcrumb"><RouterLink to="/assets">Assets</RouterLink><AppIcon name="chevron" :size="13" /><span>{{ kind }}</span></nav>
    <PageHeading :title="token?.token_name || kind" description="Node-authoritative token contract data and committed metadata." eyebrow="Assets">
      <div class="heading-actions"><StatusBadge :status="token?.mintable ? 'mintable' : nft?.init ? 'initialized' : 'on chain'" /><WatchButton kind="asset" :identity="address" :label="token?.token_name || kind" :route="`/token/${address}`" :fingerprint="fingerprint" /></div>
    </PageHeading>
    <LoadState :loading="loading" :error="error" @retry="refresh">
      <template v-if="data">
        <section class="surface transaction-hero-card">
          <span class="asset-symbol" :class="{ 'asset-symbol--nft': !token }">{{ token ? 'T' : 'N' }}</span>
          <div><small>{{ kind }} address</small><p class="mono">{{ address }}</p></div>
          <CopyButton :value="address" label="token address" />
        </section>

        <section v-if="token" class="detail-grid">
          <div class="surface detail-summary"><h2>Supply and control</h2><dl class="detail-list">
            <div><dt>Symbol</dt><dd>{{ token.token_symbol || 'Not committed' }}</dd></div>
            <div><dt>Decimals</dt><dd>{{ token.token_decimals || 'Not committed' }}</dd></div>
            <div v-if="supply !== null"><dt>Total supply</dt><dd>{{ token.token_symbol ? `${supply} ${token.token_symbol}` : supply }}</dd></div>
            <div><dt>Total supply (raw)</dt><dd class="mono">{{ token.total_supply }}</dd></div>
            <div><dt>Mintable</dt><dd>{{ token.mintable ? 'Yes' : 'No' }}</dd></div>
            <div><dt>Administrator</dt><dd><RouterLink v-if="token.admin_address" class="mono detail-link" :to="{ name: 'address', params: { address: token.admin_address } }">{{ compact(token.admin_address, 12, 10) }}</RouterLink><span v-else>None</span></dd></div>
          </dl></div>
          <div class="surface detail-summary"><h2>On-chain metadata</h2><dl class="detail-list">
            <div><dt>Name</dt><dd>{{ token.token_name || 'Not committed' }}</dd></div>
            <div><dt>Description</dt><dd>{{ token.token_description || 'Not committed' }}</dd></div>
            <div><dt>Image reference</dt><dd class="mono">{{ token.token_image || 'Not committed' }}</dd></div>
          </dl></div>
        </section>

        <section v-else-if="nft" class="detail-grid">
          <div class="surface detail-summary"><h2>NFT state</h2><dl class="detail-list">
            <div><dt>Initialized</dt><dd>{{ nft.init ? 'Yes' : 'No' }}</dd></div>
            <div><dt>Collection index</dt><dd>{{ formatInteger(nft.index) }}</dd></div>
            <div><dt>Owner</dt><dd><RouterLink class="mono detail-link" :to="{ name: 'address', params: { address: nft.owner_address } }">{{ compact(nft.owner_address, 12, 10) }}</RouterLink></dd></div>
            <div><dt>Collection</dt><dd><RouterLink v-if="nft.collection_address" class="mono detail-link" :to="{ name: 'token', params: { address: nft.collection_address } }">{{ compact(nft.collection_address, 12, 10) }}</RouterLink><span v-else>Standalone</span></dd></div>
          </dl></div>
          <div class="surface evidence-card"><h2>Individual content commitment</h2><p class="mono raw-value">{{ nft.individual_content || 'No content cell' }}</p></div>
        </section>

        <section v-else-if="collection" class="detail-grid">
          <div class="surface detail-summary"><h2>Collection state</h2><dl class="detail-list">
            <div><dt>Next item index</dt><dd>{{ formatInteger(collection.next_item_index) }}</dd></div>
            <div><dt>Owner</dt><dd><RouterLink class="mono detail-link" :to="{ name: 'address', params: { address: collection.owner_address } }">{{ compact(collection.owner_address, 12, 10) }}</RouterLink></dd></div>
          </dl></div>
          <div class="surface evidence-card"><h2>Collection content commitment</h2><p class="mono raw-value">{{ collection.collection_content || 'No content cell' }}</p></div>
        </section>

        <section v-if="holders" class="surface page-surface asset-holders">
          <header class="section-heading"><div><h2>Observed holders</h2><p>{{ indexed?.holder_count ?? holders.total }} owners discovered from node-verified wallet positions</p></div></header>
          <div class="mini-list">
            <RouterLink v-for="holder in holders.items" :key="`${holder.owner_address}:${holder.position_address}`" :to="{ name: 'address', params: { address: holder.owner_address } }">
              <span><strong class="mono">{{ compact(holder.owner_address, 14, 12) }}</strong><small>{{ holder.kind.replace('_', ' ') }} position</small></span>
              <span v-if="holder.kind === 'token'"><small>Balance<template v-if="supplyShare(holder.balance)"> · {{ supplyShare(holder.balance) }} of supply</template></small><strong>{{ holderAmount(holder.balance) }}</strong></span>
              <span v-else><small>Last logical time</small><strong class="mono">{{ holder.last_lt }}</strong></span>
            </RouterLink>
            <p v-if="!holders.items.length" class="inline-empty">No owner positions are currently indexed.</p>
          </div>
          <p v-if="coverage" class="panel-copy">Recorded balances total {{ coverage.total }}<template v-if="coverage.matches">, equal to the total supply.</template><template v-else>; the master reports {{ coverage.supply }}. They were read at different times, so a recent mint, burn or transfer can make them differ until the next scan.</template></p>
          <p v-else-if="token && holders.balanceUnknown > 0" class="panel-copy">{{ holders.balanceUnknown }} holder balance{{ holders.balanceUnknown === 1 ? " is" : "s are" }} not read yet.</p>
          <PaginationBar :total="holders.total" :offset="holders.offset" :limit="holders.limit" :complete="holders.complete" @change="holderOffset = $event" />
        </section>

        <section v-if="collection && items" class="surface page-surface">
          <header class="section-heading"><div><h2>Collection items</h2><p>NFT items whose verified collection address points to this contract.</p></div></header>
          <div class="mini-list">
            <RouterLink v-for="item in items.items" :key="item.address" :to="`/token/${item.address}?kind=nft`"><span><strong class="mono">{{ compact(item.address, 14, 12) }}</strong><small>NFT item</small></span><span><small>Observed holders</small><strong>{{ item.holder_count }}</strong></span></RouterLink>
            <p v-if="!items.items.length" class="inline-empty">No collection items are currently indexed.</p>
          </div>
          <PaginationBar :total="items.total" :offset="items.offset" :limit="items.limit" :complete="items.complete" @change="itemOffset = $event" />
        </section>

        <section v-if="activity" class="surface page-surface">
          <header class="section-heading"><div><h2>Ownership observations</h2><p>Durable position appearance and removal records for this asset.</p></div><RouterLink class="detail-link" to="/assets/activity">All asset activity</RouterLink></header>
          <div class="mini-list">
            <article v-for="event in activity.items" :key="event.id"><span><StatusBadge :status="event.event_type" /><strong class="mono">{{ compact(event.owner_address, 14, 12) }}</strong></span><span><small>Logical time</small><strong class="mono">{{ event.last_lt }}</strong></span></article>
            <p v-if="!activity.items.length" class="inline-empty">No retained ownership changes are available yet.</p>
          </div>
          <PaginationBar :total="activity.total" :offset="activity.offset" :limit="activity.limit" :complete="activity.complete" @change="activityOffset = $event" />
        </section>

        <aside class="truth-note"><strong>Evidence boundary</strong><p>TOSCAN displays chain-returned metadata as text and never calls ownership observations “transfers” without a canonical decoded event that attributes source, destination and amount.</p></aside>
      </template>
    </LoadState>
  </div>
</template>
