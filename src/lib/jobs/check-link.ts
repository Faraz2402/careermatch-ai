import "server-only";
// Opens a job's link and decides whether the job is still open. Uses the hiring
// platform's public API where there is one, otherwise the page itself: its HTTP
// status, where it redirects, its schema.org JobPosting ("validThrough") and any
// "no longer available" notice. The same read yields the complete description,
// which aggregators' APIs (Adzuna, Jooble) cut to a snippet.

import { titleOverlap } from "./enrich";
import { postingsIn, safeFetch } from "./import-url";
import { fetchOracleDetail, fetchWorkdayDetail, oracleDescription, workdayDetailFields, workdayHost } from "./sources/ats-boards";
import { USER_AGENT, decodeEntities, fetchJson, htmlToText, robotsTxtAllows, toDate } from "./util";

export type LinkCheck = {
  /** "unknown": the site refused, timed out or didn't show the job. Never shown as live. */
  state: "live" | "dead" | "unknown";
  reason: string;
  /** The site refused or limited us (403, 429, timeout): stop asking it for now. */
  blocked?: boolean;
  description?: string;
  postedAt?: Date | null;
};

const dead = (reason: string): LinkCheck => ({ state: "dead", reason });
const unknown = (reason: string, blocked = false): LinkCheck => ({ state: "unknown", reason, blocked });

const CLOSED_NOTICE =
  /\b(?:this|the) (?:job|position|role|vacancy|posting|listing|opening)(?: (?:posting|listing|advert|ad))? (?:is|has been|has|was) (?:now |already )?(?:no longer (?:available|active|open|accepting|listed)|expired|closed|filled|removed|archived|deactivated)\b|\bno longer accepting applications\b|\bjob (?:is )?no longer available\b|\bposition has been filled\b|\bapplications (?:are|have) (?:now )?closed\b/i;

/** The page address without tracking parameters; Adzuna's tracked links become its plain job page. */
export function pageUrl(raw: string): URL {
  const url = new URL(raw);
  if (/(^|\.)adzuna\./i.test(url.hostname)) {
    const id = url.pathname.match(/\/(?:details|land\/ad|ad)\/(\d+)/)?.[1];
    if (id) return new URL(`https://${url.hostname}/details/${id}`);
  }
  if (/(^|\.)jooble\.org$/i.test(url.hostname)) url.search = "";
  return url;
}

/** A removed job often redirects to the site's home, search or error page. */
function redirectedAway(from: URL, to: URL) {
  if (from.pathname.replace(/\/$/, "") === to.pathname.replace(/\/$/, "") && !/[?&]error=true/.test(to.search)) return false;
  return /^\/(?:(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:jobs|careers?|remote-jobs|search|job-search|openings)?)\/?$/i.test(to.pathname) || /[?&]error=true/.test(to.search) || /not-?found|expired|job-closed/i.test(to.pathname);
}

/** Decide from a fetched page. Pure, so it can be tested without a network. */
export function readPage(page: { status: number; from: URL; to: URL; html: string }, title: string, now = Date.now()): LinkCheck {
  const { status, from, to, html } = page;
  if (status === 404 || status === 410) return dead(`HTTP ${status}`);
  if (status === 401 || status === 403 || status === 429 || status >= 500) return unknown(`HTTP ${status}`, true);
  if (status !== 200) return unknown(`HTTP ${status}`);
  if (redirectedAway(from, to)) return dead("redirects away from the job");

  // Pages can carry several postings ("similar jobs"): only the one with our title counts.
  const names = (other: string) => titleOverlap(title, other) >= 0.6 || (!!other.trim() && other.trim().toLowerCase() === title.trim().toLowerCase());
  const posting = postingsIn(html).find((p) => names(decodeEntities(p.title)));
  const until = posting?.validThrough ? toDate(posting.validThrough) : null;
  if (until && until.getTime() < now) return dead(`closed on ${until.toISOString().slice(0, 10)}`);

  const visible = html.replace(/<(script|style|template|noscript)\b[\s\S]*?<\/\1>/gi, " ");
  if (CLOSED_NOTICE.test(visible.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "))) return dead("page says the job is closed");
  if (posting) return { state: "live", reason: "job posting found", description: htmlToText(posting.description ?? ""), postedAt: toDate(posting.datePosted) };

  const headings = [html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "", ...[...visible.matchAll(/<h[12][^>]*>([\s\S]*?)<\/h[12]>/gi)].slice(0, 6).map((m) => m[1])];
  if (headings.some((h) => names(htmlToText(h)))) return { state: "live", reason: "page shows the job" };
  return unknown("the page doesn't show this job");
}

const robots = new Map<string, { at: number; text: Promise<string | null> }>();

async function robotsAllow(url: URL, signal: AbortSignal) {
  let hit = robots.get(url.origin);
  if (!hit || Date.now() - hit.at > 3_600_000) {
    hit = {
      at: Date.now(),
      text: safeFetch(new URL("/robots.txt", url.origin), { signal, headers: { "User-Agent": USER_AGENT } })
        .then((r) => (r.ok ? r.text() : null))
        .catch(() => null),
    };
    robots.set(url.origin, hit);
  }
  const text = await hit.text;
  return text === null || robotsTxtAllows(text, url.pathname + url.search);
}

/** Read a posting through its platform's public API; null when the link isn't one we know. */
async function viaApi(url: URL, signal: AbortSignal): Promise<LinkCheck | null> {
  if (url.hostname.endsWith(".myworkdayjobs.com")) {
    const [site, ...rest] = url.pathname.split("/").filter((s, i) => s && !(i === 1 && /^[a-z]{2}-[A-Z]{2}$/.test(s)));
    if (!site || !rest.length) return null;
    const { host, tenant } = workdayHost(url.hostname);
    const d = await fetchWorkdayDetail(host, tenant, site, `/${rest.join("/")}`, signal);
    if (!d.jobPostingInfo?.title) return unknown("Workday returned no posting");
    const f = workdayDetailFields(d);
    return { state: "live", reason: "open on Workday", description: f.description, postedAt: f.postedAt };
  }
  const oracle = url.pathname.match(/\/hcmUI\/CandidateExperience\/.*\/sites\/([^/]+)\/job\/([^/]+)/);
  if (oracle) {
    const d = await fetchOracleDetail(url.hostname, decodeURIComponent(oracle[1]), decodeURIComponent(oracle[2]), signal);
    return d ? { state: "live", reason: "open on Oracle", description: oracleDescription(d) } : dead("removed from Oracle");
  }
  const api =
    url.href.match(/jobs\.smartrecruiters\.com\/([^/]+)\/(\d+)/)?.slice(1).join("/postings/").replace(/^/, "https://api.smartrecruiters.com/v1/companies/") ??
    url.href.match(/(?:boards|job-boards)\.greenhouse\.io\/([\w-]+)\/jobs\/(\d+)/)?.slice(1).join("/jobs/").replace(/^/, "https://boards-api.greenhouse.io/v1/boards/") ??
    url.href.match(/jobs\.lever\.co\/([\w.-]+)\/([0-9a-f-]{36})/)?.slice(1).join("/").replace(/^/, "https://api.lever.co/v0/postings/");
  if (!api) return null;
  await fetchJson<object>(api, signal);
  return { state: "live", reason: "open on the hiring platform" };
}

/** Is this job still open? Never throws. */
export async function checkLink(rawUrl: string, title: string, timeoutMs = 12_000): Promise<LinkCheck> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const url = pageUrl(rawUrl);
    const api = await viaApi(url, signal);
    if (api) return api;
    if (!(await robotsAllow(url, signal))) return unknown("the site doesn't allow automated checks");
    const res = await safeFetch(url, { signal, headers: { "User-Agent": USER_AGENT, Accept: "text/html" } });
    const html = res.status === 200 ? (await res.text()).slice(0, 3_000_000) : "";
    if (res.status !== 200) void res.body?.cancel().catch(() => undefined);
    return readPage({ status: res.status, from: url, to: new URL(res.url || url.href), html }, title);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (/^HTTP (404|410)\b/.test(message)) return dead(message.slice(0, 8));
    const timeout = signal.aborted || /rate limited|HTTP (401|403|429|5\d\d)/i.test(message);
    return unknown(signal.aborted ? "timed out" : message.slice(0, 120), timeout);
  }
}
