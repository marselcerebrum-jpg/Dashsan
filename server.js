// Dashboard Sales — server kecil tanpa dependency.
// - Menyajikan file statis di ./public
// - Proxy ke API transaksi (API key disimpan di server, tidak pernah dikirim ke browser)
// - Memecah rentang tanggal panjang menjadi potongan <= 31 hari + cache in-memory
// - Mode demo (data contoh) bila API_BASE_URL belum diisi atau DEMO=1

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgentApi } from './agent.js';
import { createDownloaderService, requestDownloaderMetrics } from './downloader.js';
import { createMarkazLimiter } from './markaz-limiter.js';
import { badDayTtlMs, requestTransactions } from './markaz-transactions.js';
import { blobStorage, createSalesStore, fileStorage, toRanges } from './sales-store.js';
import { STATUS_LABELS } from './web/transaction-rules.js';
import { del as blobDel, get as blobGet, list as blobList, put as blobPut } from '@vercel/blob';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

loadEnv(path.join(__dirname, '.env'));

const PORT = Number(process.env.PORT || 3000);
const API_BASE_URL = (process.env.API_BASE_URL ?? 'https://markaz.cerehub.id').replace(/\/+$/, '');
const API_KEY = process.env.API_KEY || '';
// Daftar platform untuk dropdown, format "slug:Nama,slug:Nama". API Markaz tidak punya endpoint daftar
// platform; slug di bawah adalah yang terbukti aktif (Okt 2026). Tambah lewat env PLATFORMS bila ada yang baru.
const PLATFORMS = (process.env.PLATFORMS ||
  'jadiasn:JadiASN,jadibumn:JadiBUMN,cerebrum:Cerebrum,jadipolisi:JadiPolisi,jadiprajurit:JadiPrajurit,' +
  'jadisekdin:JadiSekdin,jadiojk:JadiOJK,jadipppk:JadiPPPK,jadibeasiswa:JadiBeasiswa,jadipcpm:JadiPCPM,' +
  'jagotpa:JagoTPA,psikoteskerja:Psikotes Kerja,toeflacademy:TOEFL Academy,jadippg:JadiPPG,jagoukp:JagoUKP')
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean)
  .map((x) => {
    const [slug, name] = x.split(':');
    return { slug: slug.trim(), name: (name || slug).trim() };
  });
const DEFAULT_PLATFORM = process.env.DEFAULT_PLATFORM || 'all';
const DEMO = process.env.DEMO === '1' || !API_BASE_URL || !API_KEY;

// API key dikirim apa adanya di header Authorization (sudah dicek ke markaz.cerehub.id).
// API_KEY_HEADER / API_KEY_QUERY di .env bisa mengganti cara ini.
const authMode = process.env.API_KEY_QUERY
  ? { query: process.env.API_KEY_QUERY }
  : { header: process.env.API_KEY_HEADER || 'Authorization' };
const CHUNK_DAYS = 31;
const MAX_RANGE_DAYS = 400;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (!m || line.trim().startsWith('#')) continue;
    const val = m[2].replace(/^(['"])(.*)\1$/, '$2');
    if (process.env[m[1]] === undefined) process.env[m[1]] = val;
  }
}

// ---------- util tanggal (pakai UTC agar tidak tergeser timezone) ----------
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const toDate = (s) => new Date(`${s}T00:00:00Z`);
const fmt = (d) => d.toISOString().slice(0, 10);
const addDays = (d, n) => new Date(d.getTime() + n * 86400000);
const todayStr = () => fmt(new Date(Date.now() + 7 * 3600000)); // WIB

// Satu antrean untuk semua request ke Markaz dari proses ini (aturan Markaz: 1 request pada satu waktu, 60/menit).
const markaz = createMarkazLimiter();

const downloaders = createDownloaderService({
  platforms: PLATFORMS, today: todayStr, demo: DEMO, limiter: markaz,
  requestMetrics: (platforms, start, end) => requestDownloaderMetrics({ baseUrl: API_BASE_URL, apiKey: API_KEY, authMode, platforms, start, end }),
});

// Simpanan transaksi 2 bulan: Blob privat di Vercel, file .data/ di lokal, nonaktif di mode demo.
const salesStorage = process.env.BLOB_READ_WRITE_TOKEN
  ? blobStorage({ get: blobGet, put: blobPut, del: blobDel, list: blobList })
  : (process.env.VERCEL ? null : fileStorage({ fs, path, root: process.env.SALES_STORE_DIR || path.join(__dirname, '.data') }));
const salesStore = DEMO || !salesStorage ? null : createSalesStore({
  storage: salesStorage, platforms: PLATFORMS, today: todayStr,
  fetchRange: (platform, start, end) => markaz.run(() => requestTransactions({ baseUrl: API_BASE_URL, apiKey: API_KEY, authMode, platform, start, end, timeoutMs: 30000 })),
});

function splitRange(start, end) {
  const chunks = [];
  let cur = toDate(start);
  const last = toDate(end);
  while (cur <= last) {
    const chunkEnd = addDays(cur, CHUNK_DAYS - 1);
    chunks.push([fmt(cur), fmt(chunkEnd < last ? chunkEnd : last)]);
    cur = addDays(chunkEnd, 1);
  }
  return chunks;
}

// ---------- cache ----------
const cache = new Map();
function cacheTtl(chunkEnd) {
  // Transaksi beberapa hari terakhir masih bisa berubah status (pending → success) → cache pendek
  return chunkEnd < fmt(addDays(toDate(todayStr()), -LOOKBACK_DAYS)) ? 30 * 60 * 1000 : 2 * 60 * 1000;
}

// Closingan harian dihitung dari tanggal bayar, bukan tanggal transaksi dibuat.
// API hanya bisa difilter per tanggal dibuat, jadi diambil mundur beberapa hari
// (di data asli, jeda dibuat → dibayar maksimal ±24 jam), lalu disaring di sini.
const LOOKBACK_DAYS = 2;
const hasPaidDate = (t) => Number(t.status) === 1 && DATE_RE.test(String(t.paid_date || '').slice(0, 10));
const closingDate = (t) => String(hasPaidDate(t) ? t.paid_date : t.date).slice(0, 10);

// Semua request transaksi lewat antrean Markaz bersama; request identik yang sedang berjalan/menunggu digabung.
const inflight = new Map();
async function fetchChunk(platform, start, end, status) {
  const key = `${platform}|${start}|${end}|${status}`;
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.data;
  if (inflight.has(key)) return inflight.get(key);

  const attempt = () => markaz.run(async () => {
    const fresh = cache.get(key);
    if (fresh && fresh.expires > Date.now()) return fresh.data;
    const data = await requestTransactions({ baseUrl: API_BASE_URL, apiKey: API_KEY, authMode, platform, start, end, status });
    cache.set(key, { data, expires: Date.now() + cacheTtl(end) });
    return data;
  });
  // HTTP 429 dengan Retry-After panjang: antrean sudah ditahan sesuai Retry-After, lalu dicoba sekali lagi
  const promise = attempt().catch((err) => {
    if (err.httpStatus === 429 && (err.retryAfterMs || 0) <= 30000) return attempt();
    throw err;
  });
  inflight.set(key, promise);
  try { return await promise; } finally { inflight.delete(key); }
}

// platform "all" = gabungan semua platform di PLATFORMS. Platform yang gagal dilewati dan dilaporkan
// di `warnings`, kecuali semuanya gagal.
async function getTransactions(platform, start, end, status) {
  const slugs = platform === 'all' ? PLATFORMS.map((p) => p.slug) : [platform];
  const rows = [];
  const warnings = [];
  let lastErr;
  let failed = 0;
  for (let i = 0; i < slugs.length; i += 3) {
    const results = await Promise.allSettled(
      slugs.slice(i, i + 3).map((slug) => getPlatformTransactions(slug, start, end, status)),
    );
    results.forEach((r, j) => {
      if (r.status === 'fulfilled') {
        rows.push(...r.value.rows);
        warnings.push(...r.value.warnings);
      } else {
        lastErr = r.reason;
        failed++;
        warnings.push(`${slugs[i + j]}: ${r.reason.message}`);
      }
    });
  }
  if (failed === slugs.length) throw lastErr;
  return { rows, warnings };
}

async function getPlatformTransactions(platform, start, end, status) {
  const badDays = [];
  const rows = await fetchCreatedRange(platform, fmt(addDays(toDate(start), -LOOKBACK_DAYS)), end, status, badDays);
  // hari rusak di masa lookback hanya memengaruhi segelintir transaksi lintas tengah malam → tidak dilaporkan
  const warnings = badDays
    .filter((d) => d >= start)
    .map((d) => `${platform}: data tanggal ${d} tidak bisa diambil (API Markaz error)`);
  return {
    rows: rows
      .map((t) => ({ ...t, platform, closing_date: closingDate(t) }))
      .filter((t) => t.closing_date >= start && t.closing_date <= end),
    warnings,
  };
}

// API Markaz kadang error 500 untuk satu hari tertentu (data rusak di sisi mereka), dan error itu membuat
// seluruh rentang gagal. Rentang yang gagal dipecah dua terus sampai per hari; hari yang tetap gagal dilewati.
const badDayCache = new Map();
async function fetchChunkSafe(platform, start, end, status, badDays) {
  const bad = badDayCache.get(`${platform}|${start}|${status}`);
  if (start === end && bad && bad > Date.now()) {
    badDays.push(start);
    return [];
  }
  try {
    return await fetchChunk(platform, start, end, status);
  } catch (err) {
    if (!(err.httpStatus >= 500)) throw err;
    if (start === end) {
      badDayCache.set(`${platform}|${start}|${status}`, Date.now() + badDayTtlMs(start, todayStr()));
      badDays.push(start);
      return [];
    }
    const half = Math.floor((toDate(end) - toDate(start)) / 86400000 / 2);
    const mid = fmt(addDays(toDate(start), half));
    const left = await fetchChunkSafe(platform, start, mid, status, badDays);
    const right = await fetchChunkSafe(platform, fmt(addDays(toDate(mid), 1)), end, status, badDays);
    return [...left, ...right];
  }
}

async function fetchCreatedRange(platform, start, end, status, badDays = []) {
  if (DEMO) return demoTransactions(platform, start, end, status);
  // hari yang sudah tersimpan (±2 bulan terakhir) dibaca dari Blob; sisanya diambil langsung dari Markaz
  let stored = new Map();
  if (salesStore) {
    try { stored = await salesStore.getDays(platform, start, end); } catch (err) { console.error('[sales-store] baca gagal', err.message); }
  }
  const out = [];
  for (const rows of stored.values()) out.push(...(status === '' ? rows : rows.filter((t) => String(t.status) === status)));
  const liveDays = [];
  for (let d = start; d <= end; d = fmt(addDays(toDate(d), 1))) if (!stored.has(d)) liveDays.push(d);
  const chunks = toRanges(liveDays).flatMap(([s, e]) => splitRange(s, e));
  // berurutan: antrean Markaz hanya menjalankan satu request pada satu waktu
  for (const [s, e] of chunks) out.push(...await fetchChunkSafe(platform, s, e, status, badDays));
  // hilangkan duplikat bila ada
  const seen = new Set();
  return out.filter((t) => {
    const k = t.trx_id || t.id;
    return seen.has(k) ? false : seen.add(k);
  });
}

// ---------- data demo ----------
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
const pick = (r, arr, weights) => {
  if (!weights) return arr[Math.floor(r() * arr.length)];
  const total = weights.reduce((a, b) => a + b, 0);
  let x = r() * total;
  for (let i = 0; i < arr.length; i++) if ((x -= weights[i]) < 0) return arr[i];
  return arr[arr.length - 1];
};
const DEMO_PRODUCTS = [
  ['Bimbel Persiapan Tes SKD CPNS 2026 - Masa Aktif 2 Tahun', 213000],
  ['Bimbel Persiapan Tes SKD CPNS 2026 - Masa Aktif 1 Tahun', 149000],
  ['Paket Tryout SKD CPNS Premium', 79000],
  ['Bimbel SKB Teknis + SKD Bundling', 299000],
  ['Kelas Intensif TWK TIU TKP 30 Hari', 99000],
  ['Paket Tryout Akbar Nasional', 39000],
  ['Bimbel PPPK Teknis 2026', 189000],
];
const DEMO_NAMES = ['Salamah', 'Rizky', 'Dewi', 'Andi', 'Siti', 'Budi', 'Nur', 'Fajar', 'Putri', 'Agus', 'Rina', 'Hendra', 'Lestari', 'Yusuf', 'Wulan', 'Dimas', 'Indah', 'Arif', 'Maya', 'Ilham'];
const DEMO_PAY = ['BNI', 'BRI', 'Mandiri', 'BCA', 'QRIS', 'DANA', 'OVO', 'ShopeePay'];
const DEMO_STATUS_MSG = STATUS_LABELS;

function demoTransactions(platform, start, end, status) {
  const out = [];
  let d = toDate(start);
  const last = toDate(end);
  while (d <= last) {
    const ds = fmt(d);
    const r = rng(Number(ds.replace(/-/g, '')));
    const dow = d.getUTCDay();
    const base = 35 + (dow === 0 || dow === 6 ? -8 : 6) + Math.floor(r() * 25);
    for (let i = 0; i < base; i++) {
      const [product, price] = pick(r, DEMO_PRODUCTS, [30, 22, 18, 8, 10, 14, 6]);
      const hour = pick(r, [...Array(24).keys()], [1, 1, 1, 1, 1, 2, 4, 6, 7, 8, 8, 9, 10, 8, 7, 7, 8, 9, 10, 13, 15, 14, 9, 4]);
      const time = `${String(hour).padStart(2, '0')}:${String(Math.floor(r() * 60)).padStart(2, '0')}:${String(Math.floor(r() * 60)).padStart(2, '0')}`;
      const pay = pick(r, DEMO_PAY, [18, 20, 12, 10, 22, 8, 5, 5]);
      const failBias = pay === 'Mandiri' ? 1.6 : 1;
      const st = pick(r, [0, 1, 2, 3, 4], [4, 62, 20 * failBias, 6 * failBias, 8]);
      const promo = r() < 0.28 ? pick(r, ['CPNS26', 'HEMAT20', 'FLASHSALE', 'ALUMNI'], [40, 30, 20, 10]) : null;
      const disc = promo ? (promo === 'HEMAT20' ? 0.8 : promo === 'FLASHSALE' ? 0.7 : 0.9) : 1;
      const cust = Math.floor(r() * 900);
      const id = Number(ds.replace(/-/g, '').slice(2)) * 100 + i;
      out.push({
        id,
        trx_id: `${platform}-${id}`,
        date: `${ds} ${time}`,
        paid_date: st === 1 ? `${ds} ${time}` : null,
        payment_method: pay,
        nominal: Math.round((price * disc) / 1000) * 1000,
        promo_code: promo,
        product,
        product_price: price,
        product_type: pick(r, ['Perdana', 'Perpanjangan', 'Upgrade'], [70, 18, 12]),
        customer_name: `${DEMO_NAMES[cust % DEMO_NAMES.length]} ${cust}`,
        customer_phone: `8${String(1200000000 + cust * 7919).slice(0, 10)}`,
        customer_email: `customer${cust}@example.com`,
        status: st,
        status_message: DEMO_STATUS_MSG[st],
        is_claim_coupon: false,
      });
    }
    d = addDays(d, 1);
  }
  return status === '' ? out : out.filter((t) => String(t.status) === status);
}

// ---------- HTTP ----------
function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

async function handleApi(req, res, url) {
  if (url.pathname === '/api/config') {
    return sendJson(res, 200, { demo: DEMO, defaultPlatform: DEFAULT_PLATFORM, platforms: PLATFORMS, today: todayStr() });
  }
  if (url.pathname === '/api/downloaders') {
    const platform = (url.searchParams.get('platform') || DEFAULT_PLATFORM).trim();
    const start = url.searchParams.get('start_date') || url.searchParams.get('date') || '';
    const end = url.searchParams.get('end_date') || start;
    try {
      const result = await downloaders.getRange(platform, start, end);
      return sendJson(res, 200, { status: true, demo: DEMO, fetched_at: new Date().toISOString(), ...result });
    } catch (err) {
      const code = [400, 401, 403].includes(err.code) ? err.code : 502;
      return sendJson(res, code, { status: false, message: code === 502 ? 'Data downloader belum dapat dimuat. Silakan coba lagi.' : err.message, data: null });
    }
  }
  if (url.pathname === '/api/sales-store') {
    if (!salesStore) return sendJson(res, 200, { status: true, enabled: false, demo: DEMO });
    try {
      return sendJson(res, 200, { status: true, enabled: true, storage: process.env.BLOB_READ_WRITE_TOKEN ? 'vercel-blob' : 'file-lokal', ...(await salesStore.status()) });
    } catch (err) {
      console.error('[sales-store] status', err.message);
      return sendJson(res, 502, { status: false, message: 'Status simpanan data belum dapat dibaca.' });
    }
  }
  if (url.pathname !== '/api/transactions') return sendJson(res, 404, { status: false, message: 'Not found' });

  const platform = (url.searchParams.get('platform') || DEFAULT_PLATFORM).trim();
  const start = url.searchParams.get('start_date') || '';
  const end = url.searchParams.get('end_date') || start;
  const status = url.searchParams.get('status') ?? '';

  if (!/^[a-z0-9_-]+$/i.test(platform)) return sendJson(res, 400, { status: false, message: 'platform tidak valid' });
  if (!DATE_RE.test(start) || !DATE_RE.test(end)) return sendJson(res, 400, { status: false, message: 'Format tanggal harus YYYY-MM-DD' });
  if (end < start) return sendJson(res, 400, { status: false, message: 'end_date tidak boleh kurang dari start_date' });
  if ((toDate(end) - toDate(start)) / 86400000 > MAX_RANGE_DAYS) return sendJson(res, 400, { status: false, message: `Rentang maksimal ${MAX_RANGE_DAYS} hari` });
  if (status !== '' && !/^[0-4]$/.test(status)) return sendJson(res, 400, { status: false, message: 'status harus 0-4' });

  try {
    const { rows, warnings } = await getTransactions(platform, start, end, status);
    sendJson(res, 200, { status: true, demo: DEMO, fetched_at: new Date().toISOString(), warnings, data: rows });
  } catch (err) {
    console.error('[api]', err.message);
    sendJson(res, err.code || 502, { status: false, message: err.message, data: null });
  }
}

function serveStatic(req, res, url) {
  const rel = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
  const root = path.join(__dirname, 'web');
  const file = path.normalize(path.join(root, rel));
  if (!file.startsWith(root + path.sep)) {
    res.writeHead(403);
    return res.end();
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
}

// Password dashboard (HTTP Basic Auth). Wajib di Vercel karena dashboard memuat data pribadi customer;
// di komputer lokal boleh dikosongkan.
const DASHBOARD_USER = process.env.DASHBOARD_USER || 'sales';
const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || '';
const REQUIRE_PASSWORD = Boolean(process.env.VERCEL) || Boolean(DASHBOARD_PASSWORD);

function safeEqual(a, b) {
  const x = crypto.createHash('sha256').update(a).digest();
  const y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y);
}

function authorized(req, res) {
  if (!REQUIRE_PASSWORD) return true;
  if (!DASHBOARD_PASSWORD) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('DASHBOARD_PASSWORD belum diatur di Environment Variables Vercel.');
    return false;
  }
  const [scheme, encoded] = String(req.headers.authorization || '').split(' ');
  if (scheme === 'Basic' && encoded) {
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    const i = decoded.indexOf(':');
    const userOk = i >= 0 && safeEqual(decoded.slice(0, i), DASHBOARD_USER);
    const passOk = i >= 0 && safeEqual(decoded.slice(i + 1), DASHBOARD_PASSWORD);
    if (userOk && passOk) return true;
  }
  res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Dashboard Sales", charset="UTF-8"', 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Login diperlukan.');
  return false;
}

let agentApi;
function handler(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  agentApi ??= createAgentApi({ root: __dirname, sendJson, getTransactions, PLATFORMS, syncSales: salesStore?.sync });
  // cron punya pengaman sendiri (CRON_SECRET), jadi tidak memakai password dashboard
  if (url.pathname === '/api/agent/cron') return agentApi(req, res, url);
  const isAgent = url.pathname.startsWith('/api/agent/');
  if (req.method !== 'GET' && !(isAgent && req.method === 'POST')) {
    res.writeHead(405);
    return res.end();
  }
  if (!authorized(req, res)) return;
  if (isAgent) return agentApi(req, res, url);
  if (url.pathname.startsWith('/api/')) return handleApi(req, res, url);
  serveStatic(req, res, url);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  http.createServer(handler).listen(PORT, () => {
    console.log(`Dashboard Sales berjalan di http://localhost:${PORT}`);
    console.log(DEMO ? '⚠  MODE DEMO: API_KEY/API_BASE_URL belum diisi (atau DEMO=1), menampilkan data contoh.' : `Sumber data: ${API_BASE_URL}/api/transaction`);
  });
}

// Vercel (preset Node) memakai default export ini sebagai fungsi untuk semua request.
export default handler;
export { handler, splitRange, demoTransactions };
