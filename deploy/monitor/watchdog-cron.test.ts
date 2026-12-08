import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const script = join(__dirname, "watchdog-cron.sh");
let dir = "";

function executable(path: string, body: string) {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "watchdog-cron-"));
  mkdirSync(join(dir, "home"));
  // Both passed by absolute path, so no real node or gh on the machine runs.
  executable(join(dir, "fake-node"), `printf '%s|%s|%s|%s\\n' "$1" "$GH_REPO" "$RUN_URL" "$TOSCAN_MONITOR_NOTIFY" >> "${join(dir, "node-calls")}"
printf '{"healthy":false}\\nsecond line'
exit "\${FAKE_NODE_STATUS:-0}"`);
  executable(join(dir, "fake-gh"), `[ "$*" = "variable get TOSCAN_MONITOR_NOTIFY" ] || exit 9
[ -n "\${FAKE_GH_FAIL:-}" ] && exit 1
echo oncall`);
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function run(env: Record<string, string> = {}) {
  return spawnSync("sh", [script], {
    env: {
      HOME: join(dir, "home"), PATH: "/usr/bin:/bin",
      TOSCAN_MONITOR_NODE: join(dir, "fake-node"), TOSCAN_MONITOR_GH: join(dir, "fake-gh"),
      TOSCAN_MONITOR_WATCHDOG_LOG: join(dir, "logs/watchdog.log"), ...env,
    },
    encoding: "utf8",
  });
}

it("runs the watchdog beside it with the repository and notify logins, and returns its status", () => {
  expect(run().status).toBe(0);
  expect(run({ FAKE_NODE_STATUS: "1" }).status).toBe(1);
  const calls = readFileSync(join(dir, "node-calls"), "utf8").trim().split("\n");
  expect(calls).toEqual(Array(2).fill(`${join(__dirname, "watchdog.mjs")}|tosnetwork/toscan|external cron|oncall`));
  const lines = readFileSync(join(dir, "logs/watchdog.log"), "utf8").split("\n");
  expect(lines).toHaveLength(3);
  expect(lines[0]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ rc=0 \{"healthy":false\} second line$/);
  expect(lines[1]).toMatch(/ rc=1 /);
});

it("still runs the watchdog when the notify variable cannot be read", () => {
  expect(run({ FAKE_GH_FAIL: "1" }).status).toBe(0);
  expect(readFileSync(join(dir, "node-calls"), "utf8")).toMatch(/\|external cron\|\n$/);
});

it("fails when the log cannot be written", () => {
  const readOnly = join(dir, "ro");
  mkdirSync(readOnly);
  chmodSync(readOnly, 0o555);
  expect(run({ TOSCAN_MONITOR_WATCHDOG_LOG: join(readOnly, "w.log") }).status).not.toBe(0);
});
