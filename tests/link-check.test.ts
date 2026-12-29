import { beforeEach, describe, expect, it, vi } from "vitest";
import { pageUrl, readPage } from "@/lib/jobs/check-link";
import { descriptionBlocks } from "@/lib/jobs/format-description";
import { LIVE, TRIED, checkedLiveAt, confirmedLive, dueForCheck, stamp } from "@/lib/jobs/link-status";

const NOW = +new Date("2026-12-29T04:00:00Z");
const from = new URL("https://board.example/jobs/123-buyer");
const page = (html: string, over: Partial<{ status: number; to: URL }> = {}) => readPage({ status: 200, from, to: from, html, ...over }, "Senior Buyer", NOW);
const posting = (over: object = {}) => `<title>x</title><script type="application/ld+json">${JSON.stringify({ "@type": "JobPosting", title: "Senior Buyer", description: "<p>Buy <b>steel</b></p>", datePosted: "2026-12-20", ...over })}</script>`;

describe("readPage", () => {
  it("treats removed pages as closed and refusals as unknown", () => {
    expect(page("", { status: 404 }).state).toBe("dead");
    expect(page("", { status: 410 }).state).toBe("dead");
    for (const status of [401, 403, 429, 503]) expect(page("", { status })).toMatchObject({ state: "unknown", blocked: true });
  });

  it("reads the posting's own data: live with full text, closed once validThrough has passed", () => {
    expect(page(posting({ validThrough: "2027-01-10" }))).toMatchObject({ state: "live", description: "Buy steel" });
    expect(page(posting({ validThrough: "2026-12-01" })).state).toBe("dead");
  });

  it("ignores other jobs on the page", () => {
    expect(page(posting({ title: "Nurse", validThrough: "2026-01-01" }) + "<h1>Senior Buyer</h1>").state).toBe("live");
    expect(page(posting({ title: "Nurse" })).state).toBe("unknown");
  });

  it("notices closed notices people can see, not text inside scripts", () => {
    expect(page("<h1>Senior Buyer</h1><p>This job is <b>no longer available</b></p>").state).toBe("dead");
    expect(page("<h1>Senior Buyer</h1><p>No longer accepting applications</p>").state).toBe("dead");
    expect(page('<h1>Senior Buyer</h1><script>var t={"x":"The job position is no longer available"}</script>').state).toBe("live");
    expect(page("<h1>Senior Buyer</h1><p>You will close deals and keep positions filled.</p>").state).toBe("live");
  });

  it("treats a redirect to the home or search page as closed", () => {
    const html = "<h1>Senior Buyer</h1>";
    expect(page(html, { to: new URL("https://board.example/") }).state).toBe("dead");
    expect(page(html, { to: new URL("https://board.example/jobs") }).state).toBe("dead");
    expect(page(html, { to: new URL("https://employer.example/careers/buyer-77") }).state).toBe("live");
  });
});

it("opens Adzuna's plain job page, not its tracked links", () => {
  expect(pageUrl("https://www.adzuna.in/land/ad/599?se=x&v=y").href).toBe("https://www.adzuna.in/details/599");
  expect(pageUrl("https://www.adzuna.in/details/599?utm_medium=api").href).toBe("https://www.adzuna.in/details/599");
  expect(pageUrl("https://apply.example/j?id=5").href).toBe("https://apply.example/j?id=5");
});

it("remembers when a link was confirmed", () => {
  expect(checkedLiveAt({ expiredAt: null, expiredBy: stamp(LIVE, NOW) })?.getTime()).toBe(NOW);
  expect(checkedLiveAt({ expiredAt: null, expiredBy: stamp(TRIED, NOW) })).toBeNull();
  expect(checkedLiveAt({ expiredAt: new Date(), expiredBy: "auto" })).toBeNull();
  expect(confirmedLive(["lever"], NOW).OR[1]).toEqual({ expiredBy: { startsWith: "live:", gte: "live:2026-12-26T04:00:00.000Z" } });
  expect(dueForCheck(NOW).OR).toHaveLength(3);
});

describe("descriptionBlocks", () => {
  it("separates headings, paragraphs and bullets and keeps all text", () => {
    expect(descriptionBlocks("About us\nWe make steel.\n\nWhat you'll do:\n• Buy\n•\nNegotiate\n- Report\n\nREQUIREMENTS\n5 years of buying.")).toEqual([
      { type: "heading", text: "About us" },
      { type: "text", text: "We make steel." },
      { type: "heading", text: "What you'll do:" },
      { type: "list", items: ["Buy", "Negotiate", "Report"] },
      { type: "heading", text: "REQUIREMENTS" },
      { type: "text", text: "5 years of buying." },
    ]);
  });
  it("cleans up leftover tags and encoded characters", () => {
    expect(descriptionBlocks("<p>We do R&amp;D.</p><ul><li>One</li></ul>")).toEqual([{ type: "text", text: "We do R&D." }, { type: "list", items: ["One"] }]);
    expect(descriptionBlocks("  \n ")).toEqual([]);
  });
});

// --- The background check, with a fake database -----------------------------
const h = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[], updates: [] as { where: Record<string, unknown>; data: Record<string, unknown> }[], saved: [] as { id: string; description: string }[], check: vi.fn() }));
vi.mock("@/lib/db", () => ({
  db: {
    job: {
      findMany: vi.fn(async ({ where }: { where: { AND: unknown[] } }) => (JSON.stringify(where.AND.at(-1)).includes('"NOT"') ? [] : h.rows)),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => h.rows.find((r) => r.id === where.id)),
      updateMany: vi.fn(async (u: (typeof h.updates)[number]) => (h.updates.push(u), { count: 1 })),
      count: vi.fn(async () => 0),
    },
  },
}));
vi.mock("@/lib/jobs/registry", () => ({ SNIPPET_SOURCES: new Set(["adzuna"]), activeSources: async () => [{ def: { id: "adzuna" } }, { def: { id: "lever", completeFeed: true } }] }));
vi.mock("@/lib/jobs/check-link", async () => ({ ...(await vi.importActual<object>("@/lib/jobs/check-link")), checkLink: h.check }));
vi.mock("@/lib/jobs/hydrate", () => ({
  ensureFullDescription: async (r: unknown) => r,
  longer: (t: string, than: string) => (t && t.length > than.length ? t : null),
  saveFull: async (r: { id: string }, f: { description: string }) => h.saved.push({ id: r.id, description: f.description }),
}));
const { prepareJob, verifyLinks } = await import("@/lib/jobs/verify");
const row = (id: string, over: object = {}) => ({ id, title: "Buyer", source: "adzuna", url: `https://${id}.example/1`, enrichment: null, description: "cut…", descriptionFull: false, expiredAt: null, expiredBy: null, importedById: null, lastSeenAt: new Date(), ...over });

describe("verifyLinks", () => {
  beforeEach(() => {
    h.rows = [];
    h.updates = [];
    h.saved = [];
    h.check.mockReset();
  });

  it("records open, closed and unconfirmed links, and saves full descriptions", async () => {
    h.rows = [row("open"), row("gone"), row("odd")];
    h.check.mockImplementation(async (url: string) => (url.includes("open") ? { state: "live", reason: "", description: "the whole text" } : url.includes("gone") ? { state: "dead", reason: "HTTP 404" } : { state: "unknown", reason: "" }));
    expect(await verifyLinks({ budgetMs: 20_000 })).toMatchObject({ checked: 3, live: 1, dead: 1, unknown: 1 });
    const by = Object.fromEntries(h.updates.map((u) => [u.where.id as string, u.data]));
    expect(by.open.expiredBy).toMatch(/^live:/);
    expect(by.gone).toMatchObject({ expiredBy: "auto", expiredAt: expect.any(Date) });
    expect(by.odd.expiredBy).toMatch(/^tried:/);
    expect(h.saved).toEqual([{ id: "open", description: "the whole text" }]);
  });

  it("keeps a recent confirmation when a site is briefly unreachable", async () => {
    h.rows = [row("odd", { expiredBy: stamp(LIVE, Date.now() - 41 * 3_600_000) })];
    h.check.mockResolvedValue({ state: "unknown", reason: "timed out", blocked: true });
    await verifyLinks({ budgetMs: 20_000 });
    expect(h.updates).toEqual([]);
  });

  it("stops asking a site that keeps refusing", async () => {
    h.rows = Array.from({ length: 30 }, (_, i) => row(`r${i}`, { url: `https://same.example/${i}` }));
    h.check.mockResolvedValue({ state: "unknown", reason: "HTTP 403", blocked: true });
    const r = await verifyLinks({ budgetMs: 20_000 });
    expect(r.refusedBy).toEqual(["same.example"]);
    expect(r.checked).toBeLessThan(8);
  });

  it("checks the employer's posting first when we know it", async () => {
    h.rows = [row("a", { enrichment: JSON.stringify({ applyUrl: "https://employer.example/9" }) })];
    h.check.mockResolvedValue({ state: "dead", reason: "HTTP 410" });
    await verifyLinks({ budgetMs: 20_000 });
    expect(h.check.mock.calls.map((c) => c[0])).toEqual(["https://employer.example/9"]);
  });

  it("checks on opening, unless it was just confirmed and is complete", async () => {
    h.check.mockResolvedValue({ state: "live", reason: "" });
    h.rows = [row("x")];
    await prepareJob(h.rows[0] as never);
    expect(h.check).toHaveBeenCalledTimes(1);
    await prepareJob(row("y", { descriptionFull: true, expiredBy: stamp(LIVE) }) as never);
    await prepareJob(row("z", { descriptionFull: true, source: "lever" }) as never);
    expect(h.check).toHaveBeenCalledTimes(1);
  });
});
