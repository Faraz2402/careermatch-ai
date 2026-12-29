import "server-only";
// Keeps closed jobs off the site: opens each listing's link (check-link.ts) and
// records the answer (link-status.ts). Search only lists confirmed-open jobs.
// Runs from /api/cron/verify and /api/cron/tick, after searches, and when
// someone opens a job.

import type { Job, Prisma } from "@prisma/client";
import { db } from "../db";
import { log } from "../log";
import { checkLink, pageUrl, type LinkCheck } from "./check-link";
import { readEnrichment } from "./enrich";
import { ensureFullDescription, longer, saveFull } from "./hydrate";
import { MAX_LISTING_AGE_DAYS } from "./limits";
import { FEED_FRESH_MS, LIVE, LIVE_FOR_MS, OPEN_CHECK_MS, TRIED, checkedLiveAt, dueForCheck, stamp } from "./link-status";
import { activeSources } from "./registry";
import { boardCountries } from "./sources/ats-boards";

const DAY = 86_400_000;
/** Polite limits: job boards are read one page at a time with a pause, hiring platforms' APIs two at a time. */
const PAUSE_MS = 900;
const PLATFORM_API = /\.(myworkdayjobs|oraclecloud|smartrecruiters|greenhouse|lever)\.(com|io|co)$/i;
/** Refusals in a row before leaving a site alone for this run. */
const MAX_REFUSALS = 3;
const PER_SOURCE = 250;

const FIELDS = { id: true, title: true, source: true, url: true, enrichment: true, descriptionFull: true, expiredBy: true } as const;
type Row = Prisma.JobGetPayload<{ select: typeof FIELDS }>;

/** Open the link people would click: the employer's posting when known, otherwise the source's page. */
async function check(row: Row, timeoutMs?: number): Promise<LinkCheck> {
  const apply = readEnrichment(row)?.applyUrl;
  if (apply && apply !== row.url) {
    const employer = await checkLink(apply, row.title, timeoutMs);
    if (employer.state !== "unknown") return employer;
  }
  return checkLink(row.url, row.title, timeoutMs);
}

async function record(row: Row, c: LinkCheck) {
  if (c.state === "dead") {
    await db.job.updateMany({ where: { id: row.id, expiredAt: null }, data: { expiredAt: new Date(), expiredBy: "auto" } });
    return;
  }
  if (c.state === "live") {
    await db.job.updateMany({ where: { id: row.id, expiredAt: null }, data: { expiredBy: stamp(LIVE) } });
    if (!row.descriptionFull && c.description) {
      const full = await db.job.findUnique({ where: { id: row.id } });
      const description = full && !full.descriptionFull ? longer(c.description, full.description) : null;
      if (full && description) await saveFull(full, { description, postedAt: c.postedAt }, { readRequirements: false });
    }
    return;
  }
  // Couldn't tell: an earlier confirmation still counts until it runs out.
  const last = checkedLiveAt({ expiredAt: null, expiredBy: row.expiredBy });
  if (last && Date.now() - +last < LIVE_FOR_MS) return;
  await db.job.updateMany({ where: { id: row.id, expiredAt: null }, data: { expiredBy: stamp(TRIED) } });
}

export type VerifyReport = { checked: number; live: number; dead: number; unknown: number; refusedBy: string[]; /** Why links on a site could not be confirmed, with counts. */ reasons: Record<string, Record<string, number>>; waiting: number; ms: number };

let running: Promise<VerifyReport> | null = null;

/** Check links that are due, jobs people can apply to from our countries first, within a time budget. */
export function verifyLinks(opts: { budgetMs?: number; first?: Prisma.JobWhereInput } = {}): Promise<VerifyReport> {
  if (running) return running;
  running = (async () => {
    const started = Date.now();
    const deadline = started + (opts.budgetMs ?? 45_000);
    // Employers' complete feeds vouch for their own jobs; everything else has its link opened.
    const sources = (await activeSources()).filter((s) => s.def.id !== "demo");
    const complete = sources.filter((s) => s.def.completeFeed).map((s) => s.def.id);
    const where = (extra: Prisma.JobWhereInput): Prisma.JobWhereInput => ({
      AND: [
        { importedById: null, lastSeenAt: { gte: new Date(started - 7 * DAY) } },
        { OR: [{ postedAt: null }, { postedAt: { gte: new Date(started - MAX_LISTING_AGE_DAYS * DAY) } }] },
        { NOT: { source: { in: complete }, lastSeenAt: { gte: new Date(started - FEED_FRESH_MS) } } },
        dueForCheck(started),
        extra,
      ],
    });
    const pick = (extra: Prisma.JobWhereInput, take: number) => db.job.findMany({ where: where(extra), select: FIELDS, orderBy: { firstSeenAt: "desc" }, take });
    const home: Prisma.JobWhereInput = { OR: [{ country: { in: boardCountries() } }, { country: null, workMode: "remote" }] };
    const batches = await Promise.all([
      ...(opts.first ? [pick(opts.first, 60)] : []),
      ...sources.map(async ({ def }) => {
        const near = await pick({ AND: [{ source: def.id }, home] }, PER_SOURCE);
        return near.length >= PER_SOURCE ? near : [...near, ...(await pick({ AND: [{ source: def.id }, { NOT: home }] }, PER_SOURCE - near.length))];
      }),
    ]);
    const lanes = new Map<string, Row[]>();
    for (const row of new Map(batches.flat().map((r) => [r.id, r])).values()) {
      let host = "";
      try {
        host = pageUrl(row.url).hostname;
      } catch {
        /* a listing without a usable link is recorded as unconfirmed */
      }
      lanes.set(host, [...(lanes.get(host) ?? []), row]);
    }
    const n = { live: 0, dead: 0, unknown: 0 };
    const refusedBy: string[] = [];
    const reasons: VerifyReport["reasons"] = {};
    await Promise.all(
      [...lanes].map(async ([host, rows]) => {
        let next = 0;
        let refusals = 0;
        const api = PLATFORM_API.test(host);
        await Promise.all(
          Array.from({ length: api ? 2 : 1 }, async () => {
            while (next < rows.length && refusals < MAX_REFUSALS && Date.now() < deadline - 2_000) {
              const row = rows[next++];
              try {
                const c = await check(row, Math.min(10_000, Math.max(2_000, deadline - Date.now())));
                // Out of time is not the site's fault: leave the job for the next run.
                if (c.state === "unknown" && Date.now() >= deadline) break;
                refusals = c.blocked ? refusals + 1 : 0;
                n[c.state]++;
                if (c.state === "unknown") {
                  const why = c.reason.slice(0, 60);
                  (reasons[host] ??= {})[why] = (reasons[host][why] ?? 0) + 1;
                }
                await record(row, c);
              } catch (e) {
                log.warn("verify.failed", { job: row.id, error: String(e).slice(0, 200) });
              }
              if (!api && next < rows.length) await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
            }
          }),
        );
        if (refusals >= MAX_REFUSALS) refusedBy.push(host);
      }),
    );
    const waiting = await db.job.count({ where: where({ source: { in: sources.map((s) => s.def.id) } }) });
    const report = { checked: n.live + n.dead + n.unknown, ...n, refusedBy, reasons, waiting, ms: Date.now() - started };
    log.info("verify.done", report);
    return report;
  })().finally(() => {
    running = null;
  });
  return running;
}

/** Someone is opening this job: make sure it's still open and its description is complete. */
export async function prepareJob(row: Job): Promise<Job> {
  if (row.source === "demo" || row.importedById || row.expiredAt) return row;
  const last = checkedLiveAt(row);
  const byFeed = (await activeSources()).some((s) => s.def.id === row.source && s.def.completeFeed) ? +row.lastSeenAt : 0;
  if (Date.now() - Math.max(last ? +last : 0, byFeed) > OPEN_CHECK_MS || !row.descriptionFull) {
    try {
      await record(row, await check(row, 7_000));
      row = (await db.job.findUnique({ where: { id: row.id } })) ?? row;
    } catch (e) {
      log.warn("verify.open_failed", { job: row.id, error: String(e).slice(0, 200) });
    }
  }
  return row.expiredAt ? row : ensureFullDescription(row, 10_000);
}
