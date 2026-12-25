const TICK_MS = 5_000;

/**
 * Returns a function that stops watching and says whether the machine slept meanwhile: a tick
 * that arrives far too late.
 * ponytail: a failure within one tick of waking can still be read before the sleep is seen.
 */
export function watchSleep(): () => boolean {
  let last = Date.now();
  let slept = false;
  const tick = () => {
    if (Date.now() - last > TICK_MS * 3) slept = true;
    last = Date.now();
  };
  const timer = setInterval(tick, TICK_MS);
  return () => {
    tick();
    clearInterval(timer);
    return slept;
  };
}
