/** How many more children may start now. Never negative, never above either difference. */
export const available = (
  laneCap: number,
  laneLive: number,
  sessionCeiling: number,
  sessionLive: number,
): number => {
  const laneRoom = laneCap - laneLive;
  const sessionRoom = sessionCeiling - sessionLive;
  if (laneRoom <= 0 || sessionRoom <= 0) return 0;
  return Math.min(laneRoom, sessionRoom);
};
