import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Markaz palsu yang mengukur berapa request berjalan bersamaan.
let active = 0;
let maxActive = 0;
const seen = [];
let limitedOnce = false;
const fake = http.createServer(async (req, res) => {
  active++;
  maxActive = Math.max(maxActive, active);
  const url = new URL(req.url, 'http://x');
  seen.push(url.pathname + url.search.replace(/&?api_key=[^&]*/, ''));
  await new Promise((r) => setTimeout(r, 5));
  active--;
  if (url.pathname === '/api/transaction/daily-metrics') {
    const slugs = url.searchParams.get('platforms').split(',');
    const start = url.searchParams.get('start_date') || url.searchParams.get('date');
    const end = url.searchParams.get('end_date') || start;
    const dates = [];
    for (let d = start; d <= end; d = new Date(Date.parse(`${d}T00:00:00Z`) + 86400000).toISOString().slice(0, 10)) dates.push(d);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ status: true, code: 200, data: { platforms: slugs.map((platform) => ({ platform, error: null, daily: dates.map((date) => ({ date, downloader: 7, is_final: true })) })) } }));
  }
  if (url.searchParams.get('platform') === 'jadibumn' && !limitedOnce) {
    limitedOnce = true;
    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '1' });
    return res.end(JSON.stringify({ status: false, message: 'Too Many Requests' }));
  }
  const start = url.searchParams.get('date') || url.searchParams.get('start_date');
  const end = url.searchParams.get('date') || url.searchParams.get('end_date');
  const data = [];
  for (let d = start; d <= end; d = new Date(Date.parse(`${d}T00:00:00Z`) + 86400000).toISOString().slice(0, 10)) {
    data.push({ id: data.length + 1, trx_id: `${url.searchParams.get('platform')}-${d}`, date: `${d} 10:00:00`, paid_date: `${d} 10:01:00`, status: 1, nominal: 1000 });
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ status: true, code: 200, data }));
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashsan-queue-'));
process.env.API_BASE_URL = `http://127.0.0.1:${fake.address().port}`;
process.env.API_KEY = 'test-key';
process.env.DEMO = '';
process.env.API_KEY_QUERY = '';
process.env.PLATFORMS = 'jadiasn:JadiASN,jadibumn:JadiBUMN,cerebrum:Cerebrum';
process.env.SALES_STORE_DIR = dir;
process.env.DASHBOARD_USER = 'test-sales';
process.env.DASHBOARD_PASSWORD = 'test-password';
delete process.env.VERCEL;
delete process.env.BLOB_READ_WRITE_TOKEN;
const { handler } = await import('../server.js');
test.after(() => { fake.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const today = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
const shift = (n) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
function request(url) {
  return new Promise((resolve, reject) => {
    const headers = { host: 'localhost', authorization: `Basic ${Buffer.from('test-sales:test-password').toString('base64')}` };
    const response = { writeHead(code) { this.status = code; }, end(body = '') { resolve({ status: this.status, body: JSON.parse(String(body)) }); } };
    Promise.resolve(handler({ url, method: 'GET', headers }, response)).catch(reject);
  });
}

test('a dashboard load (transactions for all platforms, comparison and downloaders) sends one Markaz request at a time', async () => {
  const [current, previous, again, downloaders] = await Promise.all([
    request(`/api/transactions?platform=all&start_date=${shift(-1)}&end_date=${today}`),
    request('/api/transactions?platform=all&start_date=2025-11-01&end_date=2025-11-02'),
    request(`/api/transactions?platform=all&start_date=${shift(-1)}&end_date=${today}`),
    request(`/api/downloaders?platform=all&start_date=${shift(-1)}&end_date=${today}`),
  ]);
  assert.equal(maxActive, 1, 'tidak ada request Markaz yang berjalan bersamaan');
  for (const r of [current, previous, again, downloaders]) assert.equal(r.status, 200);
  assert.deepEqual(current.body.warnings, [], 'HTTP 429 ditunggu lalu dicoba ulang, bukan gagal');
  assert.ok(current.body.data.some((t) => t.platform === 'jadibumn'));
  assert.equal(downloaders.body.summary.total, 3 * 2 * 7);
  assert.equal(seen.filter((p) => p.startsWith('/api/transaction/daily-metrics')).length, 1, 'downloader semua platform = 1 request');
  const currentRange = seen.filter((p) => p.startsWith('/api/transaction?') && p.includes('platform=jadiasn') && p.includes(`end_date=${today}`));
  assert.equal(currentRange.length, 1, 'request identik digabung');
});
