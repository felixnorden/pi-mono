/** Three beats may go missing before a child is called unresponsive. */
export const MISSED_BEATS = 3;

/**
 * Whether a run's last heartbeat is old enough to call its child unresponsive:
 * strictly more than `beatMs * MISSED_BEATS` since `lastSeenAt`. A row with no
 * heartbeat has nothing to measure, so it is never unresponsive.
 */
export const isUnresponsive = (
  lastSeenAt: number | undefined,
  now: number,
  beatMs: number,
): boolean => lastSeenAt !== undefined && now - lastSeenAt > beatMs * MISSED_BEATS;
