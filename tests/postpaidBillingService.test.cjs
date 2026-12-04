const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Timestamp } = require('../dist/storage/values');
const { mockRecords } = require('./helpers/records.cjs');
const db = mockRecords();
require.cache[require.resolve('../dist/storage/records')] = { exports: { db } };
require.cache[require.resolve('../dist/core/logger/logger')] = { exports: { logger: { info() {}, warn() {}, error() {} } } };
const service = require('../dist/features/postpaid/billingService');
const helpers = require('../dist/shared/utils/postpaidBilling');
const inventory = require('../dist/features/inventory/inventoryService');
const employee = { uid: 'employee', id: 'employee', displayName: 'Employee', role: 'employee', telegramUsername: 'employee' };
const admin = { uid: 'admin', id: 'admin', displayName: 'Admin', role: 'admin', telegramUsername: 'admin' };
const timestamp = value => Timestamp.fromDate(new Date(value));
const number = (changes = {}) => ({ mobile: '9559159555', numberType: 'Postpaid', assignedTo: 'Employee', billDate: timestamp('2020-01-03'), pdBill: 'Yes', accountName: 'Account', sum: 5, uploadStatus: 'Pending', history: [], ...changes });
function reset() {
  db.records.clear(); db.commits.length = 0; db.failAt = 0; db.beforeTransaction = null;
  db.seed('users', employee.id, employee); db.seed('users', admin.id, admin);
  const originalNumberData = number();
  db.seed('sales', 'sale', { mobile: originalNumberData.mobile, saleDate: timestamp('2020-01-01'), originalNumberData, postpaidBilling: helpers.initializePostpaidBilling(originalNumberData.billDate, Timestamp.fromDate) });
}
const pay = (billNumber = 1, expectedRevision = 0, operationId = 'operation', actor = employee) => service.changePostpaidPayment({ actor, saleId: 'sale', action: 'pay', billNumber, expectedRevision, operationId, source: 'BOT' });
const undo = (expectedRevision, operationId = 'undo', actor = admin) => service.changePostpaidPayment({ actor, saleId: 'sale', action: 'undo', expectedRevision, operationId, reason: 'Wrong confirmation', source: 'UI' });

test('payment, reminders, audit and notification commit atomically; retries do not duplicate events', async () => {
  reset(); await service.synchronizePostpaidSale('sale', ['Admin']);
  assert.equal(db.read('reminders', helpers.billReminderId('sale', 1)).status, 'Pending');
  const result = await pay();
  assert.deepEqual(result, { revision: 1, paidCount: 1, completed: false });
  assert.equal(db.read('reminders', helpers.billReminderId('sale', 1)).status, 'Done');
  assert.equal(db.read('reminders', helpers.billReminderId('sale', 2)).status, 'Pending');
  const before = db.read('sales', 'sale');
  assert.deepEqual(await pay(), result);
  assert.equal(db.read('sales', 'sale').originalNumberData.history.length, 1);
  assert.equal(before.originalNumberData.pdBill, 'Yes');
  assert.ok(db.all('activities').some(event => event.billingResult && event.notificationStatus === 'Pending'));
  await assert.rejects(pay(1, 0, 'operation', admin), /different request/);
});

test('concurrent UI and Telegram confirmations count a payment once and reject stale revisions', async () => {
  reset();
  const results = await Promise.allSettled([pay(1, 0, 'ui'), pay(1, 0, 'telegram')]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(db.read('sales', 'sale').postpaidBilling.revision, 1);
  assert.equal(db.read('sales', 'sale').originalNumberData.history.length, 1);
});

test('second payment completes tracking and reversal reopens it, retaining all audit events', async () => {
  reset(); await pay(); await pay(2, 1, 'second');
  assert.equal(helpers.billingProgress(db.read('sales', 'sale').postpaidBilling).completed, true);
  assert.equal(db.read('reminders', helpers.billReminderId('sale', 2)).status, 'Done');
  await undo(2);
  const sale = db.read('sales', 'sale');
  assert.equal(sale.postpaidBilling.completedAt, null);
  assert.equal(helpers.billingProgress(sale.postpaidBilling).paidCount, 1);
  assert.equal(sale.originalNumberData.history.length, 3);
  assert.equal(db.read('reminders', helpers.billReminderId('sale', 2)).status, 'Pending');
  await undo(3, 'undo-first');
  assert.equal(helpers.billingProgress(db.read('sales', 'sale').postpaidBilling).paidCount, 0);
});

test('permissions are reread inside transactions and unsupported, unlinked and duplicate identities fail closed', async () => {
  reset(); await assert.rejects(service.telegramBillingActor(), /username/);
  db.seed('users', 'duplicate', { ...employee, id: 'duplicate' });
  await assert.rejects(service.telegramBillingActor('employee'), /exactly one/);
  db.records.delete('users/duplicate');
  db.seed('users', 'employee', { ...employee, role: 'disabled' });
  await assert.rejects(pay(), /permissions/);
  db.seed('users', 'employee', { ...employee, displayName: 'Other' });
  await assert.rejects(pay(), /cannot change/);
  db.seed('users', 'employee', employee);
  await pay(); await assert.rejects(undo(1, 'not-admin', employee), /cannot change/);
  await assert.rejects(service.changePostpaidPayment({ actor: admin, saleId: 'sale', action: 'undo', expectedRevision: 1, operationId: 'missing-reason', source: 'UI' }), /reason/);
});

test('early, out-of-order, untracked and failed transactions leave no partial changes', async () => {
  reset(); await assert.rejects(pay(2), /earliest/);
  let sale = db.read('sales', 'sale'); sale.postpaidBilling = helpers.initializePostpaidBilling(timestamp('2099-01-03'), Timestamp.fromDate); db.seed('sales', 'sale', sale);
  await assert.rejects(pay(), /on or after/);
  sale.postpaidBilling = undefined; delete sale.postpaidBilling; db.seed('sales', 'sale', sale);
  await assert.rejects(pay(), /no postpaid/);
  reset(); db.failAt = db.commits.length + 1; // Use an explicit hook below because transaction count persists.
  db.beforeTransaction = () => { throw new Error('Injected failure'); };
  await assert.rejects(pay(), /Injected/);
  assert.equal(db.read('sales', 'sale').postpaidBilling.revision, 0);
  assert.equal(db.all('activities').length, 0);
});

test('daily summaries deduplicate across restarts, wait until 7 IST and suppress stale paid/cancelled notifications', async () => {
  reset(); const reminder = { kind: 'postpaid-bill', saleId: 'sale' };
  await service.queueDailyPostpaidSummary([reminder], new Date('2026-11-09T06:59:00+05:30'));
  assert.equal(db.all('activities').length, 0);
  await service.queueDailyPostpaidSummary([reminder], new Date('2026-11-09T07:00:00+05:30'));
  await service.queueDailyPostpaidSummary([reminder], new Date('2026-11-09T12:00:00+05:30'));
  assert.equal(db.all('activities').length, 1);
  await service.queueDailyPostpaidSummary([reminder], new Date('2026-11-10T07:00:00+05:30'));
  assert.equal(db.all('activities').length, 2);
  await service.synchronizePostpaidSale('sale', ['Admin']);
  const due = db.all('activities').find(event => event.billingNotificationKind === 'due');
  assert.match(await service.currentBillingNotification(due), /bill 1/);
  await pay(); assert.equal(await service.currentBillingNotification(due), null);
  await pay(2, 1, 'second');
  assert.equal(await service.currentBillingNotification(db.all('activities').find(event => event.billingNotificationKind === 'daily')), null);
});

test('cancellation resolves reminders and preserves billing history in restored inventory; concurrent payment cannot revive sale', async () => {
  reset(); await pay();
  await service.cancelSaleWithBilling(employee, 'sale', 'UI');
  assert.equal(db.read('sales', 'sale'), undefined);
  const restored = db.all('numbers')[0];
  assert.equal(restored.assignedTo, 'Unassigned');
  assert.equal(restored.originalNumberData, undefined);
  assert.equal(restored.postpaidBilling, undefined);
  assert.equal(restored.history.length, 2);
  assert.equal(db.read('reminders', helpers.billReminderId('sale', 2)).status, 'Done');
  await assert.rejects(pay(2, 1, 'after-cancel'), /cancelled/);
});

test('server monitor skips historical sales and recreates due reminders without duplicate due activities', async () => {
  reset(); db.seed('sales', 'historical', { originalNumberData: number() });
  await service.syncPostpaidReminders(); await service.syncPostpaidReminders();
  assert.equal(db.all('reminders').length, 1);
  assert.equal(db.all('activities').filter(event => event.billingNotificationKind === 'due').length, 1);
  db.records.delete('reminders/' + helpers.billReminderId('sale', 1));
  await service.syncPostpaidReminders();
  assert.equal(db.all('reminders').length, 1);
  assert.equal(db.all('activities').filter(event => event.billingNotificationKind === 'due').length, 1);
});

test('Telegram sale uses the registered user ID and initializes billing only for postpaid stock', async () => {
  reset(); db.records.delete('sales/sale'); db.seed('numbers', 'postpaid', number()); db.seed('numbers', 'prepaid', number({ mobile: '9000000000', numberType: 'Prepaid', billDate: null }));
  await inventory.markAsSoldBatch(['9559159555', '9000000000'], { soldTo: 'Buyer', salePrice: 100, saleDate: new Date() }, employee);
  assert.equal(db.all('numbers').length, 0);
  const sales = db.all('sales'); assert.equal(sales.length, 2);
  assert.ok(sales.every(sale => sale.createdBy === employee.uid));
  assert.equal(sales.filter(sale => sale.postpaidBilling).length, 1);
  assert.equal(sales.find(sale => sale.postpaidBilling).originalNumberData.pdBill, 'Yes');
});

test('Telegram bulk sale validates every bill date before writing and rechecks source assignment', async () => {
  reset(); db.seed('numbers', 'one', number()); db.seed('numbers', 'two', number({ mobile: '9000000000', billDate: null }));
  const details = { soldTo: 'Buyer', salePrice: 100, saleDate: new Date() };
  await assert.rejects(inventory.markAsSoldBatch(['9559159555', '9000000000'], details, employee), /bill date/);
  assert.equal(db.all('numbers').length, 2);
  db.beforeTransaction = () => db.seed('numbers', 'one', number({ assignedTo: 'Other' }));
  await assert.rejects(inventory.markAsSoldBatch(['9559159555'], details, employee), /no longer/);
  assert.equal(db.read('numbers', 'one').assignedTo, 'Other');
});

test('Telegram bulk sale reports committed progress after a later chunk failure', async () => {
  reset(); db.records.delete('sales/sale');
  const mobiles = Array.from({ length: 45 }, (_, index) => String(9000000000 + index));
  mobiles.forEach((mobile, index) => db.seed('numbers', 'n-' + index, number({ mobile })));
  const original = db.runTransaction; let chunks = 0;
  db.runTransaction = execute => ++chunks === 2 ? Promise.reject(new Error('Later chunk failed')) : original(execute);
  try {
    await assert.rejects(inventory.markAsSoldBatch(mobiles, { soldTo: 'Buyer', salePrice: 100, saleDate: new Date() }, employee), /40\/45 saved/);
    assert.equal(db.all('sales').length, 40); assert.equal(db.all('numbers').length, 5);
  } finally { db.runTransaction = original; }
});

test('resale starts fresh tracking while retaining the previous billing audit trail', async () => {
  reset(); await pay(); await service.cancelSaleWithBilling(employee, 'sale', 'UI');
  await inventory.markAsSoldBatch(['9559159555'], { soldTo: 'New buyer', salePrice: 200, saleDate: new Date() }, admin);
  const sale = db.all('sales')[0];
  assert.equal(sale.postpaidBilling.revision, 0);
  assert.equal(helpers.billingProgress(sale.postpaidBilling).paidCount, 0);
  assert.ok(sale.originalNumberData.history.some(event => event.action === 'Postpaid Bill Paid'));
});

test('large daily summaries use bounded documents, retain eligible sale IDs and queue only once', async () => {
  reset(); const reminders = [];
  for (let index = 0; index < 405; index++) {
    const saleId = 'daily-' + String(index).padStart(3, '0');
    db.seed('sales', saleId, db.read('sales', 'sale'));
    reminders.push({ kind: 'postpaid-bill', saleId });
  }
  await service.queueDailyPostpaidSummary(reminders, new Date('2026-11-09T07:00:00+05:30'));
  const queued = db.all('activities');
  assert.equal(queued.length, 3);
  assert.equal(queued.reduce((sum, event) => sum + event.billingSaleIds.length, 0), 405);
  assert.ok(queued.every(event => event.billingSaleIds.length <= 200));
  await service.queueDailyPostpaidSummary(reminders, new Date('2026-11-09T08:00:00+05:30'));
  assert.equal(db.all('activities').length, 3);
});
