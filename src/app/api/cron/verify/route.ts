import { NextResponse } from "next/server";
import { cronAuthorized, cronDenied } from "@/lib/cron";
import { verifyLinks } from "@/lib/jobs/verify";

export const maxDuration = 60;

/** Open job links that are due a check; closed jobs leave the site (background task). */
export async function GET(req: Request) {
  if (!cronAuthorized(req)) return cronDenied();
  return NextResponse.json(await verifyLinks({ budgetMs: 48_000 }));
}
