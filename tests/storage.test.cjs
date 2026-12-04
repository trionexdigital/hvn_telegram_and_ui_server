const { test } = require('node:test');
const assert = require('node:assert/strict');
const { legacyHash, verifyPassword, hashPassword } = require('../dist/core/auth/passwords');
const { Timestamp, decode, editRecord, encode } = require('../dist/storage/values');
const { prepareImport } = require('../dist/storage/importLegacy');
const { resources } = require('../dist/storage/resources');
const { canRead, canWrite } = require('../dist/storage/web-policy');

test('the legacy verifier matches the upstream scrypt test vector and the native verifier rejects wrong passwords', async () => {
  const signer = Buffer.from('jxspr8Ki0RYycVU8zykbdLGjFQ3McFUH0uiiTvC8pVMXAn210wjLNmdZJzxUECKbm0QsEmYUSDzZvpjeJ9WmXA==', 'base64');
  const salt = Buffer.from('42xEC+ixf3L2lw==', 'base64');
  const actual = await legacyHash('user1password', salt, { signer, separator: Buffer.from('Bw==', 'base64'), rounds: 8, memoryCost: 14 });
  assert.equal(actual.toString('base64'), 'lSrfV15cpx95/sZS2W9c9Kp6i/LVgQNDNC/qzrCnh1SAyZvqmZqAjTdn3aoItz+VHjoZilo78198JAdRuid5lQ==');
  const next = await hashPassword('user1password');
  assert.equal(await verifyPassword('user1password', next), true);
  assert.equal(await verifyPassword('wrongpassword', next), false);
  assert.equal(await verifyPassword('user1password'), false);
});

test('record transformations preserve nested immutable inputs and nanosecond dates', () => {
  const now = new Timestamp(1795953600, 123456789);
  const original = { originalNumberData: { history: [{ id: 'a' }], billDate: now, note: 'Keep other fields' } };
  const result = editRecord(original, {
    'originalNumberData.history': { $op: 'union', values: [{ id: 'a' }, { id: 'b' }] },
    'originalNumberData.billDate': { $op: 'delete' },
    timestamp: { $op: 'now' },
  }, 'update', now);
  assert.equal(result.originalNumberData.billDate, undefined);
  assert.equal(original.originalNumberData.billDate, now);
  assert.deepEqual(result.originalNumberData.history, [{ id: 'a' }, { id: 'b' }]);
  assert.equal(decode(JSON.parse(JSON.stringify(encode(result)))).timestamp.nanoseconds, 123456789);
  assert.throws(() => editRecord({}, { 'payload.__proto__.privileged': true }, 'update', now), /Invalid record field/);
});

test('employee access enforces assignment, immutable ownership and server-only billing fields', () => {
  const actor = { uid: 'one', displayName: 'Employee', role: 'employee' };
  const other = { ...actor, uid: 'two', displayName: 'Someone Else' };
  const number = { mobile: '9999999999', assignedTo: actor.displayName, createdBy: 'admin', srNo: 1 };
  const sale = { mobile: number.mobile, salePrice: 100, originalNumberData: number, postpaidBilling: { version: 1 } };
  assert.equal(canRead(actor, 'numbers', number), true);
  assert.equal(canRead(other, 'numbers', number), false);
  assert.equal(canRead(other, 'sales', sale), false);
  assert.equal(canWrite(actor, 'numbers', 'n', number, { ...number, currentLocation: 'Store' }), true);
  assert.equal(canWrite(actor, 'numbers', 'n', number, { ...number, assignedTo: other.displayName }), false);
  assert.equal(canWrite(actor, 'numbers', 'n', number, { ...number, createdBy: actor.uid }), false);
  assert.equal(canWrite(actor, 'sales', 's', sale, { ...sale, postpaidBilling: { version: 2 } }), false);
  assert.equal(canWrite({ ...actor, role: 'admin' }, 'sales', 's', sale), false);
  const reminder = { assignedTo: [actor.displayName], kind: 'postpaid-bill', status: 'Done' };
  assert.equal(canWrite(actor, 'reminders', 'postpaid-bill-example', reminder, { ...reminder, notes: 'Paid' }), false);
  assert.equal(canWrite({ ...actor, role: 'admin' }, 'users', 'two', other, { ...other, role: 'admin' }), false);
});

test('offline import refuses omitted collections, conflicts and unavailable web credentials', () => {
  const manifest = { collections: Object.fromEntries(Object.keys(resources).map(resource => [resource, []])) };
  manifest.collections.activities.push({ id: 'old-receipt', fields: {
    timestamp: { timestampValue: '2026-11-29T18:30:00.123456789Z' },
    notificationStatus: { stringValue: 'Sent' },
    notificationProgress: { mapValue: { fields: { delivered: { integerValue: '2' } } } },
  } });
  const result = prepareImport(manifest, { users: [] });
  const receipt = result.collections.get('activities').get('old-receipt');
  assert.equal(receipt.timestamp.nanoseconds, 123456789);
  assert.deepEqual(receipt.notificationProgress, { delivered: 2 });
  manifest.collections.users.push({ id: 'uid', fields: {
    uid: { stringValue: 'uid' }, displayName: { stringValue: 'Admin' }, role: { stringValue: 'admin' },
    email: { stringValue: 'admin@example.test' },
  } });
  assert.throws(() => prepareImport(manifest, { users: [{ localId: 'uid', email: 'admin@example.test' }] }), /password hash/);
  delete manifest.collections.reminders;
  assert.throws(() => prepareImport(manifest, { users: [] }), /Missing collection.*reminders/);
});
