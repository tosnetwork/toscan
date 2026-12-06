import { setTimeout as delay } from "node:timers/promises";

/**
 * Stops the service in order: abort the background loops, stop serving, let
 * each loop finish its current cycle, then close the database. Closing the
 * pool while a cycle still needs it fails that cycle with "Cannot use a pool
 * after calling end on the pool".
 *
 * This is a best-effort graceful stop; the service manager's stop timeout is
 * the hard limit. `drainTimeoutMs` bounds only the wait for the loops. Closing
 * the server waits for requests in flight, and closing the pool waits for
 * clients that are still checked out: neither is bounded here. A timed-out
 * loop is not cancelled either. A transaction it holds is neither interrupted
 * nor rolled back by closing the pool; it commits or fails on its own, and
 * the pool closes once the client is released.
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
  if (outcome === "timed_out") {
    console.warn(`background work did not stop within ${options.drainTimeoutMs} ms; closing the database once its clients are released`);
  }
  await options.closeDatabase();
  return outcome;
}

/**
 * Runs `stop` at most once: later calls, for example a second signal, get the
 * same promise instead of closing the pool again.
 */
export function once<T>(stop: () => Promise<T>): () => Promise<T> {
  let running: Promise<T> | undefined;
  return () => {
    running ??= stop();
    return running;
  };
}
