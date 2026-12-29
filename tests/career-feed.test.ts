import { afterEach, describe, expect, it, vi } from "vitest";
import { careerfeed, parseCareerFeed, smartrecruiters } from "@/lib/jobs/sources/ats-boards";
import { lever } from "@/lib/jobs/sources/employer-boards";
import { geoFields } from "@/lib/geo/detect";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const job = (id: string, title: string, city: string, state: string, country: string, remote = "") => `<job>
    <title><![CDATA[${title}]]></title>
    <date><![CDATA[Thu, 24 Dec 2026 00:00:00 GMT]]></date>
    <requisitionid><![CDATA[${id}]]></requisitionid>
    <url><![CDATA[https://careers.servicenow.com/jobs/${id.toLowerCase()}/role/]]></url>
    <company><![CDATA[ServiceNow]]></company>
    <city><![CDATA[${city}]]></city>
    <state><![CDATA[${state}]]></state>
    <country><![CDATA[${country}]]></country>
    <description><![CDATA[<h3>The role</h3><p>Build &amp; run data pipelines</p>]]></description>
    <jobtype><![CDATA[Regular]]></jobtype>
    <remotetype><![CDATA[${remote}]]></remotetype>
  </job>`;

const feed = `<?xml version="1.0" encoding="utf-8"?><source><publisher>ServiceNow</publisher>
${job("JBR1", "Data Engineer", "Hyderabad", "", "India")}
${job("JBR2", "Solution Architect", "Mumbai", "Maharashtra", "India", "Fully remote")}
${job("JBR3", "Account Executive", "Tokyo", "", "Japan")}
${job("JBR4", "Account Executive", "Milan", "", "Italy", "Fully remote")}
</source>`;

const serve = (body: string, robots = "User-agent: *\nAllow: /") => {
  const mock = vi.fn(async (u: URL | string) => new Response(String(u).endsWith("/robots.txt") ? robots : body));
  vi.stubGlobal("fetch", mock);
  return mock;
};
const run = (host: string) => careerfeed.fetchJobs({ keywords: [] }, AbortSignal.timeout(5000), { boards: [`${host}=ServiceNow`] });

describe("career-site XML feed", () => {
  it("keeps the configured countries and maps every field", () => {
    const jobs = parseCareerFeed(feed, "careers.servicenow.com", "ServiceNow");
    expect(jobs.map((j) => j.externalId)).toEqual(["careers.servicenow.com-JBR1", "careers.servicenow.com-JBR2"]);
    expect(jobs[0]).toMatchObject({ source: "careerfeed", title: "Data Engineer", company: "ServiceNow", location: "Hyderabad, India", workMode: "onsite", url: "https://careers.servicenow.com/jobs/jbr1/role/" });
    expect(jobs[0].description).toContain("Build & run data pipelines");
    expect(jobs[0].postedAt?.toISOString()).toBe("2026-12-24T00:00:00.000Z");
    expect(jobs[1]).toMatchObject({ location: "Mumbai, Maharashtra, India", workMode: "remote" });
    expect(geoFields(jobs[0].location)).toMatchObject({ country: "IN" });
  });

  it("follows EMPLOYER_BOARD_COUNTRIES", () => {
    vi.stubEnv("EMPLOYER_BOARD_COUNTRIES", "ALL");
    expect(parseCareerFeed(feed, "h", "ServiceNow")).toHaveLength(4);
  });

  it("reads the feed URL of the configured host", async () => {
    const mock = serve(feed);
    expect(await run("ok.example.com")).toHaveLength(2);
    expect(mock.mock.calls.map(([u]) => String(u))).toContain("https://ok.example.com/jobs/xml/?rss=true");
  });

  it("fails loudly when the site returns a web page or robots.txt says no", async () => {
    serve("<!DOCTYPE html><html></html>");
    await expect(run("moved.example.com")).rejects.toThrow(/not a job feed/);
    serve(feed, "User-agent: *\nDisallow: /jobs/xml/");
    await expect(run("blocked.example.com")).rejects.toThrow(/robots/);
  });
});

it("default lists no longer include boards that moved or closed", () => {
  expect(careerfeed.defaultBoards).toContain("careers.servicenow.com=ServiceNow");
  expect(smartrecruiters.defaultBoards).not.toContain("ServiceNow");
  expect(lever.defaultBoards).not.toContain("spotify=Spotify");
});
