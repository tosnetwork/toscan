<script setup lang="ts">
import { computed } from "vue";
import { RouterLink } from "vue-router";
import AppIcon from "./AppIcon.vue";
import { useLocale } from "@/i18n";
import { rememberedFailureKind } from "@/api/failure";
const props = defineProps<{ loading: boolean; error?: string | null; empty?: boolean; emptyTitle?: string }>();
defineEmits<{ retry: [] }>();
const { t } = useLocale();
// A missing record or invalid input is an answer, not an outage: say what it
// means and where to go next instead of offering a retry that cannot help.
const kind = computed(() => props.error ? rememberedFailureKind(props.error) : "unavailable");
const title = computed(() => kind.value === "not_found" ? "Not found" : kind.value === "invalid" ? "Invalid request" : "Unable to load this view");
</script>

<template>
  <div v-if="loading" class="load-state" aria-live="polite">
    <span class="spinner"></span><span>{{ t('Loading verified network data…') }}</span>
  </div>
  <div v-else-if="error && kind !== 'unavailable'" class="load-state load-state--notice" role="status" :data-failure="kind">
    <strong>{{ t(title) }}</strong><span>{{ error }}</span>
    <span class="load-state__actions">
      <RouterLink class="button button--secondary" to="/"><AppIcon name="search" :size="17" />{{ t('Search the explorer') }}</RouterLink>
      <button v-if="kind === 'not_found'" class="button button--secondary" type="button" @click="$emit('retry')"><AppIcon name="refresh" :size="17" />{{ t('Check again') }}</button>
    </span>
  </div>
  <div v-else-if="error" class="load-state load-state--error" role="alert" data-failure="unavailable">
    <strong>{{ t(title) }}</strong><span>{{ error }}</span>
    <button class="button button--secondary" type="button" @click="$emit('retry')"><AppIcon name="refresh" :size="17" />{{ t('Try again') }}</button>
  </div>
  <div v-else-if="empty" class="load-state">
    <!-- A page's own empty title already says what is missing; the generic line is only for pages without one. -->
    <strong>{{ t(emptyTitle ?? 'Nothing here yet') }}</strong><span v-if="!emptyTitle">{{ t('No indexed records match this view.') }}</span>
  </div>
  <slot v-else />
</template>
