<script setup lang="ts">
import { computed, toRef, ref } from "vue";
import { fetchValidatorStatistics, verifyStatistics } from "@/api/validatorStatistics";
import { STALE_SECONDS, type UptimeData } from "@/api/uptime";
import { useAsyncData } from "@/composables/useAsyncData";
import { composite, percent, weightedGroups } from "../../services/query/src/validatorStatistics";
import { formatInteger, formatTos } from "@/utils/format";
import TrendChart from "./TrendChart.vue";
const props=defineProps<{tally:UptimeData|null;now?:number}>();
const {data,error,refresh}=useAsyncData(()=>fetchValidatorStatistics(props.tally),[toRef(props,"tally")],{refreshInterval:30000,retry:false,keepOnChange:true});
// A response accepted before the tally arrived must be checked again before
// either chain figures or coordinator-derived scores can use the cached value.
const checked=computed(()=>{
 if(error.value || !data.value)return {data:null,error:error.value};
 try{return {data:verifyStatistics(data.value,props.tally),error:null};}
 catch(reason){return {data:null,error:reason instanceof Error?reason.message:"Chain statistics verification failed."};}
});
const stats=computed(()=>checked.value.data?.result);
// Keep the original tally as the network anchor even after its metrics expire.
const freshTally=computed(()=>{
 if(!props.tally)return null;
 const age=(props.now??Date.now()/1000)-props.tally.generated_at;
 return age>=-300 && age<=STALE_SECONDS ? props.tally : null;
});
const roleFilter=ref("all");
const metricSort=ref("weight");
const rows=computed(()=>stats.value?.validators.map(v=>{
 const tally=freshTally.value?.validators.find(p=>p.validator_id===v.validator_id);
 return {...v,tally,score:composite(tally?.signing.ratio_to_best??null,tally?.uptime.percent??null,v.production.ratio)};
})?.filter(v=>roleFilter.value==="all" || v.tally?.role===roleFilter.value).sort((a,b)=>{
 const metric=(v:typeof a)=>metricSort.value==="stake"?(v.active_stake===null?null:BigInt(v.active_stake)):metricSort.value==="score"?v.score:metricSort.value==="production"?v.production.ratio:metricSort.value==="signing"?(v.tally?.signing.ratio_to_best??null):metricSort.value==="name"?(v.tally?.node??v.pool):BigInt(v.weight);
 const left=metric(a),right=metric(b);
 if(left===null)return right===null?a.pool.localeCompare(b.pool):1;
 if(right===null)return -1;
 if(left===right)return a.pool.localeCompare(b.pool);
 return metricSort.value==="name"?(left<right?-1:1):(left>right?-1:1);
}) ?? []);
const delinquent=computed(()=>{
 let count=0,weight=0n,unknown=0,elected=0;
 for(const v of (stats.value?.validators??[]).filter(v=>v.elected)) {
   elected++;
   const samples=freshTally.value?.samples ?? [];
   const latest=[...samples].sort((a,b)=>b.start-a.start || Number(b.kind==="handover")-Number(a.kind==="handover"))[0];
   const verdict=latest && stats.value && latest.start>=stats.value.term.since ? freshTally.value?.validators.find(t=>t.validator_id===v.validator_id)?.signing.delinquent : null;
   if(verdict===true){count++;weight+=BigInt(v.weight);}else if(verdict==null)unknown++;
 }
 return {count,weight:weight.toString(),unknown,elected};
});
const currentTerm=computed(()=>freshTally.value?.terms.find(t=>t.since===stats.value?.term.since));
const timeSeries=computed(()=>[...(checked.value.data?.history??[])].sort((a,b)=>a.term.since-b.term.since));
const country=computed(()=>weightedGroups((stats.value?.validators??[]).filter(v=>v.elected).map(v=>({weight:v.weight,group:v.location?.country??null}))));
const asn=computed(()=>weightedGroups((stats.value?.validators??[]).filter(v=>v.elected).map(v=>({weight:v.weight,group:v.location?.asn?String(v.location.asn):null}))));
const versions=computed(()=>weightedGroups((stats.value?.validators??[]).filter(v=>v.elected).map(v=>({weight:v.weight,group:v.protocol_reports.length ? v.protocol_reports.map(p=>`v${p.version}/${p.capabilities}`).join(", ") : null}))));
const city=computed(()=>weightedGroups((stats.value?.validators??[]).filter(v=>v.elected).map(v=>({weight:v.weight,group:v.location?.city?`${v.location.country??"Unknown"}/${v.location.city}`:null}))));
function amount(v:string|null|undefined){return v==null?"Unavailable":`${formatTos(v,9)} TOS`;}
function ratio(v:number|null|undefined){return v==null?"Unavailable":`${v.toFixed(2)}%`;}
// The production ratio needs every block of the term attributed. Coverage is
// stated as it is: some blocks may still be queued, others refused for good.
function coverage(p:{attributed:number;observed_blocks:number}){const share=p.observed_blocks?Math.floor(p.attributed/p.observed_blocks*100):0;return `Attributed ${p.attributed.toLocaleString("en-US")} of ${p.observed_blocks.toLocaleString("en-US")} term blocks (${share}%); the ratio needs all of them`;}
// Software comes from an optional block field, so a producer may report none.
function software(v:{elected:boolean;protocol_reports:{version:number}[];production:{produced:number;attributed:number;observed_blocks:number}}){
 if(v.protocol_reports.length)return v.protocol_reports.map(p=>`v${p.version}`).join(", ");
 if(!v.elected)return "—";
 if(v.production.produced>0)return "No version reported";
 return v.production.attributed===v.production.observed_blocks?"No blocks created":"None among attributed blocks";
}
</script>
<template>
  <section class="surface page-surface analytics-panel" aria-label="Chain validator statistics">
    <header class="section-heading"><div><h2>Chain statistics</h2><p>Each figure identifies chain, coordinator or derived evidence. Unknown is never zero.</p></div><button class="button button--secondary" type="button" @click="refresh">Refresh chain</button></header>
    <p v-if="checked.error" role="status">Chain statistics unavailable: {{ checked.error }}</p><p v-else-if="!stats">Waiting for a named chain checkpoint.</p>
    <p v-if="!freshTally" role="status">Coordinator metrics unavailable: no fresh tally. Signing, uptime, delinquency and composite scores are unavailable; chain-only figures are independent.</p>
    <template v-if="stats">
      <p v-if="stats.history_rows?.truncated" role="status">History truncated: showing {{ stats.history_rows.returned }} newest non-serving identities; {{ stats.history_rows.omitted }} older identities omitted. The full serving set is included.</p>
      <section class="metric-strip">
        <div title="Chain: current CP34 term; ordinal from coordinator schedule"><small>Term</small><strong>{{ currentTerm ? `${currentTerm.id}/${freshTally?.terms.length}` : freshTally ? 'Outside published schedule' : 'Coordinator schedule unavailable' }}</strong><span>{{ ratio(stats.term.percent) }} · {{ stats.term.remaining_seconds }} s remaining</span></div>
        <div title="Chain: the masterchain checkpoint these statistics were computed at. Indexed through is the block-indexing height recorded when they were published; the two can differ either way"><small>Statistics checkpoint</small><strong>#{{ formatInteger(stats.observed_mc_seqno) }}</strong><span>Indexed through #{{ formatInteger(stats.indexed_mc_seqno) }}</span></div>
        <div title="Chain: Elector frozen stake, not CP34 normalized voting weight"><small>Active / effective stake</small><strong>{{ amount(stats.total_stake) }}</strong><span>Open election {{ stats.open_election_stake != null ? amount(stats.open_election_stake) : stats.economics_error ? 'Unavailable' : 'none open now' }}</span></div>
        <div title="Derived: current elected members joined to the latest judged coordinator window"><small>Delinquent</small><strong>{{ freshTally && delinquent.count === 0 && delinquent.unknown > 0 && delinquent.unknown === delinquent.elected ? 'Awaiting sample' : `${delinquent.count} known / ${delinquent.unknown} unknown` }}</strong><span>{{ ratio(percent(BigInt(delinquent.weight),BigInt(stats.total_weight))) }} voting weight known delinquent</span></div>
      </section>
      <p title="Chain: CP15 scheduling boundaries">Scheduled election open {{ stats.term.election_opens_at ? new Date(stats.term.election_opens_at*1000).toISOString() : 'Unavailable' }} · close {{ stats.term.election_closes_at ? new Date(stats.term.election_closes_at*1000).toISOString() : 'Unavailable' }}. Failed elections may retain the serving set.</p>
      <p title="Chain: current voting weights; strict greater-than thresholds">Halting coefficient (&gt; ⅓): <strong>{{ stats.halting.coefficient }}</strong>; control (&gt; ⅔): <strong>{{ stats.control.coefficient }}</strong>.</p>
      <details><summary>Smallest threshold-crossing sets</summary><p class="mono">Halting: {{ stats.halting.members.join(', ') }}</p><p class="mono">Control: {{ stats.control.members.join(', ') }}</p></details>
      <p role="status">Production: {{ stats.sources.production }}. Software: {{ stats.sources.software }}. Location: {{ stats.sources.location }}.</p>
      <p v-if="stats.economics_error" role="status">Economic evidence unavailable: {{ stats.economics_error }}</p>
      <div class="validator-toolbar"><label class="select-control">Role <select v-model="roleFilter" aria-label="Filter chain rows by role"><option value="all">All</option><option value="seat">Seat</option><option value="team">Team</option><option value="standby">Standby</option></select></label><label class="select-control">Rank by <select v-model="metricSort" aria-label="Rank validator statistics"><option value="weight">Voting weight</option><option value="stake">Active stake</option><option value="signing">Signing ratio</option><option value="production">Production reference ratio</option><option value="score">Composite score</option><option value="name">Name</option></select></label></div>
      <div class="data-table-wrap" tabindex="0" role="region" aria-label="Validator metrics table"><table class="data-table"><caption class="sr-only">Per-validator chain and derived metrics</caption><thead><tr><th>Validator / profile</th><th title="Chain: CP34 voting weight">Weight share</th><th title="Chain: Elector at the named checkpoint">Stake / held / activating / credit</th><th title="Coordinator: verified finality sampling">Signing</th><th title="Chain-derived: observed masterchain creator counts; not leader-slot skip counts">Production</th><th title="Chain: producer protocol capabilities; release string not encoded">Software</th><th title="Network observation + offline database; no application data">Location</th><th title="Derived informational score, never a reward rule">Score</th></tr></thead><tbody>
        <tr v-for="v in rows" :key="v.validator_id"><td>{{ v.tally?.node ?? v.pool }}<small>{{ v.elected?'Elected':'Not elected' }}</small><small>Single nominator · 0% commission</small></td><td title="Chain: CP34 voting weight, not TOS stake">{{ ratio(v.weight_share) }}<small>{{ v.weight }} weight units</small></td><td title="Chain: Elector at the named checkpoint">{{ amount(v.active_stake) }}<small>Held {{ amount(v.held_stake) }}</small><small>Activating {{ amount(v.activating_stake) }}</small><small>Deactivating {{ amount(v.deactivating_stake) }}</small><small>Returned, unclaimed credit {{ amount(v.returned_credit) }}</small></td><td title="Coordinator: verified finality samples, not individual vote messages">{{ v.tally?.signing.credits ?? 'Unavailable' }} sample credits<small>{{ ratio(v.tally?.signing.ratio_to_best) }} of best</small><small>Last signed {{ v.tally?.signing.last_signed_at ? new Date(v.tally.signing.last_signed_at*1000).toISOString() : 'Unavailable' }}</small></td><td title="Derived from attributed indexed blocks and weight-based production reference; not actual skipped slots"><template v-if="!v.elected">Not in this term's set</template><template v-else-if="v.production.ratio !== null">{{ ratio(v.production.ratio) }} of weight reference<small>{{ v.production.produced }} of {{ v.production.observed_blocks }} term blocks · reference {{ v.production.expected?.toFixed(2) }}</small><small>Shortfall {{ ratio(v.production.shortfall_percent) }}</small></template><template v-else-if="v.production.observed_blocks > 0">{{ v.production.produced }} among attributed blocks<small>{{ coverage(v.production) }}</small></template><template v-else>No term blocks indexed yet</template></td><td title="Chain: BlockInfo gen_software of blocks attributed to this validator; the client release is not broadcast">{{ software(v) }}<small v-for="p in v.protocol_reports" :key="`${p.version}/${p.capabilities}`">v{{ p.version }} · capabilities {{ p.capabilities }} · {{ p.blocks }} blocks</small></td><td title="Verified network DHT observation plus offline City/ASN database; never intake data"><template v-if="v.location">{{ v.location.public_address ?? 'Address not published' }}{{ v.location.public_port ? `:${v.location.public_port}` : '' }}<small>{{ [v.location.country, v.location.city].filter(Boolean).join(' · ') || 'Location not in database' }}</small><small v-if="v.location.asn">ASN {{ v.location.asn }}{{ v.location.provider ? ` · ${v.location.provider}` : '' }}</small></template><template v-else>Not yet observed on the network</template></td><td title="Derived: equal-weight informational formula; all components required">{{ v.score?.toFixed(2) ?? (v.elected && v.production.ratio === null && v.production.observed_blocks > v.production.attributed && v.tally?.signing.ratio_to_best != null && v.tally?.uptime.percent != null ? 'Needs full attribution' : 'Unavailable') }}</td></tr>
      </tbody></table></div>
      <p>Score = mean of signing-credit ratio to best, cumulative uptime and current-term weight-production-reference ratio, each capped at 100. All three must be known. Informational only; it does not decide rewards.</p>
      <details><summary>Per-election reward evidence</summary><p v-if="stats.rewards_error" role="status">{{ stats.rewards_error }}</p><p>Rewards follow the Elector's exact integer, stake-proportional rule. Realized reward means the Elector credited stake plus bonus at a finalized unfreeze, not that a wallet has claimed it. Estimated APY is not guaranteed.</p><ul><template v-for="v in rows" :key="v.validator_id"><li v-for="r in v.rewards" :key="r.election_id">{{ v.tally?.node ?? v.pool }} · election {{ r.election_id }} · allocated {{ amount(r.allocated_bonus) }} · realized {{ amount(r.realized_reward) }} · credit {{ amount(r.credited_amount) }} · estimated APY {{ ratio(r.estimated_apy) }}</li></template></ul></details>
      <h3>Concentration by network-observed location</h3><p title="Derived: voting weights, with unknown data retained in the denominator">Country: {{ country.map(g=>`${g.group}: ${ratio(g.share)}`).join(' · ') }}</p><p title="Derived: voting weight grouped by network-observed country/city; unknown coverage retained">City: {{ city.map(g=>`${g.group}: ${ratio(g.share)}`).join(' · ') }}</p><p title="Derived: voting weight grouped by network-observed ASN; unknown coverage retained">ASN: {{ asn.map(g=>`${g.group}: ${ratio(g.share)}`).join(' · ') }}</p><p>Protocol-version distribution: {{ versions.map(g=>`${g.group}: ${ratio(g.share)}`).join(' · ') }}. Block protocol reports are not client release identities.</p>
      <p><a href="https://db-ip.com">IP Geolocation by DB-IP</a> · offline Lite City and ASN databases · CC BY 4.0. Approximate location; ASN/provider does not establish a physical data centre. No online lookup.</p>
      <p>Not shown because the chain does not publish it: client release strings, leader-slot skips, physical data centres, and validator profiles (website, description, icon). Validators stake as single nominators, so there is no delegator count and commission is 0%.</p>
      <h3>Captured term history</h3><TrendChart :values="timeSeries.map(t=>t.elected_count)" :labels="timeSeries.map(t=>String(t.term.since))" title="Elected validators" value-label="Chain snapshots" />
      <TrendChart :values="timeSeries.filter(t=>t.total_stake!==null).map(t=>Number(BigInt(t.total_stake!))/1e9)" :labels="timeSeries.filter(t=>t.total_stake!==null).map(t=>String(t.term.since))" title="Frozen stake" value-label="Chain snapshots · TOS (chart rounded)" />
      <div class="data-table-wrap" tabindex="0" role="region" aria-label="Term stake history table"><table class="data-table"><caption class="sr-only">Term stake and protocol history</caption><thead><tr><th>Term start</th><th>Stake</th><th>Protocol reports</th></tr></thead><tbody><tr v-for="t in timeSeries" :key="t.term.since"><td>{{ new Date(t.term.since*1000).toISOString() }}</td><td>{{ t.total_stake == null ? 'Not captured' : amount(t.total_stake) }}</td><td>{{ t.block_protocol_versions.map(v=>`v${v.version}: ${v.blocks} blocks`).join(', ') || 'None attributed' }}</td></tr></tbody></table></div>
    </template>
  </section>
</template>
<style scoped>
.analytics-panel { padding: 1.25rem; margin-bottom: 1.5rem; }
.analytics-panel p, .analytics-panel details { margin: .8rem 0; }
.analytics-panel small { display: block; color: var(--text-soft); margin-top: .35rem; }
.analytics-panel .mono { overflow-wrap: anywhere; }
</style>
