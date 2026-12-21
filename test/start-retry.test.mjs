import test from "node:test";
import assert from "node:assert/strict";
import { createStartRetry } from "../public/app/start-retry.js";

// A clock that runs timers only when told to.
function clock() {
  const timers = new Map();
  let id = 0;
  return {
    timers,
    setTimer(fn, delay) { id += 1; timers.set(id, { fn, delay }); return id; },
    clearTimer(handle) { timers.delete(handle); },
    async fire() {
      const [handle, { fn }] = [...timers.entries()][0];
      timers.delete(handle);
      fn();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test("a failed first connection is tried again after a growing wait, then stops once up", async () => {
  const time = clock();
  let runs = 0;
  const waits = [];
  const retry = createStartRetry({
    run: async () => { runs += 1; if (runs < 5) throw new Error("fetch failed"); },
    onWait: (error, delay) => waits.push([error.message, delay]),
    delays: [2, 5, 10, 30],
    setTimer: time.setTimer, clearTimer: time.clearTimer,
  });
  await retry.start();
  for (let i = 0; i < 4; i += 1) {
    assert.equal(time.timers.size, 1, "one retry waits at a time");
    await time.fire();
  }
  assert.equal(runs, 5);
  assert.deepEqual(waits.map(([, delay]) => delay), [2, 5, 10, 30]);
  assert.equal(retry.started, true);
  assert.equal(time.timers.size, 0);
  // once up, nothing tries again
  retry.now();
  await retry.start();
  assert.equal(runs, 5);
});

test("coming online or into view tries again at once, and only while a retry waits", async () => {
  const time = clock();
  let runs = 0;
  let fail = true;
  const retry = createStartRetry({
    run: async () => { runs += 1; if (fail) throw new Error("offline"); },
    setTimer: time.setTimer, clearTimer: time.clearTimer,
  });
  retry.now();
  assert.equal(runs, 0, "nothing before the first try");
  await retry.start();
  assert.equal(runs, 1);
  assert.equal(retry.waiting, true);
  fail = false;
  retry.now();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runs, 2);
  assert.equal(time.timers.size, 0, "the waiting timer was cleared");
  assert.equal(retry.started, true);
});
