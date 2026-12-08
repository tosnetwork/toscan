import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CHECK_STEP, checkMonitor, marker, STALE_SECONDS, title } from "./watchdog.mjs";

const now = new Date("2026-12-08T03:00:00Z");
const ago = (seconds: number) => new Date(now.getTime() - seconds * 1000).toISOString();

interface Issue { number: number; title: string; body: string }
interface Step { name: string; status: string; conclusion: string }
interface Run { id: number; status: string; jobs: { startedAt: string | null; steps: Step[] }[] }

const step = (status: string, conclusion = "") => ({ name: CHECK_STEP, status, conclusion });
/** A run whose check step ran, with the job starting `seconds` ago. */
const executed = (id: number, seconds: number, conclusion = "success"): Run => ({
  id, status: "completed", jobs: [{ startedAt: ago(seconds), steps: [step("completed", conclusion)] }],
});

function fakeGh({ runs, issues = [], disabled = false }: { runs: Run[]; issues?: Issue[]; disabled?: boolean }) {
  const calls: string[][] = [];
  const gh = (args: string[]) => {
    calls.push(args);
    const [group, verb] = args;
    if (group === "run" && verb === "list") {
      // The real CLI resolves only active workflows unless --all is given.
      if (disabled && !args.includes("--all")) throw new Error("could not find any workflows named monitor.yml");
      return JSON.stringify(runs.map(({ id, status }) => ({ databaseId: id, status })));
    }
    if (group === "run" && verb === "view") {
      const run = runs.find((r) => r.id === Number(args[2]));
      return JSON.stringify({ jobs: run?.jobs ?? [] });
    }
    if (group === "workflow" && verb === "run") {
      if (disabled) throw new Error("HTTP 422: Workflow does not have 'workflow_dispatch' trigger or is disabled\nmore");
      return "";
    }
    if (group === "issue" && verb === "list") return JSON.stringify(issues.map(({ number, title: t }) => ({ number, title: t })));
    if (group === "issue" && verb === "view") return JSON.stringify({ body: issues.find((i) => i.number === Number(args[2]))?.body });
    if (group === "issue" && verb === "create") return "https://github.com/o/r/issues/9\n";
    if (group === "issue" && verb === "close") return "";
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  return { gh, calls };
}

const verbs = (calls: string[][]) => calls.map((c) => `${c[0]} ${c[1]}`);
const created = (calls: string[][]) => calls.find((c) => c[1] === "create");

describe("monitor watchdog", () => {
  it("does nothing but close its own issue when a check ran recently", () => {
    const { gh, calls } = fakeGh({
      runs: [executed(2, 100), executed(1, 700)],
      issues: [
        { number: 3, title, body: `${marker}\nstopped` },
        { number: 4, title, body: "a person's issue with the same title" },
        { number: 5, title: "Explorer monitor: https://x failing", body: "<!-- toscan-monitor origin=https://x -->" },
      ],
    });
    expect(checkMonitor({ gh, runUrl: "u", now })).toEqual({ healthy: true, age: 100, closed: [3] });
    expect(verbs(calls)).not.toContain("workflow run");
    expect(calls.filter((c) => c[1] === "close").map((c) => c[2])).toEqual(["3"]);
  });

  it("counts a check that ran and failed, and one still running, as monitor activity", () => {
    expect(checkMonitor({ ...fakeGh({ runs: [executed(1, 60, "failure")] }), runUrl: "u", now })).toMatchObject({ healthy: true, age: 60 });
    const running: Run = { id: 1, status: "in_progress", jobs: [{ startedAt: ago(30), steps: [step("in_progress")] }] };
    expect(checkMonitor({ ...fakeGh({ runs: [running] }), runUrl: "u", now })).toMatchObject({ healthy: true, age: 30 });
  });

  it("is not fooled by runs that keep being created but never execute the check", () => {
    const unexecuted: Run[] = [
      { id: 10, status: "queued", jobs: [] },
      { id: 9, status: "pending", jobs: [] },
      { id: 8, status: "waiting", jobs: [] },
      // Replaced while waiting: completed and cancelled, the check never ran.
      { id: 7, status: "completed", jobs: [{ startedAt: null, steps: [] }] },
      { id: 6, status: "completed", jobs: [{ startedAt: ago(200), steps: [step("completed", "skipped")] }] },
      { id: 5, status: "completed", jobs: [{ startedAt: ago(100), steps: [step("completed", "cancelled")] }] },
      // A job that started but stopped before the check step.
      { id: 4, status: "completed", jobs: [{ startedAt: ago(90), steps: [{ name: "Set up job", status: "completed", conclusion: "failure" }] }] },
    ];
    const { gh, calls } = fakeGh({ runs: [...unexecuted, executed(1, 3 * 3600)], issues: [{ number: 3, title, body: marker }] });
    const result = checkMonitor({ gh, runUrl: "u", now });
    expect(result).toMatchObject({ healthy: false, age: 10800, issue: "already-open", number: 3 });
    expect(verbs(calls)).not.toContain("issue close");
    // Queued runs are not even opened; every started one is inspected.
    expect(calls.filter((c) => c[1] === "view" && c[0] === "run").map((c) => c[2])).toEqual(["7", "6", "5", "4", "1"]);
  });

  it("uses the job start, so a run queued long ago that has just run counts", () => {
    const { gh } = fakeGh({ runs: [{ id: 1, status: "completed", jobs: [{ startedAt: ago(120), steps: [step("completed", "success")] }] }] });
    expect(checkMonitor({ gh, runUrl: "u", now })).toMatchObject({ healthy: true, age: 120 });
  });

  it("treats exactly the limit as recent and one second more as stopped", () => {
    expect(checkMonitor({ ...fakeGh({ runs: [executed(1, STALE_SECONDS)] }), runUrl: "u", now }).healthy).toBe(true);
    expect(checkMonitor({ ...fakeGh({ runs: [executed(1, STALE_SECONDS + 1)] }), runUrl: "u", now }).healthy).toBe(false);
  });

  it("dispatches a run and opens one notifying issue when checks have stopped", () => {
    const { gh, calls } = fakeGh({ runs: [executed(1, 3 * 3600)] });
    const result = checkMonitor({ gh, runUrl: "https://run", notify: ["oncall"], now });
    expect(result).toMatchObject({ healthy: false, age: 10800, dispatched: true, issue: "opened" });
    expect(calls).toContainEqual(["workflow", "run", "monitor.yml"]);
    const create = created(calls)!;
    expect(create.slice(0, 4)).toEqual(["issue", "create", "--title", title]);
    const body = create[5];
    expect(body.split("\n")[0]).toBe(marker);
    expect(body).toContain("180 minutes");
    expect(body).toContain("@oncall");
    expect(create.slice(6)).toEqual(["--assignee", "oncall"]);
  });

  it("opens no second issue while one is open", () => {
    const { gh, calls } = fakeGh({ runs: [executed(1, 7200)], issues: [{ number: 7, title, body: `${marker}\r\nx` }] });
    expect(checkMonitor({ gh, runUrl: "u", now })).toMatchObject({ healthy: false, issue: "already-open", number: 7 });
    expect(verbs(calls)).not.toContain("issue create");
    expect(verbs(calls)).toContain("workflow run");
  });

  it("still opens the issue when the monitor workflow is disabled, and leaves the disable alone", () => {
    const { gh, calls } = fakeGh({ runs: [executed(1, 7200)], disabled: true });
    const result = checkMonitor({ gh, runUrl: "u", now });
    expect(result).toMatchObject({ healthy: false, age: 7200, dispatched: false, issue: "opened" });
    expect(calls[0]).toContain("--all");
    expect(verbs(calls)).not.toContain("workflow enable");
    const body = created(calls)![5];
    expect(body).toContain("HTTP 422");
    expect(body).not.toContain("more");
  });

  it("opens the issue when the runs cannot be read at all", () => {
    const calls: string[][] = [];
    const gh = (args: string[]) => {
      calls.push(args);
      if (args[0] === "run") throw new Error("HTTP 502: Bad gateway\ndetail");
      if (args[1] === "list") return "[]";
      if (args[1] === "create") return "https://github.com/o/r/issues/9\n";
      return "";
    };
    expect(checkMonitor({ gh, runUrl: "u", now })).toMatchObject({ healthy: false, age: null, issue: "opened" });
    const body = created(calls)![5];
    expect(body).toContain("could not be read");
    expect(body).toContain("HTTP 502: Bad gateway");
    expect(body).not.toContain("detail");
  });

  it("reports when no recent run executed its check", () => {
    const { gh, calls } = fakeGh({ runs: [] });
    expect(checkMonitor({ gh, runUrl: "u", now })).toMatchObject({ healthy: false, age: null, dispatched: true });
    expect(created(calls)![5]).toContain("None of the recent monitor runs executed its check");
  });

  it("ignores unparsable start times and never reports a negative age", () => {
    const runs: Run[] = [
      { id: 2, status: "completed", jobs: [{ startedAt: "garbage", steps: [step("completed", "success")] }] },
      executed(1, -60),
    ];
    expect(checkMonitor({ ...fakeGh({ runs }), runUrl: "u", now })).toMatchObject({ healthy: true, age: 0 });
  });

  it("names a step that monitor.yml really has", () => {
    const workflow = readFileSync(join(__dirname, "../../.github/workflows/monitor.yml"), "utf8");
    expect(workflow).toContain(`- name: ${CHECK_STEP}\n`);
  });
});
