#!/usr/bin/env node
// Checks that the public monitor is actually running. GitHub has not run
// monitor.yml on its own schedule, so it is dispatched from outside; if that
// stops, nothing else notices. This runs on a separate schedule and, when no
// monitor check has actually executed recently, dispatches one itself and
// opens an issue. The next check that finds a recent execution closes it.
// A disabled monitor workflow cannot be dispatched; that is reported in the
// issue, and the disable itself is left alone.
//
// The issue has its own title and marker, distinct from the site-outage
// incident, so the two never open, suppress or close each other.
import { execFileSync } from "node:child_process";

export const STALE_SECONDS = 30 * 60;
export const title = "Explorer monitor: runs stopped";
export const marker = "<!-- toscan-monitor-watchdog -->";

function owned(gh) {
  const listed = JSON.parse(gh(["issue", "list", "--state", "open", "--limit", "1000", "--json", "number,title"]));
  return listed
    .filter((issue) => issue.title === title)
    .filter((issue) => {
      const { body } = JSON.parse(gh(["issue", "view", String(issue.number), "--json", "body"]));
      return typeof body === "string" && body.split(/\r?\n/, 1)[0].trim() === marker;
    });
}

// The monitor.yml step that probes the site. A run counts only when this step
// actually ran (or is running): a created, queued or cancelled-before-start
// run proves nothing. A failing probe still counts as monitor activity; the
// outage itself is monitor.yml's own incident.
export const CHECK_STEP = "Check the public explorer";
const EXECUTED = new Set(["success", "failure"]);
const UNSTARTED = new Set(["queued", "requested", "waiting", "pending"]);

/**
 * Seconds since the newest monitor check actually executed, or null when none
 * of the recent runs shows one. Run-level timestamps equal the creation time,
 * so the job's own start time is used.
 */
export function newestCheckAge(gh, now) {
  // --all keeps a disabled workflow's history visible instead of failing.
  const runs = JSON.parse(gh(["run", "list", "--all", "--workflow", "monitor.yml", "--limit", "20", "--json", "databaseId,status"]));
  let newest = null;
  for (const run of runs) {
    if (UNSTARTED.has(run.status)) continue;
    const { jobs = [] } = JSON.parse(gh(["run", "view", String(run.databaseId), "--json", "jobs"]));
    for (const job of jobs) {
      const step = (job.steps ?? []).find((candidate) => candidate.name === CHECK_STEP);
      const ran = step && (step.status === "in_progress" || EXECUTED.has(step.conclusion));
      const started = Date.parse(job.startedAt);
      if (ran && Number.isFinite(started) && (newest === null || started > newest)) newest = started;
    }
  }
  return newest === null ? null : Math.max(0, Math.floor((now.getTime() - newest) / 1000));
}

export function checkMonitor({ gh, runUrl, notify = [], now = new Date() }) {
  let age = null;
  let lookupError = "";
  try {
    age = newestCheckAge(gh, now);
  } catch (error) {
    lookupError = String(error instanceof Error ? error.message : error).split(/\r?\n/, 1)[0].slice(0, 300);
  }
  if (age !== null && age <= STALE_SECONDS) {
    const closed = [];
    for (const issue of owned(gh)) {
      gh(["issue", "close", String(issue.number), "--comment", `Recovered: a monitor check ran ${age} s before ${now.toISOString()}. Run: ${runUrl}`]);
      closed.push(issue.number);
    }
    return { healthy: true, age, closed };
  }

  let dispatched = true;
  let dispatchError = "";
  try {
    gh(["workflow", "run", "monitor.yml"]);
  } catch (error) {
    dispatched = false;
    dispatchError = String(error instanceof Error ? error.message : error).split(/\r?\n/, 1)[0].slice(0, 300);
  }

  const existing = owned(gh);
  if (existing.length) return { healthy: false, age, dispatched, issue: "already-open", number: existing[0].number };
  const mentions = notify.map((login) => `@${login}`).join(" ");
  const body = [
    marker,
    lookupError
      ? `The monitor runs could not be read at ${now.toISOString()}: ${lookupError}`
      : age === null
        ? `None of the recent monitor runs executed its check, at ${now.toISOString()}.`
        : `The newest executed monitor check started ${Math.round(age / 60)} minutes before ${now.toISOString()}; checks are expected every 10 minutes.`,
    "",
    dispatched
      ? "This check dispatched one run. If runs stop again, the external dispatcher is not working: see the Scheduling notes in docs/OPERATIONS.md."
      : `Dispatching a run from this check also failed: ${dispatchError}`,
    "",
    `Run: ${runUrl}`,
    "",
    "This issue closes on the next check that finds a recently executed monitor check.",
    mentions ? `\nNotifying: ${mentions}` : "",
  ].join("\n");
  const args = ["issue", "create", "--title", title, "--body", body];
  for (const login of notify) args.push("--assignee", login);
  return { healthy: false, age, dispatched, issue: "opened", url: gh(args).trim() };
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const gh = (args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  const notify = (process.env.TOSCAN_MONITOR_NOTIFY ?? "")
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((login) => {
      if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login)) throw new Error(`invalid GitHub login: ${login}`);
      return login;
    });
  const result = checkMonitor({ gh, runUrl: process.env.RUN_URL ?? "", notify });
  console.log(JSON.stringify(result));
  // A red run is a second signal for whoever watches Actions.
  if (!result.healthy) process.exitCode = 1;
}
