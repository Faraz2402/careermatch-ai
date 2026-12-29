import { describe, expect, it } from "vitest";
import { robotsRuleMatches } from "@/lib/jobs/util";

describe("robots.txt rules", () => {
  it("treats * as a wildcard instead of blocking the whole site", () => {
    // jobs-ups.com: "Disallow: */apply" must not block job pages
    expect(robotsRuleMatches("*/apply", "/imea/en/job/R25000613/Senior-Business-Analyst")).toBe(false);
    expect(robotsRuleMatches("*/apply", "/imea/en/apply?jobSeqNo=1")).toBe(true);
    expect(robotsRuleMatches("/private", "/private/x")).toBe(true);
    expect(robotsRuleMatches("/*.pdf$", "/files/a.pdf")).toBe(true);
    expect(robotsRuleMatches("/*.pdf$", "/files/a.pdf?x=1")).toBe(false);
  });
});
