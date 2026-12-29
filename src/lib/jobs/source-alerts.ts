import "server-only";
// Emails the site's admins when a job source breaks, so a company that changes
// hiring system is noticed in hours rather than weeks. Works from the run
// history in SourceRun; sent alerts are remembered there too, as "alert:<id>" rows.

import { adminEmails } from "../auth";
import { db } from "../db";
import { log } from "../log";
import { appUrl, emailLayout, escapeHtml as esc, sendEmail } from "../mailer";
import { activeSources } from "./registry";

const DAY = 86_400_000;
const ALERT_PREFIX = "alert:";
/** A problem must show up in this many runs in a row: one bad run is usually a blip. */
const RUNS_IN_A_ROW = 2;
/** While a problem lasts, remind this often. */
const REMIND_MS = 7 * DAY;
/** The whole source failed, rather than some of its companies. */
const WHOLE_SOURCE = "*";

type Run = { ok: boolean; error: string | null; startedAt: Date };
type Problem = { sourceId: string; sourceName: string; key: string; message: string; since: Date };

/** What was wrong in one run: company board -> message. */
export function problemsIn(run: Pick<Run, "ok" | "error">): Map<string, string> {
  if (!run.ok) return new Map([[WHOLE_SOURCE, run.error || "Unknown error"]]);
  if (!run.error) return new Map();
  if (!run.error.startsWith("Partly working: ")) return new Map([[WHOLE_SOURCE, run.error]]);
  const parts = run.error.slice("Partly working: ".length).replace(/ \(\+\d+ more\)$/, "").split("; ");
  return new Map(parts.filter((p) => p.includes(": ")).map((p) => [p.slice(0, p.indexOf(": ")), p.slice(p.indexOf(": ") + 2)]));
}

/** Problems still present in the newest runs (newest first), with when each started. */
function currentProblems(runs: Run[]) {
  const out: { key: string; message: string; since: Date }[] = [];
  if (!runs.length) return out;
  for (const [key, message] of problemsIn(runs[0])) {
    let since = runs[0].startedAt;
    let count = 0;
    for (const r of runs) {
      const p = problemsIn(r);
      if (p.has(key)) {
        count++;
        since = r.startedAt;
      } else if (!p.has(WHOLE_SOURCE)) break; // a whole-source failure says nothing about one company
    }
    if (count >= RUNS_IN_A_ROW) out.push({ key, message, since });
  }
  return out;
}

const company = (key: string) => key.split("=").pop()!.trim();

function advice(p: Problem) {
  if (/no current listings/i.test(p.message)) return "It has no jobs for your countries right now, or it moved to another hiring system. Check its careers page. If it moved or stopped hiring, remove it from this source's list in Admin.";
  if (p.key !== WHOLE_SOURCE) return "Its job feed returned an error. If its careers page has moved, update or remove it in this source's list in Admin.";
  return "The whole source is failing, so its jobs are getting out of date. Press “Run now” in Admin to try again.";
}

function alertEmail(problems: Problem[]) {
  const names = [...new Set(problems.map((p) => p.sourceName))];
  const companies = problems.filter((p) => p.key !== WHOLE_SOURCE).map((p) => company(p.key));
  const subject = names.length === 1 ? `Job source problem: ${names[0]}${companies.length ? ` (${companies.slice(0, 3).join(", ")}${companies.length > 3 ? "…" : ""})` : ""}` : `${names.length} job sources have a problem`;
  const rows = problems
    .map((p) => {
      const since = p.since.toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });
      return `<div style="padding:12px 0;border-top:1px solid #e2e8f0"><b>${esc(p.sourceName)}${p.key === WHOLE_SOURCE ? "" : `: ${esc(company(p.key))}`}</b>
<div style="font-size:13px;color:#b45309;margin-top:4px">${esc(p.message)} · since at least ${esc(since)} IST</div>
<div style="font-size:14px;color:#475569;margin-top:4px">${esc(advice(p))}</div></div>`;
    })
    .join("");
  const intro = `<p style="font-size:14px;color:#475569">This failed in at least ${RUNS_IN_A_ROW} checks in a row. You'll get one reminder a week until it's fixed.</p>`;
  return { subject, html: emailLayout(names.length === 1 ? "A job source needs attention" : "Some job sources need attention", intro + rows, { label: "Open Admin", url: `${appUrl()}/admin` }) };
}

async function adminRecipients() {
  const admins = await db.user.findMany({ where: { role: "admin", isDemo: false }, select: { email: true } });
  return [...new Set([...adminEmails(), ...admins.map((a) => a.email.toLowerCase())])];
}

/** Email admins about problems they haven't been told about yet. Safe to call after every refresh. */
export async function alertBrokenSources(now = Date.now()) {
  const sources = await activeSources();
  const ids = sources.map((s) => s.def.id);
  const rows = await db.sourceRun.findMany({
    where: { source: { in: [...ids, ...ids.map((id) => ALERT_PREFIX + id)] }, startedAt: { gte: new Date(now - 14 * DAY) } },
    select: { source: true, ok: true, error: true, startedAt: true },
    orderBy: { startedAt: "desc" },
  });
  const problems: Problem[] = sources.flatMap(({ def }) => {
    const alerts = rows.filter((r) => r.source === ALERT_PREFIX + def.id);
    return currentProblems(rows.filter((r) => r.source === def.id))
      .filter((p) => !alerts.some((a) => +a.startedAt >= Math.max(+p.since, now - REMIND_MS) && (JSON.parse(a.error ?? "[]") as string[]).includes(p.key)))
      .map((p) => ({ ...p, sourceId: def.id, sourceName: def.name }));
  });
  if (!problems.length) return { sent: 0, problems: [] as string[] };
  const to = await adminRecipients();
  const { subject, html } = alertEmail(problems);
  for (const email of to) await sendEmail({ to: email, subject, html });
  // Remembered only after sending, so a failed email is tried again next time.
  if (to.length)
    for (const id of new Set(problems.map((p) => p.sourceId)))
      await db.sourceRun.create({ data: { source: ALERT_PREFIX + id, durationMs: 0, ok: true, count: 0, error: JSON.stringify(problems.filter((p) => p.sourceId === id).map((p) => p.key)), startedAt: new Date(now) } });
  const summary = problems.map((p) => `${p.sourceId}:${p.key}`);
  log.info("source_alert.sent", { recipients: to.length, problems: summary });
  return { sent: to.length, problems: summary };
}
