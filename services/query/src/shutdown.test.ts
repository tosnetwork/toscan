import { describe, expect, it, vi } from "vitest";
import { shutdownInOrder } from "./shutdown.js";

function deferred() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("shutdownInOrder", () => {
  it("closes the database only after every background loop has finished its cycle", async () => {
    const abort = new AbortController();
    const events: string[] = [];
    const cycle = deferred();
    const worker = cycle.promise.then(() => { events.push("worker done"); });
    const stopping = shutdownInOrder({
      abort,
      workers: [worker, Promise.resolve()],
      closeServer: async () => { events.push("server closed"); },
      closeDatabase: async () => { events.push("database closed"); },
      drainTimeoutMs: 5_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(abort.signal.aborted).toBe(true);
    expect(events).toEqual(["server closed"]);
    cycle.resolve();
    await expect(stopping).resolves.toBe("drained");
    expect(events).toEqual(["server closed", "worker done", "database closed"]);
  });

  it("still closes the database when a loop fails", async () => {
    const closeDatabase = vi.fn(async () => undefined);
    await expect(shutdownInOrder({
      abort: new AbortController(),
      workers: [Promise.reject(new Error("cycle failed"))],
      closeServer: async () => undefined,
      closeDatabase,
      drainTimeoutMs: 5_000,
    })).resolves.toBe("drained");
    expect(closeDatabase).toHaveBeenCalledOnce();
  });

  it("closes the database after the bound when a loop does not stop", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const closeDatabase = vi.fn(async () => undefined);
    const started = Date.now();
    await expect(shutdownInOrder({
      abort: new AbortController(),
      workers: [new Promise(() => undefined)],
      closeServer: async () => undefined,
      closeDatabase,
      drainTimeoutMs: 50,
    })).resolves.toBe("timed_out");
    expect(Date.now() - started).toBeGreaterThanOrEqual(45);
    expect(closeDatabase).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});
