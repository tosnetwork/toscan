import { describe, expect, it, vi } from "vitest";
import type { App } from "vue";
import type { Router } from "vue-router";
import { mountWhenRouted } from "./mountWhenRouted";

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("mountWhenRouted", () => {
  it("waits for the first navigation before mounting", async () => {
    const ready = deferred();
    const mount = vi.fn();
    const done = mountWhenRouted({ mount } as unknown as App, { isReady: () => ready.promise } as unknown as Router, "#app");
    await Promise.resolve();
    expect(mount).not.toHaveBeenCalled();
    ready.resolve();
    await done;
    expect(mount).toHaveBeenCalledWith("#app");
  });

  it("still mounts when the first navigation fails", async () => {
    const ready = deferred();
    const mount = vi.fn();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const done = mountWhenRouted({ mount } as unknown as App, { isReady: () => ready.promise } as unknown as Router, "#app");
    ready.reject(new Error("chunk failed"));
    await done;
    expect(mount).toHaveBeenCalledWith("#app");
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
});
