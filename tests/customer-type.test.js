import test from 'node:test';
import assert from 'node:assert/strict';
import { customerType, customerTypeLabel } from '../web/customer-type.js';

test('product_type decides new vs renewal, upgrade counts as renewal', () => {
  assert.equal(customerType({ product_type: 'Perdana' }), 'new');
  assert.equal(customerType({ product_type: ' perdana ' }), 'new');
  assert.equal(customerType({ product_type: 'Perpanjangan' }), 'renewal');
  assert.equal(customerType({ product_type: 'PERPANJANG' }), 'renewal');
  assert.equal(customerType({ product_type: 'Upgrade' }), 'renewal');
  assert.equal(customerType({ product_type: 'Renewal' }), 'renewal');
});

test('empty product_type falls back to the product name, otherwise stays unclassified', () => {
  assert.equal(customerType({ product_type: '', product: 'Paket SKD - Masa Aktif 1 Tahun (Khusus Perpanjang)' }), 'renewal');
  assert.equal(customerType({ product_type: null, product: 'Paket SKD 1 Tahun' }), null);
  assert.equal(customerType({}), null);
  assert.equal(customerType({ product_type: 'Perdana', product: 'Paket (Khusus Perpanjang)' }), 'new');
});

test('labels shown in the Pelanggan column', () => {
  assert.equal(customerTypeLabel('new'), 'Perdana');
  assert.equal(customerTypeLabel('renewal'), 'Perpanjangan');
  assert.equal(customerTypeLabel(null), 'Tidak diketahui');
});
