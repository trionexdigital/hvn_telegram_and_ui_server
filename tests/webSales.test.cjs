const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Timestamp } = require('../dist/storage/values');
const { mockRecords } = require('./helpers/records.cjs');
const db = mockRecords();
require.cache[require.resolve('../dist/storage/records')] = { exports: { db } };
const billing = require('../dist/shared/utils/postpaidBilling');
const { sellWebInventory } = require('../dist/features/sales/webSales');
const employee = { id: 'employee', uid: 'employee', displayName: 'Employee', role: 'employee' };
const number = (changes = {}) => ({ mobile: '9559159555', numberType: 'Postpaid', assignedTo: 'Employee', billDate: Timestamp.fromDate(new Date('2026-12-03')), pdBill: 'Yes', sum: 5, history: [], ...changes });
const details = { soldTo: 'Buyer', salePrice: 100, saleDate: new Date() };
function reset() { db.records.clear(); db.commits.length = 0; db.beforeTransaction = null; db.seed('users', 'employee', employee); }

test('UI single and bulk inventory/prebooking sales atomically initialize billing and remove only their source', async () => {
  for (const source of ['numbers', 'prebookings']) for (const count of [1, 2]) {
    reset();
    for (let i = 0; i < count; i++) db.seed(source, 'n-' + i, source === 'numbers' ? number({ mobile: String(9559159555 + i) }) : { originalNumberData: number({ mobile: String(9559159555 + i) }), uploadStatus: 'Done' });
    await sellWebInventory(employee, source, Array.from({ length: count }, (_, i) => 'n-' + i), details);
    assert.equal(db.all(source).length, 0);
    assert.equal(db.all('sales').length, count);
    for (const sale of db.all('sales')) {
      assert.equal(sale.createdBy, 'employee'); assert.equal(sale.postpaidBilling.revision, 0);
      assert.deepEqual(sale.postpaidBilling.bills.map(bill => billing.billingDay(bill.dueDate)), ['2026-12-03', '2027-01-03']);
      assert.equal(sale.originalNumberData.pdBill, 'Yes');
    }
    assert.equal(db.all('activities').length, 1);
    assert.equal(db.all('activities')[0].notificationStatus, 'Pending');
  }
});

test('missing billing dates or unauthorized selections are rejected before any sale commits', async () => {
  reset(); db.seed('numbers', 'one', number()); db.seed('numbers', 'two', number({ billDate: null }));
  await assert.rejects(sellWebInventory(employee, 'numbers', ['one', 'two'], details), /bill date/);
  assert.equal(db.all('sales').length, 0);
  db.seed('numbers', 'two', number({ assignedTo: 'Other' }));
  await assert.rejects(sellWebInventory(employee, 'numbers', ['one', 'two'], details), /assigned/);
  assert.equal(db.all('sales').length, 0);
});

test('transaction rechecks reassignment and two concurrent sales cannot sell a source twice', async () => {
  reset(); db.seed('numbers', 'one', number());
  db.beforeTransaction = () => db.seed('numbers', 'one', number({ assignedTo: 'Other' }));
  await assert.rejects(sellWebInventory(employee, 'numbers', ['one'], details), /assigned/);
  assert.equal(db.all('sales').length, 0);
  db.seed('numbers', 'one', number());
  const results = await Promise.allSettled([sellWebInventory(employee, 'numbers', ['one'], details), sellWebInventory(employee, 'numbers', ['one'], details)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(db.all('sales').length, 1);
});

test('large bulk sales use bounded chunks and report saved progress on a later failure', async () => {
  reset();
  for (let i = 0; i < 45; i++) db.seed('numbers', 'n-' + i, number({ mobile: String(9000000000 + i) }));
  let chunks = 0;
  const original = db.runTransaction;
  db.runTransaction = execute => {
    if (++chunks === 2) return Promise.reject(new Error('Injected later failure'));
    return original(execute);
  };
  try {
    await assert.rejects(sellWebInventory(employee, 'numbers', Array.from({ length: 45 }, (_, i) => 'n-' + i), details), /40\/45 numbers saved/);
    assert.equal(db.all('sales').length, 40); assert.equal(db.all('numbers').length, 5);
    assert.ok(db.commits.every(commit => commit.length <= 81));
  } finally { db.runTransaction = original; }
});

test('prepaid and COCP sales do not acquire postpaid tracking', async () => {
  reset();
  db.seed('numbers', 'prepaid', number({ numberType: 'Prepaid', billDate: null }));
  db.seed('numbers', 'cocp', number({ numberType: 'COCP', billDate: null }));
  await sellWebInventory(employee, 'numbers', ['prepaid', 'cocp'], details);
  assert.ok(db.all('sales').every(sale => !sale.postpaidBilling));
});
