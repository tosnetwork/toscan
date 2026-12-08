import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const script = join(__dirname, "dispatch.sh");
let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dispatch-"));
  // Passed by absolute path, so a real gh on the machine is never run.
  mkdirSync(join(dir, "home"));
  const gh = join(dir, "fake-gh");
  writeFileSync(gh, `#!/bin/sh
printf '%s\\n' "$*" >> "${join(dir, "gh-calls")}"
case "$FAKE_GH" in
  ok) exit 0 ;;
  *) printf 'auth failed first\\\\nsecond\\\\cgone\\r\\nline two'; exit 7 ;;
esac
`);
  chmodSync(gh, 0o755);
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function run(fake: "ok" | "fail", log: string) {
  return spawnSync("sh", [script], {
    env: {
      HOME: join(dir, "home"), PATH: "/usr/bin:/bin", FAKE_GH: fake,
      TOSCAN_MONITOR_GH: join(dir, "fake-gh"), TOSCAN_MONITOR_DISPATCH_LOG: log,
    },
    encoding: "utf8",
  });
}

it("logs one line per dispatch and returns the dispatch's status", () => {
  const log = join(dir, "logs/dispatch.log");
  expect(run("ok", log).status).toBe(0);
  expect(run("fail", log).status).toBe(7);
  const lines = readFileSync(log, "utf8").split("\n");
  expect(lines).toHaveLength(3);
  expect(lines[0]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ ok$/);
  // Backslashes stay literal and CR/LF are flattened, so one failure is one line.
  expect(lines[1]).toMatch(/ FAIL auth failed first\\nsecond\\cgone {2}line two$/);
  expect(lines[2]).toBe("");
  expect(readFileSync(join(dir, "gh-calls"), "utf8")).toBe(
    "workflow run monitor.yml -R tosnetwork/toscan\n".repeat(2),
  );
});

it("fails when the log cannot be written", () => {
  const readOnly = join(dir, "ro");
  mkdirSync(readOnly);
  chmodSync(readOnly, 0o555);
  expect(run("ok", join(readOnly, "dispatch.log")).status).not.toBe(0);
});

it("keeps only the last 2,000 lines", () => {
  const log = join(dir, "dispatch.log");
  writeFileSync(log, Array.from({ length: 2100 }, (_, i) => `old ${i}`).join("\n") + "\n");
  expect(run("ok", log).status).toBe(0);
  const lines = readFileSync(log, "utf8").trimEnd().split("\n");
  expect(lines).toHaveLength(2000);
  expect(lines.at(-1)).toMatch(/ ok$/);
  expect(lines[0]).toBe("old 101");
});
