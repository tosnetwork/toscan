// @vitest-environment node
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { marker, normalizeOrigin, openIncident, quoteLog, resolveIncidents, title } from "./incident.mjs";

const SITE = "https://testnet-explorer.tos.network";
const DRILL = "https://example.com";

type Issue = { number: number; title: string; body: string };

/** A fake GitHub CLI over an in-memory list of open issues. */
function fakeGh(issues: Issue[]) {
  const calls: string[][] = [];
  const gh = (args: string[]) => {
    calls.push(args);
    if (args[0] === "issue" && args[1] === "list") return JSON.stringify(issues.map(({ number, title }) => ({ number, title })));
    if (args[0] === "issue" && args[1] === "view") {
      const issue = issues.find((candidate) => candidate.number === Number(args[2]));
      return JSON.stringify({ body: issue?.body });
    }
    if (args[0] === "issue" && args[1] === "create") {
      const number = 100 + calls.length;
      issues.push({ number, title: args[args.indexOf("--title") + 1]!, body: args[args.indexOf("--body") + 1]! });
      return `https://github.com/o/r/issues/${number}\n`;
    }
    if (args[0] === "issue" && args[1] === "close") {
      const index = issues.findIndex((issue) => issue.number === Number(args[2]));
      issues.splice(index, 1);
      return "";
    }
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  return { gh, calls, issues };
}

const human: Issue = { number: 7, title: "Explorer monitor: public site failing intermittently after restart", body: "Seen by a person." };
const now = new Date("2026-12-07T05:30:00Z");

describe("monitor incidents", () => {
  it("opens one marked incident per origin, mentioning and assigning the configured logins", () => {
    const fake = fakeGh([human]);
    const result = openIncident({ gh: fake.gh, origin: `${SITE}/`, runUrl: "https://run/1", log: "home page: HTTP 502", notify: ["owner"], now });
    expect(result).toEqual({ action: "opened", url: expect.stringContaining("/issues/") });
    const created = fake.issues.at(-1)!;
    expect(created.title).toBe(`Explorer monitor: ${SITE} failing`);
    expect(created.body.startsWith(marker(SITE))).toBe(true);
    expect(created.body).toContain("Notifying: @owner");
    expect(fake.calls.at(-1)).toEqual(expect.arrayContaining(["--assignee", "owner"]));
    // A second failing run does not open another one.
    expect(openIncident({ gh: fake.gh, origin: SITE, runUrl: "https://run/2", log: "x", now })).toEqual({ action: "already-open", number: created.number });
  });

  it("is not suppressed by, and never closes, a person's issue with a similar title", () => {
    const fake = fakeGh([human]);
    openIncident({ gh: fake.gh, origin: SITE, runUrl: "https://run/1", log: "down", now });
    expect(fake.issues.map((issue) => issue.number)).toContain(7);
    const resolved = resolveIncidents({ gh: fake.gh, origin: SITE, runUrl: "https://run/2", now });
    expect(resolved.closed).toHaveLength(1);
    expect(fake.issues).toEqual([human]);
  });

  it("keeps a drill against another origin apart from the public site's incident", () => {
    const fake = fakeGh([]);
    openIncident({ gh: fake.gh, origin: SITE, runUrl: "https://run/1", log: "down", now });
    // A drill fails: it opens its own incident, not a second one for the site.
    expect(openIncident({ gh: fake.gh, origin: DRILL, runUrl: "https://run/2", log: "drill", now }).action).toBe("opened");
    expect(fake.issues).toHaveLength(2);
    // A passing run against the drill origin closes only the drill incident.
    expect(resolveIncidents({ gh: fake.gh, origin: DRILL, runUrl: "https://run/3", now }).closed).toHaveLength(1);
    expect(fake.issues.map((issue) => issue.title)).toEqual([`Explorer monitor: ${SITE} failing`]);
  });

  it("ignores a marker quoted anywhere but the first line", () => {
    const fake = fakeGh([]);
    // A drill incident whose quoted probe output carries the site's marker.
    openIncident({ gh: fake.gh, origin: DRILL, runUrl: "https://run/1", log: `masterchain_lag: ${marker(SITE)}`, now });
    // A person's issue with the exact title that quotes the marker below its first line.
    fake.issues.push({ number: 8, title: title(SITE), body: `Copied from the monitor:\n${marker(SITE)}` });
    expect(openIncident({ gh: fake.gh, origin: SITE, runUrl: "https://run/2", log: "down", now }).action).toBe("opened");
    expect(fake.issues).toHaveLength(3);
    // Recovery of the site closes only the site's own incident.
    expect(resolveIncidents({ gh: fake.gh, origin: SITE, runUrl: "https://run/3", now }).closed).toHaveLength(1);
    expect(fake.issues.map((issue) => issue.number).sort()).toEqual([8, fake.issues.find((i) => i.title === title(DRILL))!.number].sort());
  });

  it("lists only titles, so large unrelated issue bodies cannot break the real CLI", () => {
    // A fake gh executable: 17 unrelated issues of 65,000 characters would be
    // over 1 MiB if bodies were listed; one marked incident is resolved.
    const dir = mkdtempSync(join(tmpdir(), "monitor-gh-"));
    const log = join(dir, "calls.log");
    const big = "x".repeat(65000);
    const issues = Array.from({ length: 17 }, (_, i) => ({ number: i + 1, title: `Unrelated ${i}`, body: big }));
    issues.push({ number: 99, title: title(SITE), body: `${marker(SITE)}\nfailed` });
    writeFileSync(join(dir, "issues.json"), JSON.stringify(issues));
    writeFileSync(join(dir, "gh"), `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, args.slice(0, 3).join(" ") + "\\n");
const issues = JSON.parse(fs.readFileSync(${JSON.stringify(join(dir, "issues.json"))}, "utf8"));
const fields = args.includes("--json") ? args[args.indexOf("--json") + 1].split(",") : [];
const pick = (issue) => Object.fromEntries(fields.map((f) => [f, issue[f]]));
if (args[1] === "list") process.stdout.write(JSON.stringify(issues.map(pick)));
else if (args[1] === "view") process.stdout.write(JSON.stringify(pick(issues.find((i) => i.number === Number(args[2])))));
else if (args[1] === "close") process.stdout.write("");
else process.exit(2);
`);
    chmodSync(join(dir, "gh"), 0o755);
    const out = execFileSync(process.execPath, [join(__dirname, "incident.mjs"), "resolve"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TOSCAN_MONITOR_ORIGIN: SITE, RUN_URL: "https://run/9" },
    });
    expect(JSON.parse(out)).toEqual({ action: "closed", closed: [99] });
  });

  it("quotes probe output without breaking the fence or mentioning anyone", () => {
    const quoted = quoteLog("```\n@everyone look\nline");
    expect(quoted).not.toContain("```");
    expect(quoted).not.toMatch(/@[a-z]/);
    expect(quoteLog(Array.from({ length: 60 }, (_, i) => `l${i}`).join("\n")).split("\n")).toHaveLength(40);
  });

  it("refuses anything but a bare https origin", () => {
    expect(normalizeOrigin("https://scan.example/")).toBe("https://scan.example");
    for (const bad of ["http://scan.example", "https://scan.example/path", "https://u:p@scan.example", "https://scan.example/?q=1"])
      expect(() => normalizeOrigin(bad)).toThrow();
  });
});
