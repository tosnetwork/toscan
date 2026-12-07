// @vitest-environment node
import { describe, expect, it } from "vitest";
import { marker, normalizeOrigin, openIncident, quoteLog, resolveIncidents } from "./incident.mjs";

const SITE = "https://testnet-explorer.tos.network";
const DRILL = "https://example.com";

type Issue = { number: number; title: string; body: string };

/** A fake GitHub CLI over an in-memory list of open issues. */
function fakeGh(issues: Issue[]) {
  const calls: string[][] = [];
  const gh = (args: string[]) => {
    calls.push(args);
    if (args[0] === "issue" && args[1] === "list") return JSON.stringify(issues);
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
