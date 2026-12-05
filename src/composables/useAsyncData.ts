import { onBeforeUnmount, onMounted, ref, watch, type Ref } from "vue";
import { recordClientDiagnostic } from "@/observability/client";
import { failureKind, rememberFailure } from "@/api/failure";

const FIRST_RETRY_MS = 2_000;
const MAX_RETRY_MS = 60_000;

interface AsyncDataOptions {
  refreshInterval?: number;
  retry?: boolean;
  resetOnLoad?: boolean;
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
  let failures = 0;

  function clearRetry() {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = undefined;
  }

  async function load(silent = false) {
    clearRetry();
    const current = ++request;
    if (!silent || data.value === null) loading.value = true;
    error.value = null;
    if (options.resetOnLoad) data.value = null;
    try {
      const next = await loader();
      if (current === request) {
        data.value = next;
        failures = 0;
      }
    } catch (reason) {
      if (current === request) {
        const kind = failureKind(reason);
        const message = reason instanceof Error && reason.message ? reason.message : "Something went wrong";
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
            if (document.visibilityState === "visible") void load(false);
          }, delay);
        }
      }
    } finally {
      if (current === request) loading.value = false;
    }
  }

  async function refresh() {
    await load(false);
  }

  function poll() {
    if (document.visibilityState === "visible" && !loading.value) void load(true);
  }

  onMounted(() => {
    void refresh();
    if (options.refreshInterval && options.refreshInterval > 0) {
      timer = setInterval(poll, options.refreshInterval);
      document.addEventListener("visibilitychange", poll);
    }
  });
  onBeforeUnmount(() => {
    if (timer) clearInterval(timer);
    clearRetry();
    document.removeEventListener("visibilitychange", poll);
    request += 1;
  });
  if (watchSources.length) watch(watchSources, () => void refresh());
  return { data, loading, error, refresh };
}
