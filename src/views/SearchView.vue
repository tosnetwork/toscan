<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import GlobalSearch from "@/components/GlobalSearch.vue";
import LoadState from "@/components/LoadState.vue";
import { getSearchSuggestions, searchExplorer } from "@/api/explorer";
import type { ExplorerSearchSuggestion } from "@/api/types";
import { useAsyncData } from "@/composables/useAsyncData";

const route = useRoute();
const router = useRouter();
const query = computed(() => String(route.query.q ?? "").trim());
// An empty query has nothing to look up: show the search box instead of asking the API.
const { data, loading, error, refresh } = useAsyncData(() => query.value ? searchExplorer(query.value) : Promise.resolve(null), [query]);

// Without an exact hit, the same prefix matches the search box suggests are
// offered here, so a token symbol shared by several tokens still leads somewhere.
const candidates = ref<ExplorerSearchSuggestion[]>([]);
watch([data, loading], async ([hit, busy]) => {
  candidates.value = [];
  if (hit || busy || !query.value) return;
  const asked = query.value;
  const found = await getSearchSuggestions(asked, 10).catch(() => []);
  if (asked === query.value) candidates.value = found;
});

watch(data, (hit) => {
  if (!hit) return;
  if (hit.kind === "domain") {
    void router.replace({ name: "domain", params: { name: hit.result.name } });
    return;
  }
  if (hit.kind === "transaction") {
    void router.replace({
      name: "transaction",
      params: { account: hit.result.account, lt: hit.result.lt, hash: hit.result.hash },
    });
    return;
  }
  if (hit.kind === "block") {
    void router.replace({
      name: "block",
      params: { workchain: hit.result.workchain, shard: hit.result.shard, seqno: hit.result.seqno },
    });
    return;
  }
  if (hit.kind === "message") {
    void router.replace({ name: "message", params: { hash: hit.result.hash } });
    return;
  }
  if (hit.kind === "asset") {
    void router.replace({ name: "token", params: { address: hit.result.address } });
    return;
  }
  if (hit.kind === "label") {
    void router.replace({ name: "address", params: { address: hit.result.address } });
    return;
  }
  const routeName = {
    agent_account: "agent",
    task_escrow: "task",
    service_actor: "service",
    dispute: "dispute",
  }[hit.result.kind] ?? "address";
  void router.replace({ name: routeName, params: { address: hit.result.address } });
});
</script>

<template>
  <div class="container narrow-page">
    <LoadState v-if="loading || error" :loading="loading" :error="error" @retry="refresh" />
    <section v-else-if="!query" class="surface search-empty">
      <span class="empty-mark">?</span>
      <h1>Search the TOS Network</h1>
      <p>Enter an address, transaction or block hash, block number, message hash, token name or symbol, or .tos domain.</p>
      <GlobalSearch hero />
    </section>
    <section v-else-if="!data" class="surface search-empty">
      <span class="empty-mark">?</span>
      <h1>{{ candidates.length ? "Possible matches" : "No indexed result" }}</h1>
      <p v-if="candidates.length"><strong>{{ query }}</strong> does not identify one record exactly. These indexed records start with it:</p>
      <p v-else><strong>{{ query }}</strong> is not an indexed transaction hash, block hash, contract, token or recognized identifier.</p>
      <div v-if="candidates.length" class="mini-list search-candidates">
        <RouterLink v-for="item in candidates" :key="item.route" :to="item.route">
          <span><strong>{{ item.title }}</strong><small>{{ item.kind }}</small></span>
          <span><small class="mono">{{ item.subtitle }}</small></span>
        </RouterLink>
      </div>
      <GlobalSearch hero />
      <p class="search-help">The explorer searched its complete durable index. A new deployment may still be catching up; the Network page reports the current index lag.</p>
    </section>
  </div>
</template>
