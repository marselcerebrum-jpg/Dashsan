import test from 'node:test';
import assert from 'node:assert/strict';
import { createDownloaderService, downloaderDates, requestDownloaderMetrics } from '../downloader.js';
import { createMarkazLimiter } from '../markaz-limiter.js';
import { compareDownloaderCounts } from '../web/downloaders.js';

const platforms = [{ slug: 'jadiasn', name: 'JadiASN' }, { slug: 'jadibumn', name: 'JadiBUMN' }];
const service = (options = {}) => createDownloaderService({ platforms, today: () => '2026-10-29', requestMetrics: async () => new Map(), ...options });
const base = { baseUrl: 'https://markaz.example', apiKey: 'test-secret', authMode: { header: 'Authorization' }, platforms: ['jadiasn'], start: '2026-10-29', end: '2026-10-29', retryDelay: async () => {} };
const metricsBody = (rows) => ({ status: true, code: 200, data: { platforms: rows } });
const daily = (slug, entries, extra = {}) => ({ platform: slug, error: null, daily: entries.map(([date, downloader, isFinal = true]) => ({ date, downloader, is_final: isFinal })), ...extra });
// requestMetrics palsu: nilai(slug, date) → angka, null = platform error, undefined = tidak ada baris
const fakeMetrics = (value, calls = []) => async (slugs, start, end) => {
  calls.push([slugs.join(','), start, end]);
  const out = new Map();
  for (const slug of slugs) {
    const days = new Map();
    for (const date of downloaderDates(start, end)) {
      const v = value(slug, date);
      if (v === null) { out.set(slug, { error: 'gagal' }); break; }
      if (v !== undefined) days.set(date, { total: v, final: true });
    }
    if (!out.has(slug)) out.set(slug, { days });
  }
  return out;
};

test('date ranges are inclusive across leap days and month/year boundaries', () => {
  assert.deepEqual(downloaderDates('2024-02-28', '2024-03-01'), ['2024-02-28', '2024-02-29', '2024-03-01']);
  assert.deepEqual(downloaderDates('2025-12-31', '2026-01-01'), ['2025-12-31', '2026-01-01']);
  assert.equal(downloaderDates('2026-01-01', '2027-02-04').length, 400);
  for (const range of [['2026-02-29', '2026-03-01'], ['2026-13-01', '2026-13-01'], ['2026-10-30', '2026-10-29'], ['', ''], ['2026-01-01', '2027-02-05']]) {
    assert.throws(() => downloaderDates(...range), { code: 400 });
  }
});

test('upstream uses daily-metrics with several platforms and server-side authorization', async () => {
  let called;
  const result = await requestDownloaderMetrics({ ...base, platforms: ['jadiasn', 'jadibumn'], start: '2026-10-28', end: '2026-10-29',
    fetchImpl: async (url, options) => { called = { url, options }; return Response.json(metricsBody([daily('jadiasn', [['2026-10-28', 165], ['2026-10-29', 170, false]]), daily('jadibumn', [['2026-10-28', 0], ['2026-10-29', 3]])])); },
  });
  assert.equal(called.url.pathname, '/api/transaction/daily-metrics');
  assert.equal(called.url.searchParams.get('platforms'), 'jadiasn,jadibumn');
  assert.equal(called.url.searchParams.get('start_date'), '2026-10-28');
  assert.equal(called.url.searchParams.get('end_date'), '2026-10-29');
  assert.equal(called.options.headers.Authorization, 'test-secret');
  assert.equal(called.url.toString().includes('test-secret'), false);
  assert.deepEqual(result.get('jadiasn').days.get('2026-10-29'), { total: 170, final: false });
  assert.equal(result.get('jadibumn').days.get('2026-10-28').total, 0);
});

test('upstream authentication overrides remain supported and a single date uses date=', async () => {
  await requestDownloaderMetrics({ ...base, authMode: { query: 'api_key' },
    fetchImpl: async (url) => {
      assert.equal(url.searchParams.get('api_key'), 'test-secret');
      assert.equal(url.searchParams.get('date'), '2026-10-29');
      return Response.json(metricsBody([daily('jadiasn', [['2026-10-29', 1]])]));
    },
  });
});

test('network failures, body timeouts, short HTTP 429 waits and 5xx get one bounded retry', async () => {
  const delays = [];
  for (const first of [
    () => { throw new Error('network interrupted'); },
    () => ({ status: 200, json: async () => { throw new Error('body interrupted'); } }),
    () => Response.json({ status: false }, { status: 429, headers: { 'Retry-After': '2' } }),
    () => Response.json({ status: false }, { status: 503 }),
  ]) {
    let calls = 0;
    const result = await requestDownloaderMetrics({ ...base, retryDelay: async (ms) => { delays.push(ms); }, fetchImpl: async () => ++calls === 1 ? first() : Response.json(metricsBody([daily('jadiasn', [['2026-10-29', 0]])])) });
    assert.equal(result.get('jadiasn').days.get('2026-10-29').total, 0);
    assert.equal(calls, 2);
  }
  assert.deepEqual(delays, [300, 300, 2000, 300]);
  let calls = 0;
  await assert.rejects(requestDownloaderMetrics({ ...base, fetchImpl: async () => { calls++; return Response.json({ status: false }, { status: 500 }); } }), { code: 502 });
  assert.equal(calls, 2, 'persistent failures stop after the second attempt');
  calls = 0;
  await assert.rejects(requestDownloaderMetrics({ ...base, fetchImpl: async () => { calls++; return Response.json({ status: false }, { status: 429, headers: { 'Retry-After': '40' } }); } }), (err) => err.httpStatus === 429 && err.retryAfterMs === 40000);
  assert.equal(calls, 1, 'long Retry-After is not waited inline');
});

test('authentication and invalid request failures do not trigger retries', async () => {
  for (const status of [400, 401, 403]) {
    let calls = 0;
    await assert.rejects(requestDownloaderMetrics({ ...base,
      retryDelay: async () => { throw new Error('must not retry'); },
      fetchImpl: async () => { calls++; return Response.json({ status: false }, { status }); },
    }), { code: status === 400 ? 502 : 401 });
    assert.equal(calls, 1);
  }
});

test('invalid keys, unknown slugs (code 404), non-JSON and network failures are errors; bad totals are missing, not zero', async () => {
  await assert.rejects(requestDownloaderMetrics({ ...base, fetchImpl: async () => Response.json({ status: false, message: 'Invalid API Key' }, { status: 401 }) }), { code: 401 });
  await assert.rejects(requestDownloaderMetrics({ ...base, fetchImpl: async () => Response.json({ status: false, code: 404, message: 'Platform tidak ditemukan !' }) }), { code: 502 });
  await assert.rejects(requestDownloaderMetrics({ ...base, fetchImpl: async () => new Response('not JSON') }), { code: 502 });
  await assert.rejects(requestDownloaderMetrics({ ...base, fetchImpl: async () => { throw new Error('private infrastructure information'); } }), { code: 502, message: 'Tidak dapat terhubung ke API downloader Markaz.' });
  const result = await requestDownloaderMetrics({ ...base, start: '2026-10-25', end: '2026-10-29',
    fetchImpl: async () => Response.json(metricsBody([daily('jadiasn', [['2026-10-25', null], ['2026-10-26', -1], ['2026-10-27', '12'], ['2026-10-28', 1.5], ['2026-10-29', 4]])])) });
  assert.deepEqual([...result.get('jadiasn').days.keys()], ['2026-10-29']);
  const failed = await requestDownloaderMetrics({ ...base, fetchImpl: async () => Response.json(metricsBody([{ platform: 'jadiasn', error: 'DB timeout', daily: [] }])) });
  assert.deepEqual(failed.get('jadiasn'), { error: 'DB timeout' });
});

test('all platforms are fetched in one request per 31 days and summed without sending platform=all', async () => {
  const calls = [];
  const api = service({ requestMetrics: fakeMetrics((slug, date) => (slug === 'jadiasn' ? (date.endsWith('28') ? 10 : 15) : 5), calls) });
  const result = await api.getRange('all', '2026-10-28', '2026-10-29');
  assert.deepEqual(result.data.map((row) => row.total), [15, 20]);
  assert.deepEqual(result.summary, { complete: true, total: 35, known_total: 35, complete_days: 2, days: 2 });
  assert.deepEqual(result.per_platform, [
    { platform: 'jadiasn', complete: true, total: 25, known_total: 25, complete_days: 2, days: 2 },
    { platform: 'jadibumn', complete: true, total: 10, known_total: 10, complete_days: 2, days: 2 },
  ]);
  assert.deepEqual(calls, [['jadiasn,jadibumn', '2026-10-28', '2026-10-29']]);
  const single = await api.getRange('jadiasn', '2026-10-29', '2026-10-29');
  assert.equal(single.summary.total, 15);
  assert.equal(calls.length, 1, 'single-platform requests reuse the cache');

  calls.length = 0;
  await api.getRange('all', '2026-08-01', '2026-09-09');
  assert.deepEqual(calls.map(([, s, e]) => [s, e]), [['2026-08-01', '2026-08-31'], ['2026-09-01', '2026-09-09']]);
});

test('more than 20 platforms are split into groups of 20', async () => {
  const many = Array.from({ length: 23 }, (_, i) => ({ slug: `p${i}`, name: `P${i}` }));
  const calls = [];
  const api = service({ platforms: many, requestMetrics: fakeMetrics(() => 1, calls) });
  const result = await api.getRange('all', '2026-10-29', '2026-10-29');
  assert.equal(result.summary.total, 23);
  assert.deepEqual(calls.map(([slugs]) => slugs.split(',').length), [20, 3]);
});

test('a platform error or missing day stays null, partial counts are labelled, and failed data can be retried', async () => {
  let failing = true;
  const api = service({ requestMetrics: fakeMetrics((platform, date) => {
    if (platform === 'jadibumn' && failing) return date.endsWith('29') ? undefined : 5;
    return platform === 'jadiasn' ? 10 : 5;
  }) });
  const result = await api.getRange('all', '2026-10-28', '2026-10-29');
  assert.equal(result.summary.complete, false);
  assert.equal(result.summary.total, null);
  assert.equal(result.summary.known_total, 25);
  assert.deepEqual(result.data[1], { date: '2026-10-29', total: null, known_total: 10, missing_platforms: ['jadibumn'] });
  assert.equal(result.warnings.length, 1);
  assert.deepEqual(result.per_platform, [
    { platform: 'jadiasn', complete: true, total: 20, known_total: 20, complete_days: 2, days: 2 },
    { platform: 'jadibumn', complete: false, total: null, known_total: 5, complete_days: 1, days: 2 },
  ]);
  failing = false;
  const retried = await api.getRange('all', '2026-10-28', '2026-10-29');
  assert.equal(retried.summary.total, 30);
  assert.deepEqual(retried.warnings, []);

  const errored = service({ requestMetrics: fakeMetrics((platform) => (platform === 'jadibumn' ? null : 3)) });
  const partial = await errored.getRange('all', '2026-10-28', '2026-10-29');
  assert.deepEqual(partial.per_platform.map((p) => [p.platform, p.total]), [['jadiasn', 6], ['jadibumn', null]]);
});

test('a failed whole request marks every requested day missing instead of zero', async () => {
  const api = service({ requestMetrics: async () => { throw Object.assign(new Error('down'), { code: 502, httpStatus: 503 }); } });
  const result = await api.getRange('all', '2026-10-28', '2026-10-29');
  assert.equal(result.summary.total, null);
  assert.equal(result.summary.known_total, 0);
  assert.equal(result.data.every((row) => row.missing_platforms.length === 2), true);
});

test('authentication failures fail the request rather than returning partial successful totals', async () => {
  const api = service({ requestMetrics: async () => { throw Object.assign(new Error('Invalid API Key'), { code: 401 }); } });
  await assert.rejects(api.getRange('all', '2026-10-01', '2026-10-29'), { code: 401 });
  await assert.rejects(api.getRange('unknown-platform', '2026-10-29', '2026-10-29'), { code: 400 });
});

test('concurrent overlapping requests share the Markaz queue: one request at a time, no duplicate fetch', async () => {
  let active = 0;
  let maximum = 0;
  const calls = [];
  const limiter = createMarkazLimiter();
  const api = service({ limiter, requestMetrics: async (slugs, start, end) => {
    active++;
    maximum = Math.max(maximum, active);
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    return fakeMetrics(() => 1, calls)(slugs, start, end);
  } });
  const [first, second, third] = await Promise.all([
    api.getRange('all', '2026-10-25', '2026-10-29'),
    api.getRange('all', '2026-10-25', '2026-10-29'),
    api.getRange('jadiasn', '2026-10-27', '2026-10-27'),
  ]);
  assert.equal(first.summary.total, 10);
  assert.equal(second.summary.total, 10);
  assert.equal(third.summary.total, 1);
  assert.equal(maximum, 1);
  assert.equal(calls.length, 1, 'requests waiting in the queue reuse the first result');
});

test('valid zero counts are cached, with a shorter TTL for recent or non-final days', async () => {
  let clock = Date.parse('2026-10-29T03:00:00Z');
  let calls = 0;
  const api = service({ now: () => clock, requestMetrics: async (slugs, start, end) => { calls++; return fakeMetrics(() => 0)(slugs, start, end); } });
  assert.equal((await api.getRange('jadiasn', '2026-10-29', '2026-10-29')).summary.total, 0);
  await api.getRange('jadiasn', '2026-10-01', '2026-10-01');
  await api.getRange('jadiasn', '2026-10-29', '2026-10-29');
  assert.equal(calls, 2);
  clock += 2 * 60000;
  await api.getRange('jadiasn', '2026-10-29', '2026-10-29');
  await api.getRange('jadiasn', '2026-10-01', '2026-10-01');
  assert.equal(calls, 3);
  clock += 30 * 60000;
  await api.getRange('jadiasn', '2026-10-01', '2026-10-01');
  assert.equal(calls, 4);

  const notFinal = service({ now: () => clock, requestMetrics: async () => { calls++; return new Map([['jadiasn', { days: new Map([['2026-09-01', { total: 4, final: false }]]) }]]); } });
  await notFinal.getRange('jadiasn', '2026-09-01', '2026-09-01');
  clock += 3 * 60000;
  const before = calls;
  await notFinal.getRange('jadiasn', '2026-09-01', '2026-09-01');
  assert.equal(calls, before + 1, 'is_final=false is refreshed soon');
});

test('time budget exhaustion reports missing days and does not silently fill them with zeros', async () => {
  const api = service({ budgetMs: 0, requestMetrics: async () => { throw new Error('must not request'); } });
  const result = await api.getRange('all', '2026-10-28', '2026-10-29');
  assert.equal(result.summary.total, null);
  assert.equal(result.summary.complete_days, 0);
  assert.equal(result.data.every((row) => row.total === null && row.missing_platforms.length === 2), true);
});

test('demo data are deterministic and never contact Markaz', async () => {
  const api = service({ demo: true, requestMetrics: async () => { throw new Error('must not request'); } });
  const first = await api.getRange('all', '2026-10-28', '2026-10-29');
  assert.deepEqual(await api.getRange('all', '2026-10-28', '2026-10-29'), first);
  assert.ok(first.summary.total > 0);
});

test('comparisons distinguish unavailable data, zero and percentage growth', () => {
  assert.equal(compareDownloaderCounts(null, 10), '—');
  assert.equal(compareDownloaderCounts(0, null), '—');
  assert.equal(compareDownloaderCounts(0, 0), 'Tidak berubah (0)');
  assert.equal(compareDownloaderCounts(10, 0), 'Bertambah 10 (pembanding 0)');
  assert.equal(compareDownloaderCounts(15, 10), '▲ 50%');
  assert.equal(compareDownloaderCounts(0, 10), '▼ 100%');
});
