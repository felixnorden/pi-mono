/** Three beats may go missing before a child is called unresponsive. */
export const MISSED_BEATS = 3;

/**
 * Whether a run's last heartbeat is old enough to call its child unresponsive:
 * strictly more than `min(beatMs * MISSED_BEATS, idleMs)` since `lastSeenAt`. The
 * window is three beats; a configured `idleMs` can only shorten it, which is how a
 * host asks for a faster reap than the beat interval allows. A row with no
 * heartbeat has nothing to measure, so it is never unresponsive.
 */
export const isUnresponsive = (
  lastSeenAt: number | undefined,
  now: number,
  beatMs: number,
  idleMs?: number,
): boolean => {
  if (lastSeenAt === undefined) return false;
  const beats = beatMs * MISSED_BEATS;
  const window = idleMs === undefined ? beats : Math.min(beats, idleMs);
  return now - lastSeenAt > window;
};
