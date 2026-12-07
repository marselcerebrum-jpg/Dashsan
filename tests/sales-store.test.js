import test from 'node:test';
import assert from 'node:assert/strict';
import { createSalesStore, storeWindow, toRanges, FIELDS } from '../sales-store.js';

const TODAY = '2026-12-07';
const platforms = [{ slug: 'jadiasn' }, { slug: 'jadibumn' }];

function memoryStorage(initial = {}) {
  const files = new Map(Object.entries(initial));
  return {
    files,
    read: async (p) => files.get(p) ?? null,
    write: async (p, body) => { files.set(p, body); },
    remove: async (p) => { files.delete(p); },
    list: async (prefix) => [...files.keys()].filter((p) => p.startsWith(prefix)),
  };
}

// Dua transaksi sintetis per hari per platform (satu sukses, satu pending).
const rowsFor = (slug, start, end) => {
  const out = [];
  for (let d = start; d <= end; d = new Date(Date.parse(`${d}T00:00:00Z`) + 86400000).toISOString().slice(0, 10)) {
    out.push({ id: out.length + 1, trx_id: `${slug}-${d}-a`, date: `${d} 10:00:00`, paid_date: `${d} 10:05:00`, status: 1, nominal: 1000, extra_field: 'x' });
    out.push({ id: out.length + 1, trx_id: `${slug}-${d}-b`, date: `${d} 23:50:00`, paid_date: null, status: 0, nominal: 2000 });
  }
  return out;
};

function harness({ fetchRange, storage = memoryStorage() } = {}) {
  let clock = Date.parse('2026-12-07T01:00:00Z');
  const calls = [];
  const store = createSalesStore({
    storage, platforms, today: () => TODAY, now: () => clock,
    sleep: async (ms) => { clock += ms; },
    log: { warn() {} },
    fetchRange: async (slug, start, end) => {
      calls.push([slug, start, end]);
      clock += 100;
      return fetchRange ? fetchRange(slug, start, end) : rowsFor(slug, start, end);
    },
  });
  return { store, storage, calls, now: () => clock };
}

test('window covers about two months and excludes the latest non-final days', () => {
  assert.deepEqual(storeWindow(TODAY), { start: '2026-10-06', end: '2026-12-04' });
  assert.deepEqual(toRanges(['2026-11-03', '2026-11-01', '2026-11-02', '2026-11-05'], 2), [['2026-11-01', '2026-11-02'], ['2026-11-03', '2026-11-03'], ['2026-11-05', '2026-11-05']]);
});

test('sync stores every final day once, in 7-day chunks, with only the fields the app uses', async () => {
  const { store, storage, calls, now } = harness();
  const summary = await store.sync({ deadline: now() + 200000 });
  assert.equal(summary.failed.length, 0);
  assert.equal(summary.fetched_days, 60 * 2);
  assert.ok(calls.every(([, s, e]) => (Date.parse(e) - Date.parse(s)) / 86400000 < 7));
  assert.ok(calls.every(([, , e]) => e <= '2026-12-04'), 'hari yang belum final tidak disimpan');
  assert.deepEqual([...storage.files.keys()].sort(), ['jadiasn/2026-10', 'jadiasn/2026-11', 'jadiasn/2026-12', 'jadibumn/2026-10', 'jadibumn/2026-11', 'jadibumn/2026-12'].map((k) => `sales/v1/${k}.json`));
  const doc = JSON.parse(storage.files.get('sales/v1/jadiasn/2026-11.json'));
  assert.deepEqual(doc.fields, FIELDS);
  assert.equal(JSON.stringify(doc).includes('extra_field'), false);

  const days = await store.getDays('jadiasn', '2026-11-28', '2026-12-06');
  assert.deepEqual([...days.keys()].sort(), ['2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']);
  assert.equal(days.get('2026-12-01')[0].trx_id, 'jadiasn-2026-12-01-a');
  assert.equal(days.get('2026-12-01')[1].status, 0);
  assert.equal((await store.status()).complete, true);

  calls.length = 0;
  const again = await store.sync({ deadline: now() + 200000 });
  assert.equal(calls.length, 0, 'hari yang sudah tersimpan tidak diambil ulang');
  assert.equal(again.written_files, 0);
});

test('a failing day is split out and retried until it succeeds; healthy days are kept', async () => {
  const failures = new Map();
  const { store, now } = harness({
    fetchRange: (slug, start, end) => {
      if (slug === 'jadiasn' && start <= '2026-11-10' && end >= '2026-11-10') {
        const n = (failures.get(`${start}|${end}`) || 0) + 1;
        failures.set(`${start}|${end}`, n);
        if (start !== end || n <= 3) throw Object.assign(new Error('API error HTTP 500'), { code: 502, httpStatus: 500 });
      }
      return rowsFor(slug, start, end);
    },
  });
  const summary = await store.sync({ deadline: now() + 200000 });
  assert.equal(summary.failed.length, 0);
  assert.equal(failures.get('2026-11-10|2026-11-10'), 4, 'hari gagal dicoba sampai berhasil');
  assert.equal((await store.getDays('jadiasn', '2026-11-10', '2026-11-10')).get('2026-11-10').length, 2);
  assert.equal((await store.status()).complete, true);
});

test('a day still failing at the deadline is not stored as empty and is reported', async () => {
  const { store, now } = harness({
    fetchRange: (slug, start, end) => {
      if (slug === 'jadibumn' && start <= '2026-11-20' && end >= '2026-11-20') throw Object.assign(new Error('API error HTTP 503'), { httpStatus: 503 });
      return rowsFor(slug, start, end);
    },
  });
  const summary = await store.sync({ deadline: now() + 120000 });
  assert.deepEqual(summary.failed.map((f) => [f.platform, f.date]), [['jadibumn', '2026-11-20']]);
  assert.ok(summary.failed[0].attempts > 3);
  assert.equal((await store.getDays('jadibumn', '2026-11-19', '2026-11-21')).has('2026-11-20'), false);
  const status = await store.status();
  assert.deepEqual(status.per_platform.find((p) => p.platform === 'jadibumn').missing, ['2026-11-20']);
});

test('sync sends one request at a time, at most 40 per minute, and waits on HTTP 429 without splitting', async () => {
  let active = 0;
  let maxActive = 0;
  const starts = [];
  let limited = false;
  let clockRef;
  const { store, calls, now } = harness({
    fetchRange: async (slug, start, end) => {
      starts.push(clockRef());
      active++; maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active--;
      if (!limited && slug === 'jadibumn') {
        limited = true;
        throw Object.assign(new Error('Too Many Requests'), { httpStatus: 429, retryAfterMs: 20000 });
      }
      return rowsFor(slug, start, end);
    },
  });
  clockRef = now;
  const summary = await store.sync({ deadline: now() + 600000 });
  assert.equal(maxActive, 1);
  assert.equal(summary.failed.length + summary.pending.length, 0);
  const gaps = starts.slice(1).map((t, i) => t - starts[i]);
  assert.ok(gaps.every((g) => g >= 1500), 'jarak antar request minimal 1,5 detik');
  assert.ok(gaps.some((g) => g >= 20000), 'menunggu Retry-After setelah 429');
  const first = calls.find(([slug]) => slug === 'jadibumn');
  assert.equal(calls.filter((c) => c.join() === first.join()).length, 2, 'rentang yang kena 429 diulang utuh');
  assert.equal(calls.filter(([slug, s, e]) => slug === 'jadibumn' && s >= first[1] && e <= first[2]).length, 2, 'tidak dipecah');
});

test('rejected API key stops the sync immediately', async () => {
  const { store, calls, now } = harness({ fetchRange: () => { throw Object.assign(new Error('Invalid API key'), { code: 401 }); } });
  await assert.rejects(store.sync({ deadline: now() + 200000 }), (err) => err.code === 401);
  assert.ok(calls.length <= 3);
});

test('data older than two months is trimmed and old month files are deleted', async () => {
  const storage = memoryStorage({
    'sales/v1/jadiasn/2026-09.json': JSON.stringify({ v: 1, slug: 'jadiasn', month: '2026-09', fields: FIELDS, days: { '2026-09-30': { at: 'x', rows: [] } } }),
    'sales/v1/jadiasn/2026-10.json': JSON.stringify({ v: 1, slug: 'jadiasn', month: '2026-10', fields: FIELDS, days: { '2026-10-01': { at: 'x', rows: [] }, '2026-10-06': { at: 'x', rows: [] } } }),
  });
  const { store, now } = harness({ storage });
  const summary = await store.sync({ deadline: now() + 200000 });
  assert.equal(summary.removed_files, 1);
  assert.equal(storage.files.has('sales/v1/jadiasn/2026-09.json'), false);
  const october = JSON.parse(storage.files.get('sales/v1/jadiasn/2026-10.json'));
  assert.equal(october.days['2026-10-01'], undefined);
  assert.ok(october.days['2026-10-06']);
});

test('reads outside the stored window do not touch storage', async () => {
  const storage = memoryStorage();
  let reads = 0;
  const read = storage.read;
  storage.read = async (p) => { reads++; return read(p); };
  const { store } = harness({ storage });
  assert.equal((await store.getDays('jadiasn', '2025-11-01', '2025-11-30')).size, 0);
  assert.equal((await store.getDays('jadiasn', '2026-12-05', '2026-12-07')).size, 0);
  assert.equal(reads, 0);
});
