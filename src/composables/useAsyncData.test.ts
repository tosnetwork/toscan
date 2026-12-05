// Each case mounts its own small host component.
/* eslint-disable vue/one-component-per-file */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, nextTick, ref } from "vue";
import { mount } from "@vue/test-utils";
import { useAsyncData } from "./useAsyncData";
import { ExplorerFailure } from "@/api/failure";
import { TransportError } from "@/api/jsonRpc";

function mountLoader(loader: () => Promise<unknown>, refreshInterval?: number) {
  let state!: ReturnType<typeof useAsyncData>;
  const wrapper = mount(defineComponent({ setup() { state = useAsyncData(loader, [], { refreshInterval }); return () => h("div"); } }));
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

  it("runs a retry that fell due while the tab was hidden when the tab returns", async () => {
    let visibility: DocumentVisibilityState = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    const loader = vi.fn(async () => { throw new TransportError("TOS RPC is unavailable"); });
    const { wrapper } = mountLoader(loader);
    await settle();
    visibility = "hidden";
    await vi.advanceTimersByTimeAsync(10_000);
    expect(loader).toHaveBeenCalledTimes(1);
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(loader).toHaveBeenCalledTimes(2);
    wrapper.unmount();
  });

  it("stops polling a final answer and does not poll ahead of an outage's backoff", async () => {
    const final = vi.fn(async () => { throw new ExplorerFailure("gone", "not_found"); });
    const polled = mountLoader(final, 1_000);
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(final).toHaveBeenCalledTimes(1);
    polled.wrapper.unmount();

    const outage = vi.fn(async () => { throw new TransportError("TOS RPC is unavailable"); });
    const backing = mountLoader(outage, 1_000);
    await settle();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(outage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(outage).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(outage).toHaveBeenCalledTimes(2);
    backing.wrapper.unmount();
  });

  it("never starts a poll while the previous request is still unsettled", async () => {
    let calls = 0;
    const loader = vi.fn(() => { calls += 1; return calls === 1 ? Promise.resolve("first") : new Promise<string>(() => undefined); });
    const { wrapper } = mountLoader(loader, 1_000);
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(loader).toHaveBeenCalledTimes(2);
    wrapper.unmount();
  });

  it("clears the previous record's data when the watched source changes", async () => {
    const id = ref("a");
    let state!: ReturnType<typeof useAsyncData<string>>;
    const loader = vi.fn(() => id.value === "a" ? Promise.resolve("holders of a") : new Promise<string>(() => undefined));
    const wrapper = mount(defineComponent({ setup() { state = useAsyncData(loader, [id]); return () => h("div"); } }));
    await settle();
    expect(state.data.value).toBe("holders of a");
    id.value = "b";
    await settle();
    expect(state.data.value).toBeNull();
    wrapper.unmount();
  });
});
