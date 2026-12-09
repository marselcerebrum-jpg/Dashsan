// Jenis pelanggan per transaksi: Perdana (pembelian pertama) atau Perpanjangan (customer lama:
// perpanjangan masa aktif atau upgrade). Dipakai kolom "Pelanggan" di Performa Produk.
const LABELS = { new: 'Perdana', renewal: 'Perpanjangan' };

// `product_type` dari Markaz menjadi acuan utama; bila kosong/tidak dikenal, nama produk
// "... (Khusus Perpanjang)" tetap terhitung perpanjangan. Selain itu tidak diklasifikasikan (null).
export function customerType(t) {
  const type = String(t?.product_type ?? '').trim().toLowerCase();
  if (/perpanjang|upgrade|renew/.test(type)) return 'renewal';
  if (/perdana|baru|\bnew\b/.test(type)) return 'new';
  if (/perpanjang/i.test(String(t?.product ?? ''))) return 'renewal';
  return null;
}

export function customerTypeLabel(value) {
  return LABELS[value] || 'Tidak diketahui';
}
