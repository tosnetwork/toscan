<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import ValidatorTermHistory from "@/components/ValidatorTermHistory.vue";
import ValidatorAnalytics from "@/components/ValidatorAnalytics.vue";
import PageHeading from "@/components/PageHeading.vue";
import LoadState from "@/components/LoadState.vue";
import { useAsyncData } from "@/composables/useAsyncData";
import { cellLabel, fetchUptime, sortValidators, STALE_SECONDS, type UptimeSort } from "@/api/uptime";
const { data, loading, error, refresh } = useAsyncData(fetchUptime, [], { refreshInterval: 60000, retry: false });
const role = ref("all");
const sort = ref<UptimeSort>("uptime-desc");
const now = ref(Date.now() / 1000);
let timer: ReturnType<typeof setInterval> | undefined;
onMounted(() => { timer = setInterval(() => { now.value = Date.now() / 1000; }, 30000); });
onBeforeUnmount(() => { if (timer) clearInterval(timer); });
const stale = computed(() => data.value && now.value - data.value.generated_at > STALE_SECONDS);
const rows = computed(() => sortValidators(data.value?.validators ?? [], role.value, sort.value));
const all = computed(() => data.value?.validators ?? []);
const standby = computed(() => all.value.filter((v) => v.role === "standby" && v.funding_state !== "vacated"));
const seats = computed(() => all.value.filter(v=>v.role!=="standby" && v.funding_state!=="vacated").length);
const vacated = computed(() => all.value.filter(v=>v.funding_state==="vacated").length);
const lastJudged = computed(() => data.value?.samples.reduce((index, s, i) => s.status === "judged" ? i : index, -1) ?? -1);
const elected = computed(() => lastJudged.value < 0 ? "Pending" : all.value.filter((v) => v.samples[lastJudged.value]?.elected).length);
const networkUptime = computed(() => {
  const seats = all.value.filter((v) => v.role !== "standby");
  const assessed = seats.reduce((n, v) => n + v.uptime.assessed, 0);
  return assessed ? `${(100 * seats.reduce((n, v) => n + v.uptime.signed, 0) / assessed).toFixed(2)}%` : "Pending";
});
function utc(seconds: number) { return new Date(seconds * 1000).toISOString().replace("T", " ").replace(".000Z", " UTC"); }
</script>

<template>
  <div class="container page-container">
    <PageHeading title="Validators" eyebrow="Public testnet · uptime" description="Signing and standby availability from the coordinator's published tally.">
      <div class="heading-actions"><RouterLink class="button button--secondary" to="/validators/sets">Chain membership</RouterLink><RouterLink class="button button--secondary" to="/validators/versions">Node versions</RouterLink><button type="button" class="button button--secondary" @click="refresh">Refresh</button></div>
    </PageHeading>
    <p class="surface uptime-notice"><strong>Projection, not chain authority.</strong> Reward decisions follow <a href="https://github.com/tosnetwork/tos-ops/blob/main/testnet/REWARD-ACCEPTANCE-20261205.md">Reward Acceptance</a>. Pending is never a signed sample; not elected counts as missed unless excused. No reward qualification is inferred here.</p>
    <ValidatorAnalytics :tally="data" :now="now" />
    <LoadState :loading="loading" :error="error || (stale ? 'Validator uptime file is stale (older than six hours).' : null)" @retry="refresh">
      <template v-if="data">
        <section class="metric-strip" aria-label="Uptime summary">
          <div><small>Seats / team</small><strong>{{ seats }}</strong></div>
          <div title="Coordinator: completed vacancies"><small>Vacated</small><strong>{{ vacated }}</strong></div>
          <div><small>Standby</small><strong>{{ standby.length }}</strong></div>
          <div><small>Elected · last judged</small><strong>{{ elected }}</strong></div>
          <div><small>Network availability</small><strong>{{ networkUptime }}</strong></div>
          <div><small>Last sample</small><strong class="uptime-time">{{ data.samples.length ? utc(data.samples.at(-1)!.start) : 'Awaiting first sample' }}</strong></div>
          <div><small>Published · fresh</small><strong class="uptime-time">{{ utc(data.generated_at) }}</strong></div>
        </section>
        <p class="uptime-identity mono">Global ID {{ data.network.global_id }} · Zero state {{ data.network.zero_state.root_hash }}</p>
        <section class="surface page-surface">
          <header class="section-heading"><div><h2>Availability</h2><p>{{ data.threshold_percent }}% of assessed samples · pending samples remain in the denominator</p></div></header>
          <div class="validator-toolbar"><label class="select-control">Role <select v-model="role" aria-label="Filter by role"><option value="all">All</option><option value="seat">Seat</option><option value="standby">Standby</option><option value="team">Team</option></select></label><label class="select-control">Sort <select v-model="sort" aria-label="Sort uptime"><option value="uptime-desc">Uptime, highest first</option><option value="uptime-asc">Uptime, lowest first</option><option value="node">Node name</option><option value="role">Role</option></select></label></div>
          <div class="uptime-legend" aria-label="Sample legend"><span v-for="(label, state) in cellLabel" :key="state"><i class="uptime-cell" :data-state="state" aria-hidden="true"></i>{{ label }}</span></div>
          <div class="data-table-wrap"><table class="data-table uptime-table" title="Coordinator tally: public sample outcomes and availability"><caption class="sr-only">Validator uptime and per-sample outcomes</caption><thead><tr><th>Rank</th><th>Node / operator label</th><th>Role</th><th>Uptime / {{ data.threshold_percent }}% threshold</th><th>Samples · oldest first</th></tr></thead><tbody>
            <tr v-for="(row, index) in rows" :key="row.validator_id"><td>{{ index + 1 }}</td><td><strong>{{ row.node }}</strong><small class="validator-cell-note">{{ row.operator_label }}</small><details><summary>Public identity</summary><p>Website: not provided · Description: not provided · Icon: not provided.</p><p class="mono">Pool {{ row.pool }}</p><p v-for="id in row.key_ids" :key="id" class="mono">Key {{ id }}</p><p v-for="id in row.adnl_ids" :key="id" class="mono">ADNL {{ id }}</p></details><small v-for="event in row.events" :key="`${event.kind}-${event.election_id}`" class="validator-cell-note">{{ event.kind }} · election {{ event.election_id }}</small></td><td><span class="status-badge">{{ row.role }}</span></td><td><strong>{{ row.uptime.percent === null ? 'Pending' : `${row.uptime.percent.toFixed(2)}%` }}</strong><meter v-if="row.uptime.percent !== null" min="0" max="100" :low="data.threshold_percent" optimum="100" :value="row.uptime.percent" :aria-label="`${row.node} availability; threshold ${data.threshold_percent} percent`"></meter><small class="validator-cell-note">{{ row.uptime.signed }} / {{ row.uptime.assessed }} · {{ row.uptime.result }}</small><details title="Coordinator: verified finality tally"><summary>Signing and term history</summary><p>{{ row.signing.credits }} verified sample credits · {{ row.signing.ratio_to_best ?? 'Unknown' }}% of best · delinquent {{ row.signing.delinquent === null ? 'unknown' : row.signing.delinquent }}</p><p>Funding: {{ row.funding_state }}</p><p v-for="term in row.term_history" :key="term.term_id">Term {{ term.term_id }} · {{ term.uptime.percent === null ? 'Pending' : `${term.uptime.percent}%` }} · {{ term.uptime.signed }}/{{ term.uptime.assessed }}</p></details></td><td><div class="uptime-cells"><span v-for="(cell, i) in row.samples" :key="cell.sample_id" class="uptime-cell" :data-state="cell.state" tabindex="0" :aria-label="`${cell.sample_id}: ${cellLabel[cell.state]}`" :title="`${cell.sample_id} · ${utc(data.samples[i]!.start)} · ${cellLabel[cell.state]}${cell.exception ? ` · ${cell.exception}` : ''}${!cell.assessed && cell.state !== 'excused' ? ' · after vacancy, not assessed' : ''}`">{{ ({ signed: 'S', missed: 'M', excused: 'E', pending: '?', 'not-elected': 'N' })[cell.state] }}</span></div></td></tr>
            <tr v-if="!rows.length"><td colspan="5">No validators in this role.</td></tr>
          </tbody></table></div>
        </section>
        <ValidatorTermHistory :tally="data" />
        <section v-if="standby.length" class="surface page-surface uptime-standby"><h2>Standby lite servers</h2><p>Synced probes count until the first term after promotion. A missing or erroneous probe stays pending.</p><ul><li v-for="row in standby" :key="row.node"><strong>{{ row.node }}</strong> · {{ row.samples.at(-1)?.probe ?? 'Awaiting probe' }}</li></ul></section>
      </template>
    </LoadState>
  </div>
</template>

<style scoped>
.uptime-standby { padding: 1.25rem; }
.uptime-notice { padding: 1rem; margin-bottom: 1.5rem; }
.uptime-time { font-size: .85rem; }
.uptime-identity { overflow-wrap: anywhere; font-size: .8rem; margin: 1rem 0; color: var(--text-soft); }
.uptime-legend { display: flex; flex-wrap: wrap; gap: .75rem; margin: 1rem 0; font-size: .8rem; }
.uptime-legend span { display: inline-flex; align-items: center; gap: .3rem; }
.uptime-cells { display: flex; flex-wrap: wrap; gap: 3px; min-width: 240px; max-width: 480px; }
.uptime-cell { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 22px; border: 1px solid currentColor; border-radius: 3px; font-size: 10px; font-style: normal; }
.uptime-cell[data-state="signed"] { background: #1c6743; color: #fff; }
.uptime-cell[data-state="missed"] { background: #a02d35; color: #fff; }
.uptime-cell[data-state="excused"] { background: #3b579b; color: #fff; }
.uptime-cell[data-state="pending"] { background: #755100; color: #fff; }
.uptime-cell[data-state="not-elected"] { background: #565b68; color: #fff; }
.uptime-cell:focus { outline: 3px solid var(--accent); outline-offset: 2px; }
.uptime-table details { max-width: 260px; overflow-wrap: anywhere; }
.uptime-table meter { display: block; width: 110px; margin-top: .4rem; }
</style>
