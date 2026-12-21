// The page's first connection to its server can fail while the phone's
// tailnet or the PC is still waking up. Rather than stay on "Could not
// initialize" until the app is closed and opened again, the page tries again:
// after a wait that grows (2 s, 5 s, 10 s, then every 30 s), and at once when
// the browser says it is online again or the page comes back into view.
//
// `run` is the start itself; it resolves once the page is up. `setTimer` and
// `clearTimer` stand in for window.setTimeout and window.clearTimeout.
export const START_RETRY_DELAYS_MS = Object.freeze([2_000, 5_000, 10_000, 30_000]);

export function createStartRetry({ run, onWait = () => {}, delays = START_RETRY_DELAYS_MS, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let failures = 0;
  let timer = null;
  let running = null;
  let done = false;

  async function attempt() {
    if (done) return;
    if (running) return running;
    if (timer !== null) { clearTimer(timer); timer = null; }
    running = (async () => {
      try {
        await run();
        done = true;
        failures = 0;
      } catch (error) {
        const delay = delays[Math.min(failures, delays.length - 1)];
        failures += 1;
        onWait(error, delay);
        timer = setTimer(() => { timer = null; void attempt(); }, delay);
      } finally {
        running = null;
      }
    })();
    return running;
  }

  return {
    start: attempt,
    // the browser is online again, or the page is back in view: no need to
    // wait out the timer, but nothing to do once up or while a try is under way
    now() {
      if (!done && timer !== null) void attempt();
    },
    get waiting() { return timer !== null; },
    get started() { return done; },
  };
}
