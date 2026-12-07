// Antrean request ke API Markaz untuk satu proses server.
// Dokumentasi Markaz: endpoint transaksi/user membaca database operasional → satu request pada satu waktu,
// dan maksimal 60 request/menit per API key. Antrean ini menjalankan request satu per satu dan memberi
// jeda bila sudah `limit` request dimulai dalam 60 detik terakhir (default 50, menyisakan ruang untuk
// instance lain). Catatan: instance Vercel yang berbeda tidak berbagi antrean ini.
export function createMarkazLimiter({ limit = 50, windowMs = 60000, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const starts = [];
  let tail = Promise.resolve();
  let blockedUntil = 0;

  async function slot() {
    for (;;) {
      const t = now();
      while (starts.length && starts[0] <= t - windowMs) starts.shift();
      const wait = Math.max(blockedUntil - t, starts.length >= limit ? starts[0] + windowMs - t : 0);
      if (wait <= 0) break;
      await sleep(wait);
    }
    starts.push(now());
  }

  return {
    // fn dijalankan setelah request sebelumnya selesai dan kuota tersedia.
    run(fn) {
      const result = tail.then(async () => {
        await slot();
        try {
          return await fn();
        } catch (err) {
          // 429 dari Markaz: tahan semua request berikutnya sesuai Retry-After
          if (err?.httpStatus === 429) blockedUntil = Math.max(blockedUntil, now() + (err.retryAfterMs || 60000));
          throw err;
        }
      });
      tail = result.catch(() => {});
      return result;
    },
  };
}
