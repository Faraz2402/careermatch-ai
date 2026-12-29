import { beforeEach, describe, expect, it, vi } from "vitest";

const HOUR = 3_600_000;
const NOW = new Date("2026-12-29T03:00:00Z").getTime();
type Run = { source: string; startedAt: Date; ok: boolean; error: string | null };
let runs: Run[] = [];
let users: { email: string; role: string; isDemo: boolean }[] = [];
const sendEmail = vi.fn(async (m: { to: string; subject: string; html: string }) => ({ delivered: !!m }));

vi.mock("@/lib/db", () => ({
  db: {
    sourceRun: {
      findMany: vi.fn(async () => [...runs].sort((a, b) => +b.startedAt - +a.startedAt)),
      create: vi.fn(async ({ data }: { data: Omit<Run, "startedAt"> & { startedAt?: Date } }) => runs.push({ ...data, startedAt: data.startedAt ?? new Date(NOW) })),
    },
    user: { findMany: vi.fn(async () => users.filter((u) => u.role === "admin" && !u.isDemo)) },
  },
}));
vi.mock("@/lib/mailer", async () => ({ ...(await vi.importActual<object>("@/lib/mailer")), sendEmail, appUrl: () => "https://careermatch.online" }));
vi.mock("@/lib/jobs/registry", () => ({
  activeSources: async () => [
    { def: { id: "lever", name: "Lever career sites" } },
    { def: { id: "adzuna", name: "Adzuna" } },
  ],
}));

const { alertBrokenSources, problemsIn } = await import("@/lib/jobs/source-alerts");

const run = (hoursAgo: number, error: string | null, ok = true, source = "lever") => runs.push({ source, startedAt: new Date(NOW - hoursAgo * HOUR), ok, error });
const SPOTIFY = "Partly working: spotify=Spotify: no current listings";
const check = (at = NOW) => alertBrokenSources(at);

beforeEach(() => {
  runs = [];
  users = [];
  sendEmail.mockReset();
  sendEmail.mockResolvedValue({ delivered: true });
  vi.stubEnv("ADMIN_EMAILS", "Owner@example.com");
});

describe("problemsIn", () => {
  it("reads broken boards out of a run's note", () => {
    expect([...problemsIn({ ok: true, error: "Partly working: a=Acme: HTTP 404 (board not found: check the name); Bosch: no current listings (+2 more)" })]).toEqual([
      ["a=Acme", "HTTP 404 (board not found: check the name)"],
      ["Bosch", "no current listings"],
    ]);
    expect([...problemsIn({ ok: false, error: "Timed out" })]).toEqual([["*", "Timed out"]]);
    expect(problemsIn({ ok: true, error: null }).size).toBe(0);
  });
});

describe("alertBrokenSources", () => {
  it("stays quiet when sources are healthy or failed only once", async () => {
    run(6, null);
    run(3, SPOTIFY);
    run(1, null, true, "adzuna");
    expect((await check()).sent).toBe(0);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("emails the admin once when a company breaks twice in a row", async () => {
    run(6, null);
    run(3, SPOTIFY);
    run(1, SPOTIFY);
    expect((await check()).sent).toBe(1);
    const mail = sendEmail.mock.calls[0][0];
    expect(mail.to).toBe("owner@example.com");
    expect(mail.subject).toBe("Job source problem: Lever career sites (Spotify)");
    expect(mail.html).toContain("https://careermatch.online/admin");
    expect((await check(NOW + HOUR)).sent).toBe(0);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it("puts several broken sources in one email", async () => {
    run(3, SPOTIFY);
    run(1, SPOTIFY);
    run(3, "Timed out", false, "adzuna");
    run(1, "HTTP 500", false, "adzuna");
    await check();
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0][0].subject).toBe("2 job sources have a problem");
    expect(sendEmail.mock.calls[0][0].html).toContain("HTTP 500");
  });

  it("alerts again for a new company, after a recovery, and weekly while still broken", async () => {
    run(3, SPOTIFY);
    run(1, SPOTIFY);
    await check();
    const both = `${SPOTIFY}; cred=CRED: HTTP 404`;
    run(-1, both);
    run(-2, both);
    expect((await check(NOW + 3 * HOUR)).problems).toEqual(["lever:cred=CRED"]);
    run(-4, null);
    run(-5, SPOTIFY);
    run(-6, SPOTIFY);
    expect((await check(NOW + 7 * HOUR)).problems).toEqual(["lever:spotify=Spotify"]);
    expect((await check(NOW + 8 * 24 * HOUR)).sent).toBe(1);
  });

  it("tries again next time when the email could not be sent", async () => {
    run(3, SPOTIFY);
    run(1, SPOTIFY);
    sendEmail.mockRejectedValueOnce(new Error("Email delivery failed."));
    await expect(check()).rejects.toThrow();
    expect((await check()).sent).toBe(1);
  });

  it("also reaches admins by role, without doubling up", async () => {
    users = [{ email: "owner@example.com", role: "admin", isDemo: false }, { email: "b@example.com", role: "admin", isDemo: false }];
    run(3, SPOTIFY);
    run(1, SPOTIFY);
    await check();
    expect(sendEmail.mock.calls.map(([m]) => m.to).sort()).toEqual(["b@example.com", "owner@example.com"]);
  });

  it("escapes error text", async () => {
    run(3, "<img src=x>", false);
    run(1, "<img src=x>", false);
    await check();
    expect(sendEmail.mock.calls[0][0].html).not.toContain("<img src=x>");
  });
});
