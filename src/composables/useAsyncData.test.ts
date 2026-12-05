import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, nextTick } from "vue";
import { mount } from "@vue/test-utils";
import { useAsyncData } from "./useAsyncData";
import { ExplorerFailure } from "@/api/failure";
import { TransportError } from "@/api/jsonRpc";

function mountLoader(loader: () => Promise<unknown>) {
  let state!: ReturnType<typeof useAsyncData>;
  const wrapper = mount(defineComponent({ setup() { state = useAsyncData(loader); return () => h("div"); } }));
  return { wrapper, state: () => state };
}

async function settle() {
  for (let index = 0; index < 5; index += 1) await nextTick();
}

describe("useAsyncData retry policy", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([["invalid" as const], ["not_found" as const]])("does not retry a %s answer", async (kind) => {
    const loader = vi.fn(async () => { throw new ExplorerFailure("final answer", kind); });
    const { wrapper, state } = mountLoader(loader);
    await settle();
    expect(state().error.value).toBe("final answer");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(loader).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it("retries an outage with growing delays capped at a minute, and resets after success", async () => {
    let fail = true;
    const loader = vi.fn(async () => { if (fail) throw new TransportError("TOS RPC is unavailable"); return "ok"; });
    const { wrapper, state } = mountLoader(loader);
    await settle();
    const calls = () => loader.mock.calls.length;
    for (const delay of [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]) {
      const before = calls();
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(calls(), `before ${delay} ms`).toBe(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls(), `at ${delay} ms`).toBe(before + 1);
    }
    fail = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state().data.value).toBe("ok");
    expect(state().error.value).toBeNull();
    wrapper.unmount();
  });
});
