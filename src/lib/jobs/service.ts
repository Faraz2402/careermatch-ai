import "server-only";
import { after } from "next/server";
import type { Job, Prisma } from "@prisma/client";
import { db, parseJson } from "../db";
import { log } from "../log";
import { getBaseResume, getProfile } from "../profile";
import { defaultPreferences, emptyResume, type JobPreferences, type ResumeData } from "../resume/schema";
import { embedTexts, embeddingsEnabled } from "./embeddings";
import { readEnrichment, type JobEnrichment, type JobRequirements, type PostedOn } from "./enrich";
import { COUNTRIES } from "../geo/data";
import { REMOTE_WORLDWIDE, cityMatches, countryByCode, jobAvailableIn, remoteCounts, remoteWorldwide, storedGeo } from "../geo/detect";
import { confirmedLive } from "./link-status";
import { expandTitleTerms, titleMatches } from "./synonyms";
import { verifyLinks } from "./verify";
import { hydrateDescriptions } from "./hydrate";
import { fetchForCountry, jobId, MAX_LISTING_AGE_DAYS, refreshSources } from "./ingest";
import { buildMatchContext, detectSeniority, experienceLevel, familiesOf, scoreJob, type Feedback, type MatchContext, type MatchResult } from "./rank";
import { activeSources, sourceMeta } from "./registry";
import { salaryInsight } from "./salary";
import type { NormalizedJob, SourceStatus } from "./types";
import { matchesKeywords } from "./util";

export { jobId };

export const STRONG_MATCH = 60;

export const REMOTE_ANYWHERE = "REMOTE";
const LIVE_WINDOW_DAYS = 7; // listings not re-seen by their source within this window are dropped

export function jobRowToNormalized(j: Job): NormalizedJob &
  Pick<Job, "embedding" | "salaryYearlyUsd" | "country" | "countries" | "city" | "remoteScope" | "expiredAt" | "descriptionFull"> & {
    sourceUrl: string;
    verifiedLink: boolean;
    requirements: JobRequirements | null;
    enrichment: JobEnrichment | null;
    postedOn: PostedOn[];
    analysed: boolean;
  } {
  const e = readEnrichment(j);
  return {
    ...j,
    workMode: j.workMode as NormalizedJob["workMode"],
    // The employer's own posting (once found) replaces the aggregator's link and snippet.
    url: e?.applyUrl ?? j.url,
    sourceUrl: j.url,
    verifiedLink: !!e?.applyUrl,
    description: e?.fullDescription && e.fullDescription.length > j.description.length ? e.fullDescription : j.description,
    descriptionFull: j.descriptionFull || !!e?.fullDescription || !!j.importedById,
    requirements: e?.requirements ?? null,
    enrichment: e,
    postedOn: e?.postedOn ?? [],
    // The full analysis (links, salary) has run, not just the batch skill read.
    analysed: !!(j.enrichedAt && e && !e.searchLimited),
  };
}

export type SearchFilters = {
  q?: string;
  skills?: string;
  company?: string;
  location?: string;
  /** ISO country code, or REMOTE_ANYWHERE for remote-only */
  country?: string;
  city?: string;
  /** With a country: also show remote roles open to it (default true) */
  includeRemote?: boolean;
  /** The searching user (some APIs require their IP and user agent). */
  client?: { ip: string; userAgent: string };
  workMode?: string[];
  salaryMin?: number;
  postedWithinDays?: number;
  seniority?: string[];
  jobType?: string[];
  sources?: string[];
  onlySalary?: boolean;
  view?: "all" | "saved" | "hidden" | "applied";
  sort?: "match" | "date";
  page?: number;
  pageSize?: number;
  refresh?: boolean;
  /** Only jobs first seen after this date (alerts) */
  newSince?: Date;
  /** Experience levels (internship, entry, associate, mid_senior, director, executive) */
  levels?: string[];
  /** Only the total is needed (filter menus) - skip fetching from sources */
  countOnly?: boolean;
  /**
   * Also list jobs whose complete description hasn't loaded yet (their score is
   * an estimate from a snippet). Off by default: every listed job is shown and
   * scored from its complete description.
   */
  previews?: boolean;
};

export type JobCard = {
  id: string;
  title: string;
  company: string;
  location: string;
  country: string | null;
  city: string | null;
  workMode: string;
  employmentType: string;
  salaryMin: number | null;
  salaryMax: number | null;
  salaryCurrency: string | null;
  salaryPeriod: string | null;
  salaryYearlyUsd: number | null;
  postedAt: string | null;
  source: string;
  sourceName: string;
  sourceKind: string;
  attribution: string;
  url: string;
  /** The aggregator listing (e.g. Adzuna) when `url` is the employer posting. */
  sourceUrl: string;
  /** `url` is the original posting, verified on the employer site. */
  verifiedLink: boolean;
  /** Marked "no longer accepting applications" (ISO date), or null. */
  expiredAt: string | null;
  /** The same job on LinkedIn, Naukri etc. */
  postedOn: PostedOn[];
  analysed: boolean;
  /** The description (and so the score) is the complete posting, not a snippet. */
  descriptionFull: boolean;
  match: MatchResult;
  saved: boolean;
  hidden: boolean;
  status: string;
};

export async function loadUserContext(userId: string, resumeVersionId?: string | null) {
  const [base, prefs] = await Promise.all([getBaseResume(userId, resumeVersionId), db.preferences.findUnique({ where: { userId } })]);
  return {
    resume: base?.data ?? emptyResume(),
    resumeName: base?.name ?? "Primary profile",
    prefs: { ...defaultPreferences(), ...parseJson<Partial<JobPreferences>>(prefs?.data, {}) },
    hasProfile: !!base,
  };
}

async function profileEmbedding(userId: string, resume: ResumeData): Promise<number[] | null> {
  if (!embeddingsEnabled()) return null;
  const p = await db.profile.findUnique({ where: { userId }, select: { embedding: true } });
  if (p?.embedding) return parseJson<number[] | null>(p.embedding, null);
  try {
    const text = [resume.headline, resume.summary, ...resume.experience.flatMap((e) => [e.title, ...e.highlights])].join("\n");
    const [vec] = await embedTexts([text], "query");
    await db.profile.update({ where: { userId }, data: { embedding: JSON.stringify(vec) } });
    return vec;
  } catch (e) {
    log.warn("embed.profile_failed", { message: String(e) });
    return null;
  }
}

export async function loadFeedback(userId: string): Promise<Feedback> {
  const states = await db.userJob.findMany({
    where: { userId, OR: [{ saved: true }, { hidden: true }, { status: { not: "none" } }] },
    include: { job: { select: { title: true, company: true } } },
    take: 300,
    orderBy: { updatedAt: "desc" },
  });
  return {
    liked: states.filter((s) => !s.hidden && (s.saved || s.status !== "none")).map((s) => s.job),
    disliked: states.filter((s) => s.hidden).map((s) => s.job),
  };
}

export async function loadMatchContext(userId: string, resumeVersionId?: string | null): Promise<MatchContext & { hasProfile: boolean }> {
  const { resume, prefs, hasProfile } = await loadUserContext(userId, resumeVersionId);
  const [feedback, emb] = await Promise.all([loadFeedback(userId), profileEmbedding(userId, resume)]);
  return { ...buildMatchContext(resume, prefs, { feedback, profileEmbedding: emb }), hasProfile };
}

export function toCard(j: ReturnType<typeof jobRowToNormalized>, match: MatchResult, state?: { saved: boolean; hidden: boolean; status: string }): JobCard {
  const meta = sourceMeta(j.source);
  return {
    id: jobId(j),
    title: j.title,
    company: j.company,
    location: j.location,
    country: j.country,
    city: j.city,
    workMode: j.workMode,
    employmentType: j.employmentType,
    salaryMin: j.salaryMin,
    salaryMax: j.salaryMax,
    salaryCurrency: j.salaryCurrency,
    salaryPeriod: j.salaryPeriod,
    salaryYearlyUsd: j.salaryYearlyUsd,
    postedAt: j.postedAt?.toISOString() ?? null,
    source: j.source,
    sourceName: meta.name,
    sourceKind: meta.kind,
    attribution: meta.attribution,
    url: j.url,
    sourceUrl: j.sourceUrl,
    verifiedLink: j.verifiedLink,
    postedOn: j.postedOn,
    expiredAt: j.expiredAt?.toISOString() ?? null,
    analysed: j.analysed,
    descriptionFull: j.descriptionFull,
    match,
    saved: state?.saved ?? false,
    hidden: state?.hidden ?? false,
    status: state?.status ?? "none",
  };
}

async function sourceStatuses(ids: string[]): Promise<SourceStatus[]> {
  const runs = await db.sourceRun.findMany({ where: { source: { in: ids } }, orderBy: { startedAt: "desc" }, take: ids.length * 5 });
  return ids.map((id) => {
    const last = runs.find((r) => r.source === id);
    return {
      id,
      name: sourceMeta(id).name,
      ok: last?.ok ?? true,
      cached: true,
      count: last?.count ?? 0,
      error: last && !last.ok ? `${last.error ?? "Failed"} (showing listings from the last successful update)` : undefined,
      updatedAt: runs.find((r) => r.source === id && r.ok)?.startedAt.toISOString(),
    };
  });
}

export async function searchJobs(userId: string, f: SearchFilters) {
  const ctx = await loadMatchContext(userId);
  const split = (s?: string) => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  const titleTerms = split(f.q);
  const skillTerms = split(f.skills);
  const keywords = [...titleTerms, ...skillTerms];
  const country = f.country && f.country !== REMOTE_ANYWHERE ? f.country.toUpperCase() : null;
  const includeRemote = f.includeRemote ?? true;

  const activeDefs = (await activeSources()).map((s) => s.def).filter((d) => !f.sources?.length || f.sources.includes(d.id));
  const active = activeDefs.map((d) => d.id);
  const since = new Date(Date.now() - LIVE_WINDOW_DAYS * 86_400_000);

  // Country-aware sources (e.g. Adzuna India) are queried for this search too,
  // but never block results for more than a few seconds.
  // Listings are never older than 30 days; "Date posted" narrows that further.
  const maxAge = Math.max(1, Math.min(f.postedWithinDays ?? MAX_LISTING_AGE_DAYS, MAX_LISTING_AGE_DAYS));
  const cutoff = new Date(Date.now() - maxAge * 86_400_000);
  // A keyword search also asks the keyword-searchable sources (Adzuna, Jooble, Workday) for more
  // matches; waits a few seconds, and whatever arrives later shows on the next search.
  if ((country || titleTerms.length) && !f.newSince && !f.countOnly) {
    const fetching = fetchForCountry(country ?? "IN", titleTerms.length ? titleTerms : skillTerms, f.client, maxAge, titleTerms.length > 0, f.city && country ? f.city : undefined).catch(() => undefined);
    after(() => fetching);
    await Promise.race([fetching, new Promise((r) => setTimeout(r, 9000))]);
  }

  // "procurement" also finds purchasing, sourcing and buyer roles.
  const titleAny = expandTitleTerms(titleTerms);
  const matchesTitle: Prisma.JobWhereInput = titleAny.length ? { OR: titleAny.flatMap((t) => [{ title: { contains: t, mode: "insensitive" as const } }, { company: { contains: t, mode: "insensitive" as const } }]) } : {};

  if (f.countOnly) {
    // Live counts for the filter menus never trigger fetches.
  } else if (f.refresh) {
    // The user is waiting: refresh what fits in a shorter budget; the rest follows on later searches.
    await refreshSources({ force: true, onlyIds: active, extraKeywords: keywords, budgetMs: 25_000 });
  } else if (active.length && (await db.job.count({ where: { source: { in: active }, lastSeenAt: { gte: since } } })) === 0) {
    await refreshSources({ onlyIds: active, budgetMs: 25_000 }); // cold start: wait for the first fetch
  } else {
    // Keep sources fresh after responding (TTL-aware), then upgrade new snippets to full descriptions.
    after(async () => {
      // Links of jobs that match this search come first, so they can be listed next time.
      await verifyLinks({ budgetMs: 15_000, first: { AND: [matchesTitle, ...(country ? [{ country }] : [])] } }).catch(() => undefined);
      await refreshSources({ budgetMs: 18_000 }).catch(() => undefined);
      await hydrateDescriptions({ budgetMs: 10_000 }).catch(() => undefined);
    });
  }

  const includeImports = !f.sources?.length || f.sources.includes("user_link");
  const where: Prisma.JobWhereInput = {
    AND: [
      { OR: [{ source: { in: active }, importedById: null, lastSeenAt: { gte: since } }, ...(includeImports ? [{ importedById: userId }] : [])] },
      // Narrow in the database first (exact whole-word matching happens below).
      matchesTitle,
      ...(f.workMode?.length ? [{ workMode: { in: f.workMode } }] : []),
      ...(f.company ? [{ company: { contains: f.company } }] : []),
      // Undated listings (e.g. pasted jobs) only appear in the default 30-day view.
      { OR: [{ postedAt: { gte: cutoff } }, ...(maxAge >= MAX_LISTING_AGE_DAYS ? [{ postedAt: null }] : [])] },
      ...(f.salaryMin ? [{ salaryYearlyUsd: { gte: f.salaryMin } }] : []),
      ...(f.onlySalary ? [{ salaryYearlyUsd: { not: null } }] : []),
      ...(f.newSince ? [{ firstSeenAt: { gt: f.newSince } }] : []),
      // Only jobs confirmed open are listed (link-status.ts); jobs a user saved, applied to or imported stay in their own lists.
      ...(f.view === "saved" || f.view === "applied" ? [] : [{ OR: [confirmedLive(activeDefs.filter((d) => d.completeFeed).map((d) => d.id)), { source: "demo" }, { importedById: userId, expiredAt: null }] }]),
    ],
  };
  const rows = await db.job.findMany({ where, take: 8000 });

  const states = await db.userJob.findMany({ where: { userId } });
  const stateMap = new Map(states.map((s) => [s.jobId, s]));
  const showPreviews = f.previews || f.view === "saved" || f.view === "applied";

  // 1. Every filter except location. The location dropdown counts come from
  //    exactly these jobs, so "India (8)" always agrees with the results.
  const seen = new Set<string>();
  const pool = rows.map(jobRowToNormalized).filter((j) => {
    const st = stateMap.get(jobId(j));
    if (f.view === "saved" && !st?.saved) return false;
    if (f.view === "hidden" ? !st?.hidden : st?.hidden) return false;
    if (f.view === "applied" && (!st || st.status === "none")) return false;
    // Title terms (or their equivalents) must be in the job title or company - not just
    // somewhere in the description - so "procurement" doesn't return sales roles.
    if (titleAny.length && !titleMatches(`${j.title} ${j.company}`, titleAny)) return false;
    if (skillTerms.length && !matchesKeywords(j, skillTerms)) return false;
    if (f.jobType?.length && !f.jobType.some((t) => j.employmentType.toLowerCase().includes(t))) return false;
    if (f.seniority?.length && !f.seniority.includes(detectSeniority(j.title))) return false;
    if (f.levels?.length && !f.levels.includes(experienceLevel(j.title))) return false;
    // De-duplicate the same role cross-posted on several sources.
    const k = `${j.title}|${j.company.replace(/\s*\(sample\)$/, "")}`.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const full = showPreviews ? pool : pool.filter((j) => j.descriptionFull);

  // 2. Location.
  const inLocation = (j: (typeof pool)[number]) => {
    const g = storedGeo(j);
    if (f.country === REMOTE_ANYWHERE) {
      if (j.workMode !== "remote") return false;
      // With Remote, the second choice is who can take the role: worldwide, or someone in a given country.
      if (f.city) return f.city === REMOTE_WORLDWIDE ? remoteWorldwide(g) : jobAvailableIn(g, f.city.toUpperCase(), true);
      return true;
    }
    if (country && !jobAvailableIn(g, country, includeRemote)) return false;
    if (f.city && !cityMatches(j.city, j.location, f.city)) return false;
    if (f.location && j.workMode !== "remote" && !j.location.toLowerCase().includes(f.location.toLowerCase())) return false;
    return true;
  };
  const candidates = full.filter(inLocation);
  const previewsWaiting = showPreviews || f.countOnly ? 0 : pool.filter((j) => !j.descriptionFull && inLocation(j)).length;
  const facets = f.countOnly ? null : locationFacets(full, country, includeRemote);

  const cards = candidates.map((j) => toCard(j, scoreJob(j, ctx), stateMap.get(jobId(j))));
  cards.sort((a, b) =>
    f.sort === "date"
      ? (b.postedAt ?? "").localeCompare(a.postedAt ?? "")
      : b.match.score - a.match.score || (b.postedAt ?? "").localeCompare(a.postedAt ?? ""),
  );

  const pageSize = Math.min(50, f.pageSize ?? 12);
  const page = Math.max(1, f.page ?? 1);
  return {
    total: cards.length,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(cards.length / pageSize)),
    jobs: cards.slice((page - 1) * pageSize, page * pageSize),
    sources: await sourceStatuses(active),
    companies: [...new Set(cards.map((c) => c.company))].slice(0, 50),
    strongMatches: cards.filter((c) => c.match.score >= STRONG_MATCH).length,
    top: cards.slice(0, 3),
    semantic: ctx.profileEmbedding ? "embeddings" : "lexical",
    /** Listings left out because their complete description is still loading. */
    previewsWaiting,
    /** Job counts per country / city / remote for the current keywords and filters. */
    facets,
  };
}

export type LocationFacets = {
  countries: Record<string, number>;
  remote: number;
  cities: Record<string, number>;
  remoteWorldwide: number;
  remoteOpenTo: Record<string, number>;
};

/** Counts for the location dropdowns, using the same eligibility rules as the search. */
function locationFacets(jobs: ReturnType<typeof jobRowToNormalized>[], country: string | null, includeRemote: boolean): LocationFacets {
  const countries: Record<string, number> = {};
  const cities: Record<string, number> = {};
  let remote = 0;
  const geos = jobs.map((j) => ({ j, g: storedGeo(j) }));
  for (const { j, g } of geos) {
    if (j.workMode === "remote") remote++;
    for (const c of new Set(g.countries)) countries[c] = (countries[c] ?? 0) + 1;
  }
  // Remote roles open to a country count for it too when "also show remote roles" is on.
  if (includeRemote) {
    const open = geos.filter(({ g }) => g.remote && !g.countries.length);
    for (const c of COUNTRIES) {
      const extra = open.filter(({ g }) => jobAvailableIn(g, c.code, true)).length;
      if (extra) countries[c.code] = (countries[c.code] ?? 0) + extra;
    }
  }
  if (country) {
    const where = countryByCode(country);
    const names = new Set([...(where?.cities ?? []), ...jobs.filter((j) => j.country === country && j.city).map((j) => j.city!)]);
    const local = jobs.filter((j) => storedGeo(j).countries.includes(country));
    for (const name of names) {
      const n = local.filter((j) => cityMatches(j.city, j.location, name)).length;
      if (n) cities[name] = n;
    }
  }
  // With "Remote" chosen: worldwide roles, and per country the remote roles open to it.
  const rc = remoteCounts(geos.filter(({ j }) => j.workMode === "remote").map(({ g }) => g), COUNTRIES);
  const remoteOpenTo = Object.fromEntries(rc.countries.filter((c) => c.jobs > 0).map((c) => [c.code, c.jobs]));
  return { countries, remote, cities, remoteWorldwide: rc.worldwide, remoteOpenTo };
}

/** Where this job's pay sits among similar roles we've seen recently. */
export async function salaryInsightFor(job: { title: string; salaryYearlyUsd: number | null }) {
  const fams = familiesOf(job.title);
  const rows = await db.job.findMany({
    where: { salaryYearlyUsd: { not: null }, lastSeenAt: { gte: new Date(Date.now() - 30 * 86_400_000) }, source: { not: "demo" } },
    select: { title: true, salaryYearlyUsd: true },
    take: 5000,
  });
  const similar = rows.filter((r) => (fams.length ? familiesOf(r.title).some((f) => fams.includes(f)) : true));
  const insight = salaryInsight(similar.map((r) => r.salaryYearlyUsd!), job.salaryYearlyUsd);
  return insight ? { ...insight, family: fams[0] ?? "all roles" } : null;
}

export { getProfile };
