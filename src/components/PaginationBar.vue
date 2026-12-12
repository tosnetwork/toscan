<script setup lang="ts">
import { computed } from "vue";
import AppIcon from "./AppIcon.vue";
import { useLocale } from "@/i18n";

// `rows` is how many records this page returned; with it the range is
// counted from what is shown rather than clamped to a total that may only be
// a lower bound (`totalIsLowerBound`).
const props = defineProps<{ total: number; offset: number; limit: number; complete?: boolean; cursorMode?: boolean; nextCursor?: string | null; rows?: number; totalIsLowerBound?: boolean }>();
const emit = defineEmits<{ change: [offset: number]; navigate: [direction: "previous" | "next"] }>();
const first = computed(() => props.total === 0 ? 0 : props.offset + 1);
const last = computed(() => props.rows === undefined ? Math.min(props.offset + props.limit, props.total) : props.offset + props.rows);
const shownTotal = computed(() => props.totalIsLowerBound ? `${Math.max(props.total, last.value).toLocaleString()}+` : props.total.toLocaleString());
const canPrevious = computed(() => props.offset > 0);
const canNext = computed(() => props.cursorMode ? Boolean(props.nextCursor) : props.offset + props.limit < props.total);
const { t } = useLocale();
</script>

<template>
  <nav v-if="total > limit || !complete" class="pagination" aria-label="Pagination">
    <p>
      <span v-if="total">{{ first }}–{{ last }} of {{ shownTotal }}</span>
      <span v-else>No indexed records</span>
      <small v-if="complete === false">Bounded node window</small>
    </p>
    <div>
      <button type="button" :disabled="!canPrevious" aria-label="Previous page" @click="cursorMode ? emit('navigate', 'previous') : emit('change', Math.max(0, offset - limit))">
        <AppIcon name="chevron" :size="15" /> {{ t('Previous') }}
      </button>
      <button type="button" :disabled="!canNext" aria-label="Next page" @click="cursorMode ? emit('navigate', 'next') : emit('change', offset + limit)">
        {{ t('Next') }} <AppIcon name="chevron" :size="15" />
      </button>
    </div>
  </nav>
</template>
