import { describe, expect, it, vi } from "vitest";
import { once, shutdownInOrder } from "./shutdown.js";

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

  it("stops waiting for the loops at the bound, then closes the database", async () => {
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

  it("does not bound closing the server or the database", async () => {
    const server = deferred(), database = deferred();
    let settled = false;
    const stopping = shutdownInOrder({
      abort: new AbortController(),
      workers: [],
      closeServer: () => server.promise,
      closeDatabase: () => database.promise,
      drainTimeoutMs: 10,
    }).then((outcome) => { settled = true; return outcome; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(settled).toBe(false);
    server.resolve();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(settled).toBe(false);
    database.resolve();
    await expect(stopping).resolves.toBe("drained");
  });
});

describe("once", () => {
  it("runs the stop once and hands later callers the same promise", async () => {
    const stop = vi.fn(async () => "stopped");
    const shutdown = once(stop);
    const first = shutdown();
    expect(shutdown()).toBe(first);
    await expect(first).resolves.toBe("stopped");
    expect(shutdown()).toBe(first);
    expect(stop).toHaveBeenCalledOnce();
  });
});
