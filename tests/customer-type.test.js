import test from 'node:test';
import assert from 'node:assert/strict';
import { customerType, filterByCustomerType, isCustomerTypeValue, customerTypeLabel } from '../web/customer-type.js';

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

test('filter keeps all rows for "all" and only matching rows otherwise', () => {
  const rows = [
    { id: 1, product_type: 'Perdana' },
    { id: 2, product_type: 'Perpanjangan' },
    { id: 3, product_type: 'Upgrade' },
    { id: 4, product_type: '' },
  ];
  assert.equal(filterByCustomerType(rows, 'all'), rows);
  assert.deepEqual(filterByCustomerType(rows, 'new').map((t) => t.id), [1]);
  assert.deepEqual(filterByCustomerType(rows, 'renewal').map((t) => t.id), [2, 3]);
});

test('stored preference is validated', () => {
  assert.ok(isCustomerTypeValue('renewal'));
  assert.ok(!isCustomerTypeValue('vip'));
  assert.equal(customerTypeLabel('new'), 'Perdana');
  assert.equal(customerTypeLabel('x'), 'Semua');
});
