// Request transaksi ke API Markaz dengan satu kali retry untuk gangguan sementara.
const DAY_MS = 86400000;
const transient = (status) => status === 429 || status >= 500;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function retryAfter(res) {
  const seconds = Number(res.headers?.get?.('retry-after'));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 120) * 1000 : 1000;
}

export async function requestTransactions({ baseUrl, apiKey, authMode, platform, start, end, status = '', timeoutMs = 60000, fetchImpl = fetch, retryDelay = wait }) {
  const url = new URL(`${baseUrl}/api/transaction`);
  url.searchParams.set('platform', platform);
  if (start === end) url.searchParams.set('date', start);
  else {
    url.searchParams.set('start_date', start);
    url.searchParams.set('end_date', end);
  }
  if (status !== '') url.searchParams.set('status', status);
  const headers = { Accept: 'application/json' };
  if (authMode.query) url.searchParams.set(authMode.query, apiKey);
  else headers[authMode.header] = apiKey;

  for (let attempt = 0; ; attempt++) {
    const retry = attempt === 0;
    let res;
    try {
      res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      // Koneksi putus cepat dicoba ulang; timeout tidak diulang agar fungsi Vercel tidak kehabisan waktu.
      if (retry && err?.name !== 'TimeoutError' && err?.name !== 'AbortError') { await retryDelay(300); continue; }
      throw err;
    }
    let body;
    try {
      body = await res.json();
    } catch {
      if (retry && transient(res.status)) { await retryDelay(300); continue; }
      throw Object.assign(new Error(`Respons API bukan JSON (HTTP ${res.status})`), { code: 502, httpStatus: res.status });
    }
    if (!res.ok || body?.status === false) {
      const unauthorized = res.status === 401 || res.status === 403 || /api key/i.test(body?.message || '');
      // 429: Markaz membatasi 60 request/menit per API key; tunggu sesuai Retry-After (maks 5 detik di sini).
      const retryAfterMs = res.status === 429 ? retryAfter(res) : 0;
      if (retry && !unauthorized && transient(res.status) && retryAfterMs <= 5000) { await retryDelay(retryAfterMs || 300); continue; }
      throw Object.assign(new Error(body?.message || `API error HTTP ${res.status}`), {
        code: unauthorized ? 401 : 502,
        httpStatus: res.status,
        ...(retryAfterMs ? { retryAfterMs } : {}),
      });
    }
    return Array.isArray(body.data) ? body.data : [];
  }
}

// Lama sebuah hari yang tetap error ditandai "rusak" sebelum dicoba lagi. Tanggal baru dicoba lagi cepat
// supaya gangguan singkat Markaz tidak tertahan di dashboard; tanggal lama lebih lama agar hari yang
// memang rusak di sisi Markaz tidak dipecah ulang di setiap muat.
export function badDayTtlMs(date, today) {
  const ageDays = (Date.parse(today) - Date.parse(date)) / DAY_MS;
  return ageDays <= 7 ? 2 * 60 * 1000 : 10 * 60 * 1000;
}
