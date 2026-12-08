// Aturan transaksi Markaz yang dipakai bersama dashboard (browser) dan server/Agent Tele.

// Kode status Markaz (dokumentasi IT, Des 2026). Label 3/4 sempat tertukar sebelum November 2026;
// API sekarang mengirim status_message sesuai daftar ini untuk data lama maupun baru.
// 4 Canceled = checkout dibatalkan/digantikan checkout baru, bukan pembayaran yang gagal.
export const STATUS_LABELS = ['Pending', 'Success', 'Expired', 'Failed', 'Canceled'];
export const STATUS_FAILED = 3;
export const STATUS_CANCELED = 4;

// Klaim kupon/aktivasi (is_claim_coupon) tercatat Success dengan nominal 0. Markaz tidak menghitungnya
// sebagai transaksi berbayar, jadi tidak dihitung sebagai penjualan, checkout, maupun pembeli.
// Orangnya tetap dianggap sudah mendapatkan produk sehingga dikeluarkan dari daftar follow-up.
export function isCouponClaim(t) {
  const v = t?.is_claim_coupon;
  return v === true || v === 1 || v === '1' || v === 'true';
}
