import { describe, expect, it } from "vitest";
import { checkMonitor, marker, STALE_SECONDS, title } from "./watchdog.mjs";

const now = new Date("2026-12-08T03:00:00Z");
const ago = (seconds: number) => new Date(now.getTime() - seconds * 1000).toISOString();

interface Issue { number: number; title: string; body: string }

function fakeGh({ runs, issues = [], dispatchFails = false }: { runs: string[]; issues?: Issue[]; dispatchFails?: boolean }) {
  const calls: string[][] = [];
  const gh = (args: string[]) => {
    calls.push(args);
    const [group, verb] = args;
    if (group === "run" && verb === "list") return JSON.stringify(runs.map((createdAt) => ({ createdAt })));
    if (group === "workflow" && verb === "run") {
      if (dispatchFails) throw new Error("HTTP 403: Resource not accessible by integration\nmore");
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

describe("monitor watchdog", () => {
  it("does nothing but close its own issue when a run is recent", () => {
    const { gh, calls } = fakeGh({
      runs: [ago(700), ago(100)],
      issues: [
        { number: 3, title, body: `${marker}\nstopped` },
        { number: 4, title, body: "a person's issue with the same title" },
        { number: 5, title: "Explorer monitor: https://x failing", body: "<!-- toscan-monitor origin=https://x -->" },
      ],
    });
    const result = checkMonitor({ gh, runUrl: "u", now });
    expect(result).toEqual({ healthy: true, age: 100, closed: [3] });
    expect(verbs(calls)).not.toContain("workflow run");
    expect(calls.filter((c) => c[1] === "close").map((c) => c[2])).toEqual(["3"]);
  });

  it("treats exactly the limit as recent and one second more as stopped", () => {
    expect(checkMonitor({ ...fakeGh({ runs: [ago(STALE_SECONDS)] }), runUrl: "u", now }).healthy).toBe(true);
    expect(checkMonitor({ ...fakeGh({ runs: [ago(STALE_SECONDS + 1)] }), runUrl: "u", now }).healthy).toBe(false);
  });

  it("dispatches a run and opens one notifying issue when runs have stopped", () => {
    const { gh, calls } = fakeGh({ runs: [ago(3 * 3600)] });
    const result = checkMonitor({ gh, runUrl: "https://run", notify: ["oncall"], now });
    expect(result).toMatchObject({ healthy: false, age: 10800, dispatched: true, issue: "opened" });
    expect(calls).toContainEqual(["workflow", "run", "monitor.yml"]);
    const create = calls.find((c) => c[1] === "create")!;
    expect(create.slice(0, 4)).toEqual(["issue", "create", "--title", title]);
    const body = create[5];
    expect(body.split("\n")[0]).toBe(marker);
    expect(body).toContain("180 minutes");
    expect(body).toContain("@oncall");
    expect(create.slice(6)).toEqual(["--assignee", "oncall"]);
  });

  it("opens no second issue while one is open", () => {
    const { gh, calls } = fakeGh({ runs: [ago(7200)], issues: [{ number: 7, title, body: `${marker}\r\nx` }] });
    expect(checkMonitor({ gh, runUrl: "u", now })).toMatchObject({ healthy: false, issue: "already-open", number: 7 });
    expect(verbs(calls)).not.toContain("issue create");
    expect(verbs(calls)).toContain("workflow run");
  });

  it("reports when there is no run at all and when the dispatch fails", () => {
    const { gh, calls } = fakeGh({ runs: [], dispatchFails: true });
    const result = checkMonitor({ gh, runUrl: "u", now });
    expect(result).toMatchObject({ healthy: false, age: null, dispatched: false, issue: "opened" });
    const body = calls.find((c) => c[1] === "create")![5];
    expect(body).toContain("No monitor run was found");
    expect(body).toContain("HTTP 403: Resource not accessible by integration");
    expect(body).not.toContain("more");
  });

  it("ignores unparsable timestamps and never reports a negative age", () => {
    expect(checkMonitor({ ...fakeGh({ runs: ["garbage", ago(-60)] }), runUrl: "u", now })).toMatchObject({ healthy: true, age: 0 });
  });
});
