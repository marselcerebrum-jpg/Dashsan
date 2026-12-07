import test from 'node:test';
import assert from 'node:assert/strict';
import { badDayTtlMs, requestTransactions } from '../markaz-transactions.js';

const json = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
const notJson = (status) => ({ status, ok: false, json: async () => { throw new SyntaxError('bad json'); } });

function fakeFetch(responses) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), headers: init.headers });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetchImpl, calls };
}

const base = { baseUrl: 'https://markaz.test', apiKey: 'test-key', authMode: { header: 'Authorization' }, platform: 'jadiasn', retryDelay: async () => {} };

test('transient 5xx is retried once and then succeeds', async () => {
  const { fetchImpl, calls } = fakeFetch([json(500, { status: false, message: 'Server Error' }), json(200, { status: true, data: [{ id: 1 }] })]);
  const rows = await requestTransactions({ ...base, start: '2026-12-01', end: '2026-12-04', fetchImpl });
  assert.deepEqual(rows, [{ id: 1 }]);
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /start_date=2026-12-01&end_date=2026-12-04/);
  assert.equal(calls[0].headers.Authorization, 'test-key');
});

test('non-JSON gateway error and HTTP 429 are retried once', async () => {
  for (const first of [notJson(502), json(429, { status: false, message: 'Too Many Requests' })]) {
    const { fetchImpl, calls } = fakeFetch([first, json(200, { status: true, data: [] })]);
    assert.deepEqual(await requestTransactions({ ...base, start: '2026-12-03', end: '2026-12-03', fetchImpl }), []);
    assert.equal(calls.length, 2);
    assert.match(calls[0].url, /[?&]date=2026-12-03/);
  }
});

test('HTTP 429 waits for Retry-After; a long wait is returned to the caller instead of blocking', async () => {
  const limited = (seconds) => ({ ...json(429, { status: false, message: 'Too Many Requests' }), headers: new Headers({ 'Retry-After': String(seconds) }) });
  const delays = [];
  let { fetchImpl, calls } = fakeFetch([limited(2), json(200, { status: true, data: [] })]);
  await requestTransactions({ ...base, start: '2026-12-01', end: '2026-12-01', fetchImpl, retryDelay: async (ms) => { delays.push(ms); } });
  assert.deepEqual(delays, [2000]);
  assert.equal(calls.length, 2);

  ({ fetchImpl, calls } = fakeFetch([limited(30), json(200, { status: true, data: [] })]));
  await assert.rejects(requestTransactions({ ...base, start: '2026-12-01', end: '2026-12-01', fetchImpl }), (err) => err.httpStatus === 429 && err.retryAfterMs === 30000);
  assert.equal(calls.length, 1);
});

test('persistent 5xx keeps httpStatus so the caller can split the range per day', async () => {
  const { fetchImpl, calls } = fakeFetch([json(503, { status: false }), json(503, { status: false, message: 'down' })]);
  await assert.rejects(requestTransactions({ ...base, start: '2026-12-01', end: '2026-12-01', fetchImpl }), (err) => err.httpStatus === 503 && err.code === 502);
  assert.equal(calls.length, 2);
});

test('rejected API key is not retried', async () => {
  for (const response of [json(401, { status: false, message: 'Unauthorized' }), json(500, { status: false, message: 'Invalid API key' })]) {
    const { fetchImpl, calls } = fakeFetch([response, json(200, { status: true, data: [] })]);
    await assert.rejects(requestTransactions({ ...base, start: '2026-12-01', end: '2026-12-01', fetchImpl }), (err) => err.code === 401);
    assert.equal(calls.length, 1);
  }
});

test('connection reset is retried, timeout and client errors are not', async () => {
  let { fetchImpl, calls } = fakeFetch([new TypeError('fetch failed'), json(200, { status: true, data: [{ id: 2 }] })]);
  assert.deepEqual(await requestTransactions({ ...base, start: '2026-12-01', end: '2026-12-01', fetchImpl }), [{ id: 2 }]);
  assert.equal(calls.length, 2);

  const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
  ({ fetchImpl, calls } = fakeFetch([timeout, json(200, { status: true, data: [] })]));
  await assert.rejects(requestTransactions({ ...base, start: '2026-12-01', end: '2026-12-01', fetchImpl }), /timed out/);
  assert.equal(calls.length, 1);

  ({ fetchImpl, calls } = fakeFetch([json(422, { status: false, message: 'invalid platform' })]));
  await assert.rejects(requestTransactions({ ...base, start: '2026-12-01', end: '2026-12-01', fetchImpl }), (err) => err.httpStatus === 422);
  assert.equal(calls.length, 1);
});

test('bad recent days are retried after 2 minutes, older days after 10 minutes', () => {
  assert.equal(badDayTtlMs('2026-12-04', '2026-12-04'), 2 * 60 * 1000);
  assert.equal(badDayTtlMs('2026-11-27', '2026-12-04'), 2 * 60 * 1000);
  assert.equal(badDayTtlMs('2026-11-26', '2026-12-04'), 10 * 60 * 1000);
  assert.equal(badDayTtlMs('2025-12-01', '2026-12-04'), 10 * 60 * 1000);
});
