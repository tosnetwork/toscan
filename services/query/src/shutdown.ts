import { setTimeout as delay } from "node:timers/promises";

/**
 * Stops the service in order: abort the background loops, stop serving, let
 * each loop finish its current cycle, then close the database. Closing the
 * pool while a cycle is still writing fails that cycle with "Cannot use a
 * pool after calling end on the pool" and rolls back its batch.
 *
 * The wait is bounded so a stuck request cannot hold the process past the
 * service manager's stop timeout; after it, the pool is closed anyway and the
 * open transaction rolls back.
 */
export async function shutdownInOrder(options: {
  abort: AbortController;
  workers: Promise<unknown>[];
  closeServer: () => Promise<void>;
  closeDatabase: () => Promise<void>;
  drainTimeoutMs: number;
}): Promise<"drained" | "timed_out"> {
  options.abort.abort();
  await options.closeServer();
  const timer = new AbortController();
  const outcome = await Promise.race([
    Promise.allSettled(options.workers).then(() => "drained" as const),
    delay(options.drainTimeoutMs, "timed_out" as const, { signal: timer.signal }).catch(() => "drained" as const),
  ]);
  timer.abort();
  if (outcome === "timed_out") console.warn(`background work did not stop within ${options.drainTimeoutMs} ms; closing the database anyway`);
  await options.closeDatabase();
  return outcome;
}
