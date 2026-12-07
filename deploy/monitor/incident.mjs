// Opens and resolves the monitor's incident issue through the GitHub CLI.
//
// An issue belongs to the monitor only when it carries the hidden marker for
// the checked origin, so a person's issue with a similar title is never
// counted or closed, and a run against another origin (a drill) never touches
// the incident of the public site.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

export const marker = (origin) => `<!-- toscan-monitor origin=${normalizeOrigin(origin)} -->`;

export function normalizeOrigin(origin) {
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash || url.username || url.password)
    throw new Error("origin must be a bare https origin");
  return url.origin;
}

/** Makes probe output safe to quote: no fence breaks, no mentions. */
export function quoteLog(text, lines = 40) {
  return text
    .split("\n")
    .slice(-lines)
    .join("\n")
    .replaceAll("`", "'")
    .replaceAll("@", "@\u200b");
}

/** Open issues owned by the monitor for this origin. */
function owned(gh, origin) {
  const issues = JSON.parse(gh(["issue", "list", "--state", "open", "--limit", "1000", "--json", "number,title,body"]));
  return issues.filter((issue) => typeof issue.body === "string" && issue.body.includes(marker(origin)));
}

export function openIncident({ gh, origin, runUrl, log, notify = [], now = new Date() }) {
  const existing = owned(gh, origin);
  if (existing.length) return { action: "already-open", number: existing[0].number };
  const site = normalizeOrigin(origin);
  const mentions = notify.map((login) => `@${login}`).join(" ");
  const body = [
    marker(origin),
    `The scheduled check of ${site} failed at ${now.toISOString()}.`,
    "",
    `Run: ${runUrl}`,
    "",
    "```text",
    quoteLog(log),
    "```",
    "",
    "The monitor closes this issue on the next passing check of the same origin.",
    mentions ? `\nNotifying: ${mentions}` : "",
  ].join("\n");
  const args = ["issue", "create", "--title", `Explorer monitor: ${site} failing`, "--body", body];
  for (const login of notify) args.push("--assignee", login);
  return { action: "opened", url: gh(args).trim() };
}

export function resolveIncidents({ gh, origin, runUrl, now = new Date() }) {
  const closed = [];
  for (const issue of owned(gh, origin)) {
    gh(["issue", "close", String(issue.number), "--comment", `Recovered: the check passed at ${now.toISOString()}. Run: ${runUrl}`]);
    closed.push(issue.number);
  }
  return { action: closed.length ? "closed" : "none", closed };
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const [command, logPath] = process.argv.slice(2);
  const gh = (args) => execFileSync("gh", args, { encoding: "utf8" });
  const origin = process.env.TOSCAN_MONITOR_ORIGIN ?? "";
  const runUrl = process.env.RUN_URL ?? "";
  const notify = (process.env.TOSCAN_MONITOR_NOTIFY ?? "")
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((login) => {
      if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login)) throw new Error(`invalid GitHub login: ${login}`);
      return login;
    });
  let result;
  if (command === "open") result = openIncident({ gh, origin, runUrl, notify, log: readFileSync(logPath, "utf8") });
  else if (command === "resolve") result = resolveIncidents({ gh, origin, runUrl });
  else throw new Error("usage: incident.mjs open <log> | resolve");
  console.log(JSON.stringify(result));
}
