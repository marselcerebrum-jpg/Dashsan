import test from 'node:test';
import assert from 'node:assert/strict';
import { createMarkazLimiter } from '../markaz-limiter.js';

function clockHarness(options = {}) {
  let clock = 0;
  const limiter = createMarkazLimiter({ now: () => clock, sleep: async (ms) => { clock += ms; }, ...options });
  return { limiter, now: () => clock };
}

test('runs one request at a time in arrival order', async () => {
  const { limiter } = clockHarness();
  let active = 0;
  let maximum = 0;
  const order = [];
  await Promise.all([1, 2, 3, 4].map((n) => limiter.run(async () => {
    active++; maximum = Math.max(maximum, active);
    await new Promise((r) => setImmediate(r));
    order.push(n);
    active--;
  })));
  assert.equal(maximum, 1);
  assert.deepEqual(order, [1, 2, 3, 4]);
});

test('waits once the per-minute limit is reached', async () => {
  const { limiter, now } = clockHarness({ limit: 3 });
  const starts = [];
  await Promise.all(Array.from({ length: 5 }, () => limiter.run(async () => { starts.push(now()); })));
  assert.deepEqual(starts, [0, 0, 0, 60000, 60000]);
});

test('a failure does not block the queue, and HTTP 429 pauses later requests for Retry-After', async () => {
  const { limiter, now } = clockHarness();
  await assert.rejects(limiter.run(async () => { throw Object.assign(new Error('limited'), { httpStatus: 429, retryAfterMs: 15000 }); }));
  const at = await limiter.run(async () => now());
  assert.equal(at, 15000);
  await assert.rejects(limiter.run(async () => { throw new Error('other'); }));
  assert.equal(await limiter.run(async () => 'ok'), 'ok');
});
