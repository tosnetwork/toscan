import { onBeforeUnmount, onMounted, ref, watch, type Ref } from "vue";
import { recordClientDiagnostic } from "@/observability/client";
import { failureKind, failureMessage, rememberFailure, type FailureKind } from "@/api/failure";

const FIRST_RETRY_MS = 2_000;
const MAX_RETRY_MS = 60_000;

interface AsyncDataOptions {
  refreshInterval?: number;
  retry?: boolean;
  resetOnLoad?: boolean;
  // Keep showing the current data while a watched source changes. Only for a
  // source that re-checks the same record rather than naming another one.
  keepOnChange?: boolean;
}

export function useAsyncData<T>(
  loader: () => Promise<T>,
  watchSources: Ref<unknown>[] = [],
  options: AsyncDataOptions = {},
) {
  const data = ref<T | null>(null) as Ref<T | null>;
  const loading = ref(true);
  const error = ref<string | null>(null);
  let request = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  // A retry that fell due while the tab was hidden; it runs on return.
  let retryDue = false;
  let failures = 0;
  let lastFailure: FailureKind | null = null;
  // True while the latest request is unsettled, so a poll never replaces one
  // that is still waiting for its own timeout.
  let pending = false;

  function clearRetry() {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = undefined;
    retryDue = false;
  }

  async function load(silent = false) {
    clearRetry();
    const current = ++request;
    pending = true;
    if (!silent || data.value === null) loading.value = true;
    error.value = null;
    if (options.resetOnLoad) data.value = null;
    try {
      const next = await loader();
      if (current === request) {
        data.value = next;
        failures = 0;
        lastFailure = null;
      }
    } catch (reason) {
      if (current === request) {
        const kind = failureKind(reason);
        const message = failureMessage(reason);
        lastFailure = kind;
        rememberFailure(message, kind);
        error.value = message;
        recordClientDiagnostic({ type: "error", name: "Data load", detail: message });
        // Invalid input and missing records answer the same way every time;
        // only an unavailable source is worth asking again, and less often
        // the longer it stays down so open pages do not add to an outage.
        if (options.retry !== false && kind === "unavailable") {
          const delay = Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** Math.min(failures, 5));
          failures += 1;
          retryTimer = setTimeout(() => {
            retryTimer = undefined;
            if (document.visibilityState === "visible") void load(false);
            else retryDue = true;
          }, delay);
        }
      }
    } finally {
      if (current === request) {
        loading.value = false;
        pending = false;
      }
    }
  }

  async function refresh() {
    failures = 0;
    await load(false);
  }

  function poll() {
    if (document.visibilityState !== "visible" || loading.value || pending) return;
    // A final answer stays final, and an outage keeps its backoff.
    if (lastFailure === "invalid" || lastFailure === "not_found" || retryTimer || retryDue) return;
    void load(true);
  }

  function onVisibility() {
    if (document.visibilityState !== "visible") return;
    if (retryDue) {
      retryDue = false;
      void load(false);
      return;
    }
    if (timer) poll();
  }

  onMounted(() => {
    void refresh();
    if (options.refreshInterval && options.refreshInterval > 0) timer = setInterval(poll, options.refreshInterval);
    document.addEventListener("visibilitychange", onVisibility);
  });
  onBeforeUnmount(() => {
    if (timer) clearInterval(timer);
    clearRetry();
    document.removeEventListener("visibilitychange", onVisibility);
    request += 1;
  });
  // Another record: never leave the previous one's data on screen.
  if (watchSources.length) watch(watchSources, () => { if (!options.keepOnChange) data.value = null; void refresh(); });
  return { data, loading, error, refresh };
}
