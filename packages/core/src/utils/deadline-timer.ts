const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Schedule against a deadline while keeping long, finite delays within Node's timer range. */
export function scheduleDeadline(deadline: number, onTimeout: () => void): () => void {
  const schedule = (remaining: number): ReturnType<typeof setTimeout> => {
    if (Number.isFinite(remaining) && remaining > MAX_TIMER_DELAY_MS) {
      return setTimeout(() => {
        timer = schedule(deadline - Date.now());
      }, MAX_TIMER_DELAY_MS);
    }
    return setTimeout(onTimeout, remaining);
  };
  let timer = schedule(deadline - Date.now());
  return () => clearTimeout(timer);
}
