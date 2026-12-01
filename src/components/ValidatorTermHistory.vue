<script setup lang="ts">
import { computed } from "vue";
import type { UptimeData } from "@/api/uptime";
import TrendChart from "./TrendChart.vue";
const props=defineProps<{tally:UptimeData}>();
const terms=computed(()=>props.tally.terms.map(t=>{
 const histories=props.tally.validators.map(v=>v.term_history.find(h=>h.term_id===t.id)).filter(h=>h!==undefined);
 const signing=histories.reduce((n,h)=>n+h.signing_counted,0),signingAssessed=histories.reduce((n,h)=>n+h.signing_assessed,0);
 const counted=histories.reduce((n,h)=>n+h.uptime.signed,0),assessed=histories.reduce((n,h)=>n+h.uptime.assessed,0);
 return {...t,signing:signingAssessed?100*signing/signingAssessed:null,availability:assessed?100*counted/assessed:null};
}));
const observed=computed(()=>terms.value.filter(t=>t.signing!==null));
</script>
<template>
  <section class="surface page-surface term-panel" aria-label="Coordinator term history">
    <h2>Availability by term</h2><p title="Coordinator: counted signing samples divided by assessed signing samples; standby probes excluded">Verified signing ratio and total availability are separate. Pending samples remain assessed. Future terms remain unknown, never zero.</p>
    <TrendChart :values="observed.map(t=>t.signing!)" :labels="observed.map(t=>`Term ${t.id}`)" title="Network signing samples" value-label="Coordinator tally · percent" :format="v=>`${v.toFixed(2)}%`" />
    <p>Only observed terms appear in the line; see the table for unknown gaps.</p>
    <div class="data-table-wrap" tabindex="0" role="region" aria-label="Term signing history table"><table class="data-table"><caption class="sr-only">Coordinator availability per term</caption><thead><tr><th>Term</th><th>Start UTC</th><th>Signing ratio</th><th>Availability including standby</th></tr></thead><tbody><tr v-for="t in terms" :key="t.id"><td>{{ t.id }}</td><td>{{ new Date(t.since*1000).toISOString() }}</td><td>{{ t.signing===null?'Pending':`${t.signing.toFixed(2)}%` }}</td><td>{{ t.availability===null?'Pending':`${t.availability.toFixed(2)}%` }}</td></tr></tbody></table></div>
  </section>
</template>
<style scoped>.term-panel { padding: 1.25rem; margin-top: 1.5rem; }.term-panel p { margin: .8rem 0; }</style>
