import test from 'node:test';
import assert from 'node:assert/strict';
import { STATUS_LABELS, isCouponClaim } from '../web/transaction-rules.js';
import { createSalesStore, FIELDS } from '../sales-store.js';
import { buildAllFacts } from '../all-insight.js';
import { buildFacts } from '../agent.js';

const wibToday = () => new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);

test('status labels follow Markaz: 3 Failed, 4 Canceled', () => {
  assert.deepEqual(STATUS_LABELS, ['Pending', 'Success', 'Expired', 'Failed', 'Canceled']);
});

test('coupon claim flag accepts the forms Markaz/JSON may send', () => {
  for (const v of [true, 1, '1', 'true']) assert.equal(isCouponClaim({ is_claim_coupon: v }), true);
  for (const v of [false, 0, '0', null, undefined, '']) assert.equal(isCouponClaim({ is_claim_coupon: v }), false);
  assert.equal(isCouponClaim(null), false);
});

test('stored documents without the coupon field are ignored and refilled', async () => {
  const oldFields = FIELDS.filter((f) => f !== 'is_claim_coupon');
  const files = new Map([['sales/v1/jadiasn/2026-11.json', JSON.stringify({ v: 1, slug: 'jadiasn', month: '2026-11', fields: oldFields, days: { '2026-11-20': { at: 'x', rows: [] } } })]]);
  const storage = {
    read: async (p) => files.get(p) ?? null,
    write: async (p, b) => { files.set(p, b); },
    remove: async (p) => { files.delete(p); },
    list: async (prefix) => [...files.keys()].filter((p) => p.startsWith(prefix)),
  };
  let clock = 0;
  const store = createSalesStore({
    storage, platforms: [{ slug: 'jadiasn' }], today: () => '2026-12-07', now: () => clock, sleep: async (ms) => { clock += ms; }, log: { warn() {} },
    fetchRange: async (slug, start, end) => [{ id: 1, trx_id: `c-${end}`, date: `${end} 08:00:00`, paid_date: `${end} 08:00:00`, status: 1, nominal: 0, is_claim_coupon: true }],
  });
  assert.equal((await store.getDays('jadiasn', '2026-11-20', '2026-11-20')).size, 0, 'dokumen lama tidak dipakai');
  await store.sync({ deadline: 1e9 });
  const doc = JSON.parse(files.get('sales/v1/jadiasn/2026-11.json'));
  assert.deepEqual(doc.fields, FIELDS);
  const day = [...(await store.getDays('jadiasn', '2026-11-01', '2026-11-30')).values()].flat().find((t) => t.is_claim_coupon);
  assert.equal(isCouponClaim(day), true);
});

// Hari ini: 1 sukses berbayar, 1 klaim kupon, 1 Failed, 1 Canceled — semua orang berbeda.
function todayRows(platform) {
  const d = wibToday();
  const base = { platform, closing_date: d, date: `${d} 00:00:01`, product: 'Paket', payment_method: 'QRIS' };
  return [
    { ...base, trx_id: 'a', status: 1, paid_date: `${d} 00:00:01`, nominal: 100000, customer_phone: '0811' },
    { ...base, trx_id: 'b', status: 1, paid_date: `${d} 00:00:01`, nominal: 0, is_claim_coupon: true, customer_phone: '0822', payment_method: 'Coupon Activation' },
    { ...base, trx_id: 'c', status: 3, paid_date: null, nominal: 50000, customer_phone: '0833' },
    { ...base, trx_id: 'd', status: 4, paid_date: null, nominal: 70000, customer_phone: '0844' },
    // klaim kupon membuat orang ini sudah punya produk → bukan calon follow-up
    { ...base, trx_id: 'e', status: 0, paid_date: null, nominal: 90000, customer_phone: '0822' },
  ];
}

test('per-platform facts: coupons excluded from sales, gagal = Failed, batal = Canceled', async () => {
  const deps = { PLATFORMS: [{ slug: 'jadiasn', name: 'JadiASN' }], getTransactions: async (s) => ({ rows: todayRows(s), warnings: [] }) };
  const f = await buildFacts(deps, ['jadiasn']);
  const p = f.per_platform[0];
  assert.deepEqual(
    { checkout: p.hari_ini.checkout, sukses: p.hari_ini.sukses, omzet: p.hari_ini.omzet, gagal: p.hari_ini.gagal, batal: p.hari_ini.batal, pending: p.hari_ini.pending },
    { checkout: 4, sukses: 1, omzet: 100000, gagal: 1, batal: 1, pending: 1 },
  );
  assert.equal(p.klaim_kupon_hari_ini, 1);
  assert.equal(p.calon_pembeli_belum_bayar_hari_ini.jumlah_orang, 2, 'Failed + Canceled; pemilik kupon dikecualikan');
});

test('All facts: users exclude coupon claims and gagal sums only Failed', async () => {
  const deps = { PLATFORMS: [{ slug: 'jadiasn', name: 'JadiASN' }], getTransactions: async (s, a, b, status) => ({ rows: todayRows(s).filter((t) => status === '' || String(t.status) === status), warnings: [] }) };
  const f = await buildAllFacts(deps, {});
  assert.equal(f.total.hari_ini, 100000);
  assert.equal(f.total.user_hari_ini, 1);
  assert.equal(f.total.gagal, 50000);
});
