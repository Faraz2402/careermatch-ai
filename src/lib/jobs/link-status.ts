// When a listing's link was last checked. Kept in Job.expiredBy, which has no
// other use while expiredAt is empty, so no database change is needed:
//   expiredAt null, expiredBy "live:<ISO time>"  - opened and still accepting applications
//   expiredAt null, expiredBy "tried:<ISO time>" - couldn't be confirmed; not listed
//   expiredAt set,  expiredBy "auto" | "feed" | <user id> - closed (found by the
//     check, gone from the employer's feed, or reported by a user)

export const LIVE = "live:";
export const TRIED = "tried:";
/** Gone from the employer's own feed; undone if the job comes back. */
export const FEED_CLOSED = "feed";

const HOUR = 3_600_000;
/** A check counts for this long... */
export const LIVE_FOR_MS = 72 * HOUR;
/** ...and is repeated after this long, before it runs out. */
export const RECHECK_MS = 40 * HOUR;
export const RETRY_MS = 10 * HOUR;
/** An employer's complete feed vouches for its jobs for this long after it last listed them. */
export const FEED_FRESH_MS = 48 * HOUR;
/** Someone opening a job gets a check no older than this. */
export const OPEN_CHECK_MS = 6 * HOUR;

export const stamp = (kind: typeof LIVE | typeof TRIED, at = Date.now()) => kind + new Date(at).toISOString();

/** When the link was last confirmed open, or null. */
export function checkedLiveAt(row: { expiredAt: Date | null; expiredBy: string | null }): Date | null {
  if (row.expiredAt || !row.expiredBy?.startsWith(LIVE)) return null;
  const d = new Date(row.expiredBy.slice(LIVE.length));
  return isNaN(+d) ? null : d;
}

/** Database filter: listings confirmed open, by the employer's feed or by opening the link. */
export function confirmedLive(completeFeeds: string[], now = Date.now()) {
  return {
    expiredAt: null,
    OR: [
      { source: { in: completeFeeds }, lastSeenAt: { gte: new Date(now - FEED_FRESH_MS) } },
      { expiredBy: { startsWith: LIVE, gte: stamp(LIVE, now - LIVE_FOR_MS) } },
    ],
  };
}

/** Database filter: links that need opening now. */
export function dueForCheck(now = Date.now()) {
  return {
    expiredAt: null,
    OR: [
      { expiredBy: null },
      { expiredBy: { startsWith: LIVE, lt: stamp(LIVE, now - RECHECK_MS) } },
      { expiredBy: { startsWith: TRIED, lt: stamp(TRIED, now - RETRY_MS) } },
    ],
  };
}
