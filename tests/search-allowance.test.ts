import type { Job } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The free web searches (about 20 a day on Google, 1,000 a month on Tavily)
// are kept for jobs somebody opens. Loading descriptions must not spend them.

const row = {
  id: "adzuna:1", source: "adzuna", externalId: "1", title: "Procurement Analyst", company: "Example Bank", location: "Hyderabad",
  description: "Short snippet", descriptionFull: false, descriptionTries: 0, url: "https://www.adzuna.in/details/1", enrichment: null, enrichedAt: null,
} as unknown as Job;

const update = vi.fn(async () => row);
vi.mock("@/lib/db", () => ({
  db: { job: { findMany: vi.fn(async (q: { where: { source: { in?: string[] } } }) => (q.where.source.in ? [row] : [])), findUnique: vi.fn(async () => row), count: vi.fn(async () => 0), update: (...a: unknown[]) => update(...(a as [])) } },
}));
const page = vi.fn();
vi.mock("@/lib/jobs/check-link", () => ({ checkLink: (...a: unknown[]) => page(...a) }));

const web = vi.fn(async () => new Response("{}", { status: 500 }));

beforeEach(() => {
  vi.stubEnv("GEMINI_API_KEY", "g");
  vi.stubEnv("TAVILY_API_KEY", "t");
  vi.stubGlobal("fetch", web);
  web.mockClear();
  update.mockClear();
  page.mockResolvedValue({ state: "unknown", reason: "HTTP 403", blocked: true });
});

describe("free search allowance", () => {
  it("is not spent by the background description task when Adzuna refuses us", async () => {
    const { hydrateDescriptions } = await import("@/lib/jobs/hydrate");
    const report = await hydrateDescriptions({ budgetMs: 40_000 });
    expect(report).toMatchObject({ checked: 1, completed: 0, failed: 1 });
    expect(web).not.toHaveBeenCalled();
  });

  it("is not spent while the job page loads (its own lookup runs once, afterwards)", async () => {
    const { ensureFullDescription } = await import("@/lib/jobs/hydrate");
    await ensureFullDescription(row);
    expect(web).not.toHaveBeenCalled();
  });

  it("still saves the complete text when the listing's own page can be read", async () => {
    page.mockResolvedValue({ state: "live", reason: "ok", description: "Full posting text. ".repeat(40) });
    const { hydrateDescriptions } = await import("@/lib/jobs/hydrate");
    expect(await hydrateDescriptions({ budgetMs: 40_000 })).toMatchObject({ completed: 1 });
  });
});
