// Simpanan transaksi ±2 bulan terakhir (per platform per bulan, per tanggal dibuat) di Vercel Blob privat.
// - Hanya hari yang sudah "final" disimpan: tanggal dibuat minimal FINAL_AFTER_DAYS hari sebelum hari ini (WIB),
//   sehingga pembayaran lintas tengah malam (lookback closing 2 hari) sudah masuk. Hari terbaru selalu live.
// - Hari yang gagal diambil tidak disimpan sebagai kosong; sinkronisasi mencobanya lagi sampai berhasil.
// - Pembaca (dashboard/Agent Tele) memakai hari yang tersimpan dan mengambil sisanya langsung dari Markaz.

const DAY_MS = 86400000;
export const WINDOW_DAYS = 62;
export const FINAL_AFTER_DAYS = 3;
const SYNC_CHUNK_DAYS = 7;
const SYNC_INTERVAL_MS = 1500;
const READ_TTL_MS = 10 * 60 * 1000;
const PREFIX = 'sales/v1';
// Field yang dipakai dashboard, Agent Tele, dan ekspor. Field Markaz lain tidak disimpan.
// Dokumen tersimpan yang tidak memuat semua field ini dianggap kosong, lalu diisi ulang oleh sinkronisasi
// berikutnya (pembaca memakai data live sementara itu).
export const FIELDS = ['id', 'trx_id', 'date', 'paid_date', 'payment_method', 'nominal', 'promo_code', 'product', 'product_price', 'product_type', 'customer_name', 'customer_phone', 'customer_email', 'status', 'status_message', 'is_claim_coupon'];

const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const monthOf = (date) => date.slice(0, 7);
const monthEnd = (month) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};
function datesBetween(start, end) {
  const out = [];
  for (let d = start; d <= end; d = addDays(d, 1)) out.push(d);
  return out;
}
function monthsBetween(start, end) {
  const out = [];
  for (let m = monthOf(start); m <= monthOf(end); m = monthOf(addDays(monthEnd(m), 1))) out.push(m);
  return out;
}
// Tanggal berurutan → rentang [awal, akhir] dengan panjang maksimal maxDays.
export function toRanges(dates, maxDays = Infinity) {
  const ranges = [];
  for (const d of [...dates].sort()) {
    const last = ranges.at(-1);
    if (last && addDays(last[1], 1) === d && datesBetween(last[0], d).length <= maxDays) last[1] = d;
    else ranges.push([d, d]);
  }
  return ranges;
}

export function storeWindow(today) {
  return { start: addDays(today, -WINDOW_DAYS), end: addDays(today, -FINAL_AFTER_DAYS) };
}

const pack = (t) => FIELDS.map((f) => t[f] ?? null);
const unpack = (fields, row) => Object.fromEntries(fields.map((f, i) => [f, row[i]]));
const docPath = (slug, month) => `${PREFIX}/${slug}/${month}.json`;

export function createSalesStore({ storage, platforms, fetchRange, today, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console }) {
  const memory = new Map();

  async function readDoc(slug, month) {
    const raw = await storage.read(docPath(slug, month));
    if (!raw) return { v: 1, slug, month, fields: FIELDS, days: {} };
    const doc = JSON.parse(raw);
    if (!FIELDS.every((f) => doc.fields?.includes(f))) return { v: 1, slug, month, fields: FIELDS, days: {} };
    return { ...doc, days: doc.days || {} };
  }

  async function cachedDoc(slug, month) {
    const key = `${slug}|${month}`;
    const hit = memory.get(key);
    if (hit && hit.expires > now()) return hit.doc;
    const doc = await readDoc(slug, month);
    memory.set(key, { doc, expires: now() + READ_TTL_MS });
    return doc;
  }

  // Map tanggal → baris transaksi (semua status) untuk hari tersimpan di dalam rentang.
  async function getDays(slug, start, end) {
    const win = storeWindow(today());
    const from = start > win.start ? start : win.start;
    const to = end < win.end ? end : win.end;
    const out = new Map();
    if (from > to) return out;
    for (const month of monthsBetween(from, to)) {
      const doc = await cachedDoc(slug, month);
      for (const [date, day] of Object.entries(doc.days)) {
        if (date >= from && date <= to) out.set(date, day.rows.map((row) => unpack(doc.fields, row)));
      }
    }
    return out;
  }

  // Ambil hari yang belum tersimpan dan coba ulang yang gagal sampai berhasil atau batas waktu habis.
  // Dokumentasi Markaz: endpoint transaksi membaca database operasional → satu request pada satu waktu,
  // dan maksimal 60 request/menit per API key (dipakai bersama dashboard). Sinkronisasi memakai 1 request
  // berurutan dengan jarak minimal SYNC_INTERVAL_MS (±40/menit) agar masih ada sisa kuota untuk dashboard.
  async function sync({ deadline, concurrency = 1, intervalMs = SYNC_INTERVAL_MS }) {
    let nextStart = 0;
    const win = storeWindow(today());
    const summary = { window: win, fetched_days: 0, written_files: 0, removed_files: 0, failed: [], pending: [], errors: [] };
    const docs = new Map();
    const dirty = new Set();
    const queue = [];

    const months = monthsBetween(win.start, win.end).reverse();
    const pairs = platforms.flatMap((p) => months.map((month) => ({ slug: p.slug, month })));
    for (let i = 0; i < pairs.length; i += 6) {
      const batch = pairs.slice(i, i + 6);
      const loaded = await Promise.all(batch.map(({ slug, month }) => readDoc(slug, month)));
      batch.forEach(({ slug, month }, j) => docs.set(`${slug}|${month}`, loaded[j]));
    }
    for (const p of platforms) {
      for (const month of months) {
        const doc = docs.get(`${p.slug}|${month}`);
        // buang hari di luar jendela 2 bulan
        for (const date of Object.keys(doc.days)) if (date < win.start || date > win.end) { delete doc.days[date]; dirty.add(`${p.slug}|${month}`); }
        const first = `${month}-01` > win.start ? `${month}-01` : win.start;
        const last = monthEnd(month) < win.end ? monthEnd(month) : win.end;
        const missing = datesBetween(first, last).filter((d) => !doc.days[d]);
        for (const [s, e] of toRanges(missing, SYNC_CHUNK_DAYS).reverse()) queue.push({ slug: p.slug, start: s, end: e, attempt: 0, readyAt: 0 });
      }
    }

    let fatal = null;
    async function worker() {
      while (!fatal) {
        const index = queue.findIndex((job) => job.readyAt <= now());
        if (index === -1) {
          if (!queue.length) return;
          const wait = Math.min(...queue.map((job) => job.readyAt)) - now();
          if (now() + wait >= deadline) return;
          await sleep(Math.max(50, wait));
          continue;
        }
        if (now() >= deadline) return;
        const job = queue.splice(index, 1)[0];
        if (nextStart > now()) {
          if (nextStart >= deadline) { queue.push(job); return; }
          await sleep(nextStart - now());
        }
        nextStart = now() + intervalMs;
        try {
          const rows = await fetchRange(job.slug, job.start, job.end);
          const byDay = new Map(datesBetween(job.start, job.end).map((d) => [d, []]));
          const seen = new Set();
          for (const t of rows) {
            const k = t.trx_id || t.id;
            if (seen.has(k)) continue;
            seen.add(k);
            byDay.get(String(t.date).slice(0, 10))?.push(pack(t));
          }
          const at = new Date(now()).toISOString();
          for (const [date, dayRows] of byDay) {
            const key = `${job.slug}|${monthOf(date)}`;
            docs.get(key).days[date] = { at, rows: dayRows };
            dirty.add(key);
            summary.fetched_days++;
          }
        } catch (err) {
          if (err.code === 401 || err.code === 403) { fatal = err; return; }
          if (err.httpStatus === 429) {
            // kuota per menit habis: tunggu, jangan pecah rentang (memecah justru menambah request)
            nextStart = Math.max(nextStart, now() + (err.retryAfterMs || 60000));
            queue.push({ ...job, error: err.message });
          } else if (job.start !== job.end) {
            // rentang gagal → pecah dua supaya hari yang sehat tetap tersimpan
            const half = Math.floor(datesBetween(job.start, job.end).length / 2);
            const mid = addDays(job.start, half - 1);
            queue.push({ ...job, end: mid, readyAt: 0 }, { ...job, start: addDays(mid, 1), readyAt: 0 });
          } else {
            const attempt = job.attempt + 1;
            queue.push({ ...job, attempt, readyAt: now() + Math.min(30000, 1000 * 2 ** (attempt - 1)), error: err.message });
          }
        }
      }
    }
    await Promise.all(Array.from({ length: concurrency }, worker));

    for (const job of queue) {
      for (const date of datesBetween(job.start, job.end)) (job.attempt ? summary.failed : summary.pending).push({ platform: job.slug, date, attempts: job.attempt, ...(job.error ? { error: job.error } : {}) });
    }
    const keys = [...dirty];
    for (let i = 0; i < keys.length; i += 5) {
      await Promise.all(keys.slice(i, i + 5).map(async (key) => {
        const doc = docs.get(key);
        try {
          await storage.write(docPath(doc.slug, doc.month), JSON.stringify({ v: 1, slug: doc.slug, month: doc.month, fields: FIELDS, days: doc.days }));
          memory.delete(key);
          summary.written_files++;
        } catch (err) {
          summary.errors.push(`${key}: ${err.message}`);
        }
      }));
    }
    // hapus file bulan yang seluruhnya di luar jendela
    try {
      for (const path of await storage.list(`${PREFIX}/`)) {
        const m = path.match(/\/(\d{4}-\d{2})\.json$/);
        if (m && monthEnd(m[1]) < win.start) { await storage.remove(path); summary.removed_files++; }
      }
    } catch (err) {
      summary.errors.push(`prune: ${err.message}`);
    }
    if (fatal) throw fatal;
    if (summary.failed.length) log.warn?.('[sales-store] hari gagal disimpan', summary.failed.length);
    return summary;
  }

  async function status() {
    const win = storeWindow(today());
    const expected = datesBetween(win.start, win.end);
    const per_platform = [];
    for (const p of platforms) {
      const stored = new Set();
      for (const month of monthsBetween(win.start, win.end)) {
        for (const date of Object.keys((await readDoc(p.slug, month)).days)) if (date >= win.start && date <= win.end) stored.add(date);
      }
      per_platform.push({ platform: p.slug, stored_days: stored.size, days: expected.length, missing: expected.filter((d) => !stored.has(d)) });
    }
    return { window: win, per_platform, complete: per_platform.every((p) => !p.missing.length) };
  }

  return { getDays, sync, status };
}

// Penyimpanan Vercel Blob privat.
export function blobStorage({ get, put, del, list }) {
  return {
    async read(path) {
      const r = await get(path, { access: 'private', useCache: false });
      return r?.statusCode === 200 ? await new Response(r.stream).text() : null;
    },
    write: (path, body) => put(path, body, { access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json' }),
    remove: (path) => del(path),
    async list(prefix) {
      const paths = [];
      let cursor;
      do {
        const page = await list({ prefix, cursor });
        paths.push(...page.blobs.map((b) => b.pathname));
        cursor = page.hasMore ? page.cursor : undefined;
      } while (cursor);
      return paths;
    },
  };
}

// Penyimpanan file lokal (.data/) untuk pengembangan tanpa token Blob.
export function fileStorage({ fs, path, root }) {
  const full = (p) => path.join(root, ...p.split('/'));
  return {
    async read(p) { try { return fs.readFileSync(full(p), 'utf8'); } catch (err) { if (err.code === 'ENOENT') return null; throw err; } },
    async write(p, body) { fs.mkdirSync(path.dirname(full(p)), { recursive: true }); fs.writeFileSync(full(p), body); },
    async remove(p) { fs.rmSync(full(p), { force: true }); },
    async list(prefix) {
      const dir = full(prefix);
      if (!fs.existsSync(dir)) return [];
      return fs.readdirSync(dir, { recursive: true }).filter((f) => f.endsWith('.json')).map((f) => `${prefix}${String(f).split(path.sep).join('/')}`);
    },
  };
}
