import { beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ existing: [] as Record<string, unknown>[], updateMany: vi.fn(async () => ({ count: 1 })), result: [] as unknown[] & { incomplete?: boolean }, complete: true }));
vi.mock("@/lib/db", () => ({
  db: {
    job: { findMany: vi.fn(async (q: { select?: { url?: boolean } }) => (q.select?.url ? h.existing : [])), createMany: vi.fn(), updateMany: h.updateMany, update: vi.fn() },
    preferences: { findMany: vi.fn(async () => []) },
    sourceRun: { findFirst: vi.fn(async () => null), create: vi.fn(async () => ({})) },
    $transaction: vi.fn(async () => []),
  },
}));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: vi.fn(async () => ({ ok: true })) }));
vi.mock("@/lib/jobs/embeddings", () => ({ embeddingsEnabled: () => false, embedTexts: vi.fn(), jobEmbeddingText: vi.fn() }));
vi.mock("@/lib/jobs/registry", () => ({
  activeSources: vi.fn(async () => [{ def: { id: "lever", name: "Lever", kind: "employer_feed", cacheTtlMs: 1, requestsPerMinute: 30, queryIndependent: true, completeFeed: h.complete, missingConfig: () => null, fetchJobs: async () => h.result }, ctx: { boards: [] } }]),
}));
const { refreshSources } = await import("@/lib/jobs/ingest");

const job = { source: "lever", externalId: "1", title: "Buyer", company: "C", location: "Pune, India", workMode: "onsite", employmentType: "", salaryMin: null, salaryMax: null, salaryCurrency: null, salaryPeriod: null, description: "x", url: "u", postedAt: null };
const closing = () => (h.updateMany.mock.calls as unknown as [{ where: object; data: { expiredBy?: string } }][]).filter(([u]) => u.data.expiredBy === "feed");

beforeEach(() => {
  h.updateMany.mockClear();
  h.existing = [];
  h.result = [job];
  h.complete = true;
});

it("closes jobs an employer's complete feed no longer lists", async () => {
  await refreshSources({ force: true });
  expect(closing()).toHaveLength(1);
  expect(closing()[0][0].where).toMatchObject({ source: "lever", importedById: null, expiredAt: null });
});

it("closes nothing when part of the feed failed, or the feed is only the newest jobs", async () => {
  h.result = Object.assign([job], { incomplete: true });
  await refreshSources({ force: true });
  h.result = [job];
  h.complete = false;
  await refreshSources({ force: true });
  expect(closing()).toHaveLength(0);
});

it("reopens a job that comes back to the feed", async () => {
  h.existing = [{ id: "lever:1", title: "Buyer", location: "Pune, India", description: "x", url: "u", salaryMin: null, salaryMax: null, expiredBy: "feed" }];
  await refreshSources({ force: true });
  expect(h.updateMany).toHaveBeenCalledWith({ where: { id: { in: ["lever:1"] }, expiredBy: "feed" }, data: { expiredAt: null, expiredBy: null } });
});
