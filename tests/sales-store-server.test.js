import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Markaz palsu: mencatat rentang yang diminta dan mengembalikan satu transaksi sukses + satu pending per hari.
const requested = [];
const fake = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const start = url.searchParams.get('date') || url.searchParams.get('start_date');
  const end = url.searchParams.get('date') || url.searchParams.get('end_date');
  requested.push([url.searchParams.get('platform'), start, end, url.searchParams.get('status')]);
  const data = [];
  for (let d = start; d <= end; d = new Date(Date.parse(`${d}T00:00:00Z`) + 86400000).toISOString().slice(0, 10)) {
    if (url.searchParams.get('status') !== '0') data.push({ id: data.length + 1, trx_id: `live-${d}-ok`, date: `${d} 09:00:00`, paid_date: `${d} 09:01:00`, status: 1, nominal: 1000 });
    if (url.searchParams.get('status') !== '1') data.push({ id: data.length + 1, trx_id: `live-${d}-pending`, date: `${d} 12:00:00`, paid_date: null, status: 0, nominal: 1000 });
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ status: true, data }));
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashsan-sales-'));
process.env.API_BASE_URL = `http://127.0.0.1:${fake.address().port}`;
process.env.API_KEY = 'test-key';
process.env.DEMO = '';
process.env.API_KEY_QUERY = '';
process.env.PLATFORMS = 'jadiasn:JadiASN,jadibumn:JadiBUMN';
process.env.SALES_STORE_DIR = dir;
process.env.DASHBOARD_USER = 'test-sales';
process.env.DASHBOARD_PASSWORD = 'test-password';
delete process.env.VERCEL;
delete process.env.BLOB_READ_WRITE_TOKEN;
const { handler } = await import('../server.js');
const { createAgentApi } = await import('../agent.js');

const today = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
const shift = (n) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

async function request(url) {
  return new Promise((resolve, reject) => {
    const headers = { host: 'localhost', authorization: `Basic ${Buffer.from('test-sales:test-password').toString('base64')}` };
    const response = { status: null, headers: {}, writeHead(code, values = {}) { this.status = code; this.headers = values; }, end(body = '') { resolve({ ...this, body: String(body) }); } };
    Promise.resolve(handler({ url, method: 'GET', headers }, response)).catch(reject);
  });
}

test.after(() => { fake.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('stored days are served from the store, the rest live, with the status filter applied to both', async () => {
  const storedDay = shift(-10);
  const file = path.join(dir, 'sales', 'v1', 'jadiasn', `${storedDay.slice(0, 7)}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const { FIELDS } = await import('../sales-store.js');
  const pack = (t) => FIELDS.map((f) => t[f] ?? null);
  fs.writeFileSync(file, JSON.stringify({ v: 1, slug: 'jadiasn', month: storedDay.slice(0, 7), fields: FIELDS, days: {
    [storedDay]: { at: 'x', rows: [
      pack({ trx_id: `stored-${storedDay}-ok`, date: `${storedDay} 08:00:00`, paid_date: `${storedDay} 08:10:00`, status: 1, nominal: 5000, is_claim_coupon: false }),
      pack({ trx_id: `stored-${storedDay}-pending`, date: `${storedDay} 13:00:00`, paid_date: null, status: 0, nominal: 5000, is_claim_coupon: false }),
    ] },
  } }));

  requested.length = 0;
  const all = JSON.parse((await request(`/api/transactions?platform=jadiasn&start_date=${shift(-11)}&end_date=${shift(-9)}`)).body);
  assert.equal(all.status, true);
  assert.deepEqual(all.warnings, []);
  const ids = all.data.map((t) => t.trx_id);
  assert.ok(ids.includes(`stored-${storedDay}-ok`) && ids.includes(`stored-${storedDay}-pending`));
  assert.equal(ids.includes(`live-${storedDay}-ok`), false, 'hari tersimpan tidak diambil dari Markaz');
  assert.ok(ids.includes(`live-${shift(-11)}-ok`) && ids.includes(`live-${shift(-9)}-ok`));
  assert.ok(requested.every(([, s, e]) => !(s <= storedDay && e >= storedDay)));
  assert.equal(all.data.find((t) => t.trx_id === `stored-${storedDay}-ok`).closing_date, storedDay);

  const success = JSON.parse((await request(`/api/transactions?platform=jadiasn&start_date=${shift(-11)}&end_date=${shift(-9)}&status=1`)).body);
  assert.ok(success.data.every((t) => t.status === 1));
  assert.ok(success.data.some((t) => t.trx_id === `stored-${storedDay}-ok`));
});

test('cron syncs the store after the (disabled) schedule check, and status reports full coverage', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dashsan-agent-'));
  let syncCalls = 0;
  const sent = [];
  const api = createAgentApi({
    root, PLATFORMS: [], getTransactions: async () => ({ rows: [], warnings: [] }),
    sendJson: (res, code, body) => sent.push({ code, body }),
    syncSales: async ({ deadline }) => { syncCalls++; assert.ok(deadline > Date.now()); return { fetched_days: 3, written_files: 1, removed_files: 0, failed: [], pending: [], errors: [] }; },
  });
  await api({ headers: {}, method: 'GET' }, {}, new URL('http://localhost/api/agent/cron'));
  fs.rmSync(root, { recursive: true, force: true });
  assert.equal(syncCalls, 1);
  assert.equal(sent[0].code, 200);
  assert.equal(sent[0].body.skipped, 'jadwal nonaktif');
  assert.deepEqual(sent[0].body.sales_sync, { fetched_days: 3, written_files: 1, removed_files: 0, failed_days: 0, pending_days: 0, errors: 0 });

  const status = JSON.parse((await request('/api/sales-store')).body);
  assert.equal(status.enabled, true);
  assert.equal(status.storage, 'file-lokal');
  assert.equal(status.per_platform.length, 2);
});

test('sales store status endpoint requires dashboard login', async () => {
  const response = await new Promise((resolve) => {
    const res = { writeHead(code) { this.status = code; }, end() { resolve(this); } };
    handler({ url: '/api/sales-store', method: 'GET', headers: { host: 'localhost' } }, res);
  });
  assert.equal(response.status, 401);
});
