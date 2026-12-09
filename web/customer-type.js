// Jenis pelanggan per transaksi: Perdana (pembelian pertama) atau Perpanjangan (customer lama:
// perpanjangan masa aktif atau upgrade). Dipakai filter "Pelanggan" di Performa Produk.
export const CUSTOMER_TYPES = [
  { value: 'all', label: 'Semua' },
  { value: 'new', label: 'Perdana' },
  { value: 'renewal', label: 'Perpanjangan' },
];

// `product_type` dari Markaz menjadi acuan utama; bila kosong/tidak dikenal, nama produk
// "... (Khusus Perpanjang)" tetap terhitung perpanjangan. Selain itu tidak diklasifikasikan.
export function customerType(t) {
  const type = String(t?.product_type ?? '').trim().toLowerCase();
  if (/perpanjang|upgrade|renew/.test(type)) return 'renewal';
  if (/perdana|baru|\bnew\b/.test(type)) return 'new';
  if (/perpanjang/i.test(String(t?.product ?? ''))) return 'renewal';
  return null;
}

export function isCustomerTypeValue(value) {
  return CUSTOMER_TYPES.some((type) => type.value === value);
}

export function filterByCustomerType(rows, value) {
  if (!value || value === 'all') return rows;
  return rows.filter((t) => customerType(t) === value);
}

export function customerTypeLabel(value) {
  return CUSTOMER_TYPES.find((type) => type.value === value)?.label || 'Semua';
}
