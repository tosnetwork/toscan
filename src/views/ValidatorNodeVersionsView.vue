<script setup lang="ts">
import { computed } from "vue";
import AppIcon from "@/components/AppIcon.vue";
import CopyButton from "@/components/CopyButton.vue";
import LoadState from "@/components/LoadState.vue";
import PageHeading from "@/components/PageHeading.vue";
import { getValidatorNodeInfos } from "@/api/explorer";
import { fetchUptime } from "@/api/uptime";
import {
  clientLabel,
  commitUrl,
  recordAge,
  reportingTally,
  seatLabels,
  weightShare,
  type NodeInfoSet,
  type NodeInfosUnavailable,
} from "@/api/validatorNodeInfos";
import { useAsyncData } from "@/composables/useAsyncData";
import { compact, formatDate, formatInteger } from "@/utils/format";
import { validatorRouteKey } from "@/utils/validators";

// A validator sends a record about every ten minutes; a slower poll loses nothing.
const POLL_MS = 60_000;

const { data, loading, error, refresh } = useAsyncData(async () => {
  // Node names are an optional courtesy from the uptime publication: without
  // it the seats are shown by their identity alone.
  const [answer, tally] = await Promise.all([getValidatorNodeInfos(), fetchUptime().catch(() => null)]);
  return { answer, labels: answer.available ? seatLabels(tally, answer.infos) : new Map<string, string>() };
}, [], { refreshInterval: POLL_MS });

const infos = computed(() => data.value?.answer.available ? data.value.answer.infos : null);
const unavailable = computed<NodeInfosUnavailable | null>(() => data.value && !data.value.answer.available ? data.value.answer.reason : null);
const current = computed(() => infos.value?.current ?? null);
const reporting = computed(() => current.value ? reportingTally(current.value.summary) : null);
const sets = computed(() => {
  const list: { key: "current" | "next"; title: string; set: NodeInfoSet }[] = [];
  if (infos.value?.current) list.push({ key: "current", title: "Current validator set", set: infos.value.current });
  if (infos.value?.next) list.push({ key: "next", title: "Next validator set", set: infos.value.next });
  return list;
});
// With seats missing from the lists, a share is of the listed seats only.
const shareHeading = computed(() => infos.value?.incomplete ? "Weight share of listed seats" : "Weight share");

const UNAVAILABLE: Record<NodeInfosUnavailable, string> = {
  gateway: "The explorer's gateway does not forward the build-record method to its node. Nothing is known here about any validator's build until it does.",
  method: "The node behind this explorer runs a revision from before build records and does not know the method. Nothing is known here about any validator's build until that node is upgraded.",
  backend: "The explorer's RPC server knows the method, but the node behind it runs a revision from before build records. Nothing is known here about any validator's build until that node is upgraded.",
};

function stateTone(state: string): "positive" | "warning" | "neutral" {
  return state === "fresh" ? "positive" : state === "stale" ? "warning" : "neutral";
}
function stateLabel(state: string): string {
  return state === "none" ? "no record" : state;
}
function shortCommit(commit: string): string {
  return commit.slice(0, 10);
}
</script>

<template>
  <div class="container page-container">
    <PageHeading title="Node versions" eyebrow="Validators · self-reported" description="The build and protocol version each validator reports about itself, as received by the explorer's node.">
      <div class="heading-actions">
        <RouterLink class="button button--secondary" to="/validators">Validators</RouterLink>
        <RouterLink class="button button--secondary" to="/validators/sets">Chain membership</RouterLink>
        <button class="button button--secondary" type="button" @click="refresh"><AppIcon name="refresh" :size="17" />Refresh</button>
      </div>
    </PageHeading>
    <p class="surface versions-notice"><strong>Self-reported, not proven.</strong> Each record is a statement signed with a validator's own key: it shows what the key holder says the seat runs and does not prove which binary runs. Nothing on the chain acts on these figures.</p>

    <LoadState :loading="loading" :error="error" @retry="refresh">
      <template v-if="data">
        <section v-if="unavailable" class="surface versions-state" role="status" :data-unavailable="unavailable">
          <h2>The explorer's node does not provide build records yet</h2>
          <p>{{ UNAVAILABLE[unavailable] }}</p>
          <p>This page checks again every minute.</p>
        </section>

        <template v-else-if="infos">
          <section v-if="!infos.cache_warm || infos.incomplete" class="surface versions-state" role="status" aria-label="Partial view">
            <h2>Partial view</h2>
            <p v-if="!infos.cache_warm"><strong>The node is still collecting records.</strong> It has not yet listened for a full reporting round (about eleven minutes), so a seat shown as "no record" means "not known yet".</p>
            <p v-if="infos.incomplete"><strong>The lists below are shorter than the validator sets.</strong> {{ formatInteger(infos.left_out) }} left out for lack of room in the node's cache, {{ formatInteger(infos.unlisted) }} unlisted because the node could not name their seat. Totals and shares cover the listed seats only, not the whole set.</p>
          </section>

          <section v-if="!current" class="surface versions-state" role="status">
            <h2>The node has not loaded the validator sets yet</h2>
            <p>Until it has, it lists no seat and this page says nothing about any validator.</p>
          </section>

          <template v-if="current && reporting">
            <section class="metric-strip" aria-label="Build record summary">
              <div><small>Seats reporting</small><strong>{{ formatInteger(reporting.seats) }} / {{ formatInteger(current.summary.total.seats) }}</strong><span>Fresh record held by this node</span></div>
              <div><small>Stake weight reporting</small><strong>{{ weightShare(reporting.weight, current.summary.total.weight) }}</strong><span>{{ infos.incomplete ? 'Of the listed seats' : 'Of the current set' }}</span></div>
              <div><small>No record</small><strong>{{ formatInteger(current.summary.none.seats) }}</strong><span>Not the same as offline</span></div>
              <div><small>Stale</small><strong>{{ formatInteger(current.summary.stale.seats) }}</strong><span>Last record older than 30 minutes</span></div>
            </section>
            <p class="versions-identity mono">Node clock {{ formatDate(infos.now) }} · Key block {{ infos.key_block_seqno === null ? 'unknown' : formatInteger(infos.key_block_seqno) }} · Zero state {{ infos.zero_state_file_hash ?? 'unknown' }}</p>

            <section class="surface page-surface versions-section">
              <header class="section-heading"><div><h2>By supported protocol version</h2><p>Highest protocol version each fresh record says its build supports · the figure to read before a new version is activated</p></div></header>
              <div class="data-table-wrap"><table class="data-table versions-by-version">
                <caption class="sr-only">Current set by supported protocol version</caption>
                <thead><tr><th>Supported version</th><th>Seats</th><th>{{ shareHeading }}</th></tr></thead>
                <tbody>
                  <tr v-for="row in current.summary.by_supported_version" :key="row.supported_version"><td><strong>{{ row.supported_version }}</strong></td><td>{{ formatInteger(row.seats) }}</td><td>{{ weightShare(row.weight, current.summary.total.weight) }}</td></tr>
                  <tr v-if="!current.summary.by_supported_version.length"><td colspan="3" class="inline-empty">No seat of the current set has a fresh record at this node.</td></tr>
                </tbody>
              </table></div>
            </section>

            <section class="surface page-surface versions-section">
              <header class="section-heading"><div><h2>By build</h2><p>Client and source commit of the fresh records · seats without a fresh record are in no row</p></div></header>
              <div class="data-table-wrap"><table class="data-table versions-by-build">
                <caption class="sr-only">Current set by reported build</caption>
                <thead><tr><th>Client</th><th>Commit</th><th>Seats</th><th>{{ shareHeading }}</th></tr></thead>
                <tbody>
                  <tr v-for="row in current.summary.by_build" :key="`${row.client}:${row.commit}`">
                    <td>{{ clientLabel(row.client) }}</td>
                    <td>
                      <span v-if="row.commit" class="versions-commit"><a v-if="commitUrl(row.client, row.commit)" class="mono detail-link" :href="commitUrl(row.client, row.commit)!" :title="row.commit" target="_blank" rel="noopener noreferrer">{{ shortCommit(row.commit) }}</a><span v-else class="mono" :title="row.commit">{{ shortCommit(row.commit) }}</span><CopyButton :value="row.commit" label="commit" /></span>
                      <template v-else>Unknown build</template>
                    </td>
                    <td>{{ formatInteger(row.seats) }}</td><td>{{ weightShare(row.weight, current.summary.total.weight) }}</td>
                  </tr>
                  <tr v-if="!current.summary.by_build.length"><td colspan="4" class="inline-empty">No seat of the current set has a fresh record at this node.</td></tr>
                </tbody>
              </table></div>
            </section>
          </template>

          <section v-for="item in sets" :key="item.key" class="surface page-surface versions-section" :data-set="item.key">
            <header class="section-heading"><div><h2>{{ item.title }}</h2><p>{{ formatInteger(reportingTally(item.set.summary).seats) }} of {{ formatInteger(item.set.summary.total.seats) }} seats with a fresh record · the two sets are counted apart</p></div></header>
            <div class="data-table-wrap"><table class="data-table versions-seats">
              <caption class="sr-only">{{ item.title }}: reported builds</caption>
              <thead><tr><th>Validator</th><th>{{ shareHeading }}</th><th>State</th><th>Client</th><th>Commit</th><th>Supported version</th><th>Record age</th></tr></thead>
              <tbody>
                <tr v-for="row in item.set.validators" :key="row.validator_id">
                  <td><strong v-if="data.labels.get(row.validator_id)">{{ data.labels.get(row.validator_id) }}</strong><RouterLink class="mono validator-table-link" :title="row.validator_id" :to="{ name: 'validator', params: { publicKey: validatorRouteKey(row.validator_id) } }">{{ compact(row.validator_id, 12, 10) }}</RouterLink></td>
                  <td>{{ weightShare(row.weight, item.set.summary.total.weight) }}</td>
                  <td><span class="status-badge" :data-tone="stateTone(row.state)" :data-state="row.state">{{ stateLabel(row.state) }}</span></td>
                  <template v-if="row.record">
                    <td>{{ clientLabel(row.record.client) }}</td>
                    <td>
                      <span v-if="row.record.commit" class="versions-commit"><a v-if="commitUrl(row.record.client, row.record.commit)" class="mono detail-link" :href="commitUrl(row.record.client, row.record.commit)!" :title="row.record.commit" target="_blank" rel="noopener noreferrer">{{ shortCommit(row.record.commit) }}</a><span v-else class="mono" :title="row.record.commit">{{ shortCommit(row.record.commit) }}</span><CopyButton :value="row.record.commit" label="commit" /></span>
                      <template v-else>Unknown build</template>
                    </td>
                    <td>{{ row.record.supported_version }}</td>
                    <td :title="`Issued ${formatDate(row.record.issued_at)}`">{{ recordAge(infos.now, row.record.issued_at) }}</td>
                  </template>
                  <template v-else><td>—</td><td>—</td><td>—</td><td>—</td></template>
                </tr>
                <tr v-if="!item.set.validators.length"><td colspan="7" class="inline-empty">This set is decided and the node lists no seat for it.</td></tr>
              </tbody>
            </table></div>
          </section>
        </template>
      </template>
    </LoadState>

    <p class="surface evidence-note"><strong>What a record proves.</strong> A record is self-reported and signed with the validator's own key. It shows what the holder of that key claims the seat runs: a client, a source commit and the highest protocol version supported. It does not prove the binary, its build options or local changes to it.</p>
    <p class="surface evidence-note"><strong>"No record" is not "offline".</strong> Nodes older than the first revision that reports publish nothing and appear as "no record". So does a validator whose records have not reached this node. A "stale" seat still shows its last record, which is more than 30 minutes old; it does not show that the validator stopped.</p>
    <p class="surface evidence-note"><strong>One node's view.</strong> The figures are what the explorer's node has received, at its own clock; another node may hold a different set of records at the same moment. Shares are computed here from the reported weights; the node itself states no share, no threshold and no verdict, and the figures are not a vote or a forecast of one.</p>
  </div>
</template>

<style scoped>
.versions-notice { padding: 1rem; margin-bottom: 1.5rem; }
.versions-state { padding: 1.25rem; margin-bottom: 1.5rem; }
.versions-state h2 { font-size: 16px; margin-bottom: .5rem; }
.versions-state p { margin: 0 0 .4rem; color: var(--text-soft); }
.versions-state p:last-child { margin-bottom: 0; }
.versions-identity { overflow-wrap: anywhere; font-size: .8rem; margin: 1rem 0; color: var(--text-soft); }
.versions-section { margin-bottom: 1.5rem; }
.versions-commit { display: inline-flex; align-items: center; gap: .35rem; }
</style>
