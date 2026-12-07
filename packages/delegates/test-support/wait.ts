/* oxlint-disable effecttsgo/async-function, effecttsgo/global-date, effecttsgo/global-timers, effecttsgo/new-promise -- imports no Effect module, so the Effect-native form is unavailable */
/**
 * Waits for a real outcome, bounded. Tests that drive a real harness have no
 * clock to advance, so they poll: this helper is the one loop, never a copy.
 */
export const waitFor = async (
  predicate: () => boolean | Promise<boolean>,
  message: string,
  timeoutMs = 5_000,
): Promise<void> => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (await predicate()) return;
  throw new Error(`waitFor timed out after ${timeoutMs}ms: ${message}`);
};
