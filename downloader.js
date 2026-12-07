// Downloader harian dari Markaz GET /api/transaction/daily-metrics (field `downloader`, sama dengan
// /api/user-daily). Satu request memuat banyak platform (maks 20) dan banyak tanggal (Markaz maks 92 hari;
// di sini maks 31 hari agar fungsi Vercel tetap singkat), jadi "Semua platform" sebulan cukup 1 request.
const DAY_MS = 86400000;
const RANGE_DAYS = 31;
const MAX_PLATFORMS = 20;
const apiError = (message, code) => Object.assign(new Error(message), { code });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function downloaderDates(start, end) {
  if (!validDate(start) || !validDate(end)) throw apiError('Tanggal downloader harus valid dengan format YYYY-MM-DD.', 400);
  const days = (Date.parse(end) - Date.parse(start)) / DAY_MS + 1;
  if (days < 1) throw apiError('Tanggal akhir downloader tidak boleh sebelum tanggal awal.', 400);
  if (days > 400) throw apiError('Rentang downloader maksimal 400 hari.', 400);
  return Array.from({ length: days }, (_, i) => addDays(start, i));
}

// Hasil: Map slug → { error } atau { days: Map tanggal → { total, final } }.
export async function requestDownloaderMetrics({ baseUrl, apiKey, authMode, platforms, start, end, fetchImpl = fetch, retryDelay = wait }) {
  const url = new URL(`${baseUrl}/api/transaction/daily-metrics`);
  url.searchParams.set('platforms', platforms.join(','));
  if (start === end) url.searchParams.set('date', start);
  else {
    url.searchParams.set('start_date', start);
    url.searchParams.set('end_date', end);
  }
  const headers = { Accept: 'application/json' };
  if (authMode.query) url.searchParams.set(authMode.query, apiKey);
  else headers[authMode.header] = apiKey;

  for (let attempt = 0; attempt < 2; attempt++) {
    let response;
    let body;
    try {
      response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(attempt ? 40000 : 30000) });
      body = await response.json();
    } catch {
      // A timeout can also happen while reading the response body.
      if (!attempt && ![401, 403].includes(response?.status)) { await retryDelay(300); continue; }
      if ([401, 403].includes(response?.status)) throw apiError('API key downloader Markaz ditolak. Periksa API_KEY di server.', 401);
      throw apiError('Tidak dapat terhubung ke API downloader Markaz.', 502);
    }
    if ([401, 403].includes(response.status) || /api key/i.test(body?.message || '')) {
      throw apiError('API key downloader Markaz ditolak. Periksa API_KEY di server.', 401);
    }
    if (response.status === 429) {
      const seconds = Number(response.headers?.get?.('retry-after'));
      const retryAfterMs = Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 120) * 1000 : 1000;
      if (!attempt && retryAfterMs <= 5000) { await retryDelay(retryAfterMs); continue; }
      throw Object.assign(apiError('Batas request Markaz tercapai (HTTP 429).', 502), { httpStatus: 429, retryAfterMs });
    }
    if (!attempt && response.status >= 500) { await retryDelay(300); continue; }
    if (!response.ok || body?.status !== true || (body.code !== undefined && body.code !== 200)) {
      throw Object.assign(apiError(`Data downloader tidak dapat diambil (HTTP ${response.status}${body?.code && body.code !== response.status ? `, code ${body.code}` : ''}).`, 502), { httpStatus: response.status });
    }
    const out = new Map();
    for (const p of body.data?.platforms || []) {
      if (p?.error) { out.set(p.platform, { error: String(p.error) }); continue; }
      const days = new Map();
      for (const d of p?.daily || []) {
        // total tidak valid → hari itu dianggap hilang, bukan nol
        if (validDate(d?.date) && Number.isSafeInteger(d.downloader) && d.downloader >= 0) days.set(d.date, { total: d.downloader, final: d.is_final !== false });
      }
      out.set(p.platform, { days });
    }
    return out;
  }
}

export function createDownloaderService({ platforms, requestMetrics, today, demo = false, now = Date.now, budgetMs = 210000, limiter = { run: (fn) => fn() } }) {
  const cache = new Map();

  const cached = (slug, date) => {
    const hit = cache.get(`${slug}|${date}`);
    return hit?.expires > now() ? hit.total : undefined;
  };
  function store(slug, date, total, final) {
    const recent = date >= addDays(today(), -2) || !final;
    cache.set(`${slug}|${date}`, { total, expires: now() + (recent ? 2 : 30) * 60000 });
  }

  // Ambil satu rentang untuk platform yang belum ada di cache; dijalankan lewat antrean Markaz bersama.
  async function load(slugs, start, end, failed, deadline) {
    const dates = downloaderDates(start, end);
    const todo = slugs.filter((slug) => dates.some((date) => cached(slug, date) === undefined));
    for (let i = 0; i < todo.length; i += MAX_PLATFORMS) {
      const group = todo.slice(i, i + MAX_PLATFORMS);
      const markMissing = (slug) => { for (const date of dates) if (cached(slug, date) === undefined) failed.add(`${slug}|${date}`); };
      if (now() >= deadline) { group.forEach(markMissing); continue; }
      let result;
      try {
        result = await limiter.run(async () => {
          // permintaan lain yang menunggu di antrean mungkin sudah mengisi cache
          const still = group.filter((slug) => dates.some((date) => cached(slug, date) === undefined));
          if (!still.length || now() >= deadline) return still.length ? null : new Map();
          return requestMetrics(still, start, end);
        });
      } catch (err) {
        if (err.code === 401 || err.code === 403) throw err;
        group.forEach(markMissing);
        continue;
      }
      for (const slug of group) {
        const row = result?.get(slug);
        if (row?.days) for (const [date, day] of row.days) if (dates.includes(date)) store(slug, date, day.total, day.final);
        markMissing(slug);
      }
    }
  }

  return {
    async getRange(platform, start, end) {
      const dates = downloaderDates(start, end);
      if (platform !== 'all' && !platforms.some((p) => p.slug === platform)) throw apiError('Platform downloader tidak valid.', 400);
      const selected = platform === 'all' ? platforms.map((p) => p.slug) : [platform];
      const failed = new Set();
      const values = new Map();
      if (demo) {
        for (const slug of selected) for (const date of dates) {
          const key = `${slug}|${date}`;
          values.set(key, 15 + [...key].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 0) % 230);
        }
      } else {
        const deadline = now() + budgetMs;
        for (let i = 0; i < dates.length; i += RANGE_DAYS) {
          const chunk = dates.slice(i, i + RANGE_DAYS);
          await load(selected, chunk[0], chunk.at(-1), failed, deadline);
        }
        for (const slug of selected) for (const date of dates) {
          const total = cached(slug, date);
          if (total !== undefined && !failed.has(`${slug}|${date}`)) values.set(`${slug}|${date}`, total);
        }
      }

      const totals = new Map(selected.map((slug) => [slug, 0]));
      const data = dates.map((date) => {
        const row = { date, total: 0, known_total: 0, missing_platforms: [] };
        for (const slug of selected) {
          const total = values.get(`${slug}|${date}`);
          if (total === undefined) { row.missing_platforms.push(slug); continue; }
          row.known_total += total;
          totals.set(slug, totals.get(slug) + total);
        }
        row.total = row.missing_platforms.length ? null : row.known_total;
        return row;
      });
      const complete = data.every((row) => row.total !== null);
      const knownTotal = data.reduce((sum, row) => sum + row.known_total, 0);
      const completeDays = data.filter((row) => row.total !== null).length;
      return {
        platform, start_date: start, end_date: end, data,
        per_platform: selected.map((slug) => {
          const completeDays = data.filter((row) => !row.missing_platforms.includes(slug)).length;
          const complete = completeDays === dates.length;
          return { platform: slug, complete, total: complete ? totals.get(slug) : null, known_total: totals.get(slug), complete_days: completeDays, days: dates.length };
        }),
        summary: { complete, total: complete ? knownTotal : null, known_total: knownTotal, complete_days: completeDays, days: dates.length },
        warnings: complete ? [] : [`Data downloader belum lengkap untuk ${dates.length - completeDays} dari ${dates.length} hari. Data yang gagal dimuat tidak dihitung sebagai nol.`],
      };
    },
  };
}
