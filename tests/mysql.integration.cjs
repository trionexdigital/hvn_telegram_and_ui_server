const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const mysql = require('mysql2/promise');

const { MYSQL_DB_NAME: database, MYSQL_DB_HOST_IP: host, MYSQL_DB_USER: user,
  MYSQL_DB_PASSWORD: password, MYSQL_DB_PORT: port } = process.env;
if (process.env.NODE_ENV !== 'test' || process.env.HVN_TEST_MYSQL_INSECURE !== '1' ||
    !/^hvn_test_[a-z0-9_]+$/.test(database ?? '') || !['localhost', '127.0.0.1', '::1'].includes(host)) {
  throw new Error('Use a fresh local hvn_test_* database with NODE_ENV=test and HVN_TEST_MYSQL_INSECURE=1.');
}

process.env.TELEGRAM_BOT_TOKEN = 'unused-test-token';
process.env.HVN_WEB_ORIGIN = 'https://hvn.example.test';
process.env.HVN_SESSION_SECRET = 'local-rehearsal-secret-with-32-bytes-minimum';
process.env.HVN_LEGACY_SCRYPT_SIGNER_KEY = 'jxspr8Ki0RYycVU8zykbdLGjFQ3McFUH0uiiTvC8pVMXAn210wjLNmdZJzxUECKbm0QsEmYUSDzZvpjeJ9WmXA==';
process.env.HVN_LEGACY_SCRYPT_SALT_SEPARATOR = 'Bw==';
process.env.HVN_LEGACY_SCRYPT_ROUNDS = '8';
process.env.HVN_LEGACY_SCRYPT_MEM_COST = '14';

const { resources } = require('../dist/storage/resources');
const { mysqlPool, checkSchema } = require('../dist/storage/mysql');
const { db, getRevisions } = require('../dist/storage/records');
const { Timestamp } = require('../dist/storage/values');
const { createServer } = require('../dist/core/server/server');
const { addUser } = require('../dist/features/users/userService');
const { sellWebInventory } = require('../dist/features/sales/webSales');
const { logActivity, withActivity } = require('../dist/features/activities/activityService');
const { changePostpaidPayment } = require('../dist/features/postpaid/billingService');
const { addInventoryNumbers } = require('../dist/features/inventory/inventoryService');

test('numbered MySQL migrations, offline import, sessions, shared writes and billing', async t => {
  const bootstrap = await mysql.createConnection({ host, port: Number(port), database, user, password, multipleStatements: true });
  t.after(async () => { await mysqlPool().end(); await bootstrap.end(); });
  const [tables] = await bootstrap.query('SHOW TABLES');
  assert.equal(tables.length, 0, 'Use a fresh disposable schema.');
  for (let version = 1; version <= 4; version++) {
    const path = join(__dirname, '../migrations', 'migration_' + String(version).padStart(3, '0') + '.sql');
    await bootstrap.query(readFileSync(path, 'utf8'));
  }
  await checkSchema();

  const scratch = mkdtempSync(join(tmpdir(), 'hvn-test-export-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const documents = join(scratch, 'documents.json');
  const credentials = join(scratch, 'accounts.json');
  const str = stringValue => ({ stringValue });
  const collections = Object.fromEntries(Object.keys(resources).map(key => [key, []]));
  collections.users.push({ id: 'old-admin', fields: {
    uid: str('old-admin'), displayName: str('Administrator'), email: str('admin@example.test'), role: str('admin'),
  } });
  collections.activities.push({ id: 'delivered', fields: {
    action: str('Imported fixture'), timestamp: { timestampValue: '2026-01-01T05:22:44.123456789Z' },
    notificationStatus: str('Sent'), notificationProgress: { mapValue: { fields: { master: { integerValue: '1' } } } },
  } });
  writeFileSync(documents, JSON.stringify({ collections }));
  writeFileSync(credentials, JSON.stringify({ users: [{
    localId: 'old-admin', email: 'admin@example.test',
    passwordHash: 'lSrfV15cpx95/sZS2W9c9Kp6i/LVgQNDNC/qzrCnh1SAyZvqmZqAjTdn3aoItz+VHjoZilo78198JAdRuid5lQ==',
    salt: '42xEC+ixf3L2lw==',
  }] }));
  let report;
  for (const mode of ['--dry-run','--apply','--apply','--verify']) {
    const result = spawnSync(process.execPath, ['dist/storage/importLegacy.js', mode, documents, credentials], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    if (report) assert.equal(result.stdout, report);
    report = result.stdout;
  }
  assert.equal((await db.collection('activities').doc('delivered').get()).data().timestamp.nanoseconds, 123456789);

  const server = createServer().listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = (path, body, cookie, origin = process.env.HVN_WEB_ORIGIN) => fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(body === undefined ? {} : { Origin: origin, 'Content-Type': 'application/json' }), ...(cookie ? { Cookie: cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const login = async (email, password) => {
    const response = await call('/api/auth/login', { email, password });
    assert.equal(response.status, 200, await response.clone().text());
    const cookie = response.headers.get('set-cookie');
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);
    return cookie.split(';')[0];
  };
  const admin = await login('admin@example.test','user1password');
  const [hashes] = await bootstrap.query("SELECT algorithm FROM hvn_credentials WHERE user_id = 'old-admin'");
  assert.equal(hashes[0].algorithm, 'scrypt');
  assert.equal((await call('/api/auth/login', { email: 'admin@example.test', password: 'wrong' })).status, 401);
  assert.equal((await call('/api/admin/users', { email: 'employee@example.test', password: 'test-pass', displayName: 'Employee', role: 'employee', telegramUsername: 'Employee_Bot' }, admin)).status, 201);
  const employeeCookie = await login('employee@example.test', 'test-pass');
  const employee = (await (await call('/api/auth/session', undefined, employeeCookie)).json()).user;
  assert.equal(employee.telegramUsername, 'employee_bot');
  assert.equal((await call('/api/admin/update-user', { userId: employee.uid, displayName: 'Employee', telegramUsername: 'employee_bot' }, admin)).status, 204);
  assert.equal((await call('/api/admin/users', {}, employeeCookie)).status, 403);
  assert.equal((await call('/api/auth/activity', {}, employeeCookie, 'https://different.example.test')).status, 403);
  const renewal = await call('/api/auth/activity', {}, employeeCookie);
  assert.equal(renewal.status, 204);
  assert.match(renewal.headers.get('set-cookie'), /hvn_session=/);
  assert.equal((await (await call('/api/auth/session', undefined, employeeCookie)).json()).user.uid, employee.uid);

  const stock = { mobile: '9999999999', sum: 9, srNo: 1, numberType: 'Postpaid', status: 'RTP', rtpDate: null,
    ownershipType: 'Individual', partnerName: '', createdBy: 'old-admin', assignedTo: 'Employee',
    billDate: Timestamp.fromDate(new Date('2026-01-01T00:00:00Z')), history: [] };
  await db.collection('numbers').doc('one').set(stock);
  await db.collection('numbers').doc('other').set({ ...stock, mobile: '8888888888', assignedTo: 'Other' });
  const visible = await (await call('/api/hvn/snapshot?resources=numbers', undefined, employeeCookie)).json();
  assert.deepEqual(visible.records.numbers.map(record => record.id), ['one']);
  const stale = visible.records.numbers[0].revision;
  await db.collection('numbers').doc('one').update({ currentLocation: 'Bot update' });
  const after = await getRevisions();
  assert.notEqual(visible.revisions.numbers, after.numbers);

  const edit = { operationId: randomUUID(), reads: [], ops: [
    { resource: 'numbers', id: 'one', mode: 'update', data: { currentLocation: 'Web update' } },
    { resource: 'activities', id: 'web-audit', mode: 'set', data: { createdBy: employee.uid, source: 'UI',
      action: 'Updated Number Location', description: 'Moved inventory', notificationStatus: 'Pending', employeeName: 'Untrusted', srNo: 2 } },
  ] };
  const staleEdit = { ...edit, operationId: randomUUID(), reads: [{ resource: 'numbers', id: 'one', revision: stale }] };
  assert.equal((await call('/api/hvn/write', staleEdit, employeeCookie)).status, 409);
  const forbidden = { ...edit, operationId: randomUUID(), ops: [{ ...edit.ops[0], id: 'other' }, edit.ops[1]] };
  assert.equal((await call('/api/hvn/write', forbidden, employeeCookie)).status, 403);
  assert.equal((await db.collection('activities').doc('web-audit').get()).exists, false);
  assert.equal((await call('/api/hvn/write', edit, employeeCookie)).status, 204);
  assert.equal((await call('/api/hvn/write', edit, employeeCookie)).status, 204);
  assert.equal((await db.collection('activities').doc('web-audit').get()).data().employeeName, 'Employee');

  const createStock = (id, mobile, actor = 'old-admin') => ({
    resource: 'numbers', id, mode: 'set',
    data: { mobile, srNo: 10, numberType: 'Prepaid', status: 'RTP', ownershipType: 'Individual',
      createdBy: actor, assignedTo: actor === employee.uid ? 'Employee' : 'Administrator' },
  });
  const write = (ops, cookie = admin, operationId = randomUUID()) =>
    call('/api/hvn/write', { operationId, reads: [], ops }, cookie);
  const countStock = async mobile => (await db.collection('numbers').where('mobile', '==', mobile).get()).size;
  const clean = createStock('csv-fresh', '0000000001', employee.uid);
  const duplicate = createStock('csv-duplicate', '8888888888', employee.uid);
  const mixed = await write([clean, duplicate], employeeCookie);
  assert.equal(mixed.status, 409);
  assert.deepEqual((await mixed.json()).duplicateMobiles, ['8888888888']);
  assert.equal(await countStock('0000000001'), 0, 'A duplicate rolls back its entire batch');
  const retryId = randomUUID();
  assert.equal((await write([clean], employeeCookie, retryId)).status, 204);
  assert.equal((await write([clean], employeeCookie, retryId)).status, 204);
  assert.equal(await countStock('0000000001'), 1);
  const batchDuplicate = await write([createStock('csv-a', '0000000002'), createStock('csv-b', '0000000002')]);
  assert.equal(batchDuplicate.status, 409);
  assert.deepEqual((await batchDuplicate.json()).duplicateMobiles, ['0000000002']);
  assert.equal(await countStock('0000000002'), 0);

  const concurrent = await Promise.all([
    write([createStock('csv-admin', '0000000003')]),
    write([createStock('csv-employee', '0000000003', employee.uid)], employeeCookie),
  ]);
  assert.deepEqual(concurrent.map(response => response.status).sort(), [204, 409]);
  assert.equal(await countStock('0000000003'), 1);
  const [webCreation, botCreation] = await Promise.all([
    write([createStock('web-bot-race', '0000000004')]),
    addInventoryNumbers({ ...clean.data, purchaseDate: new Date() }, ['0000000004'], employee.uid, 'Employee'),
  ]);
  assert.equal((webCreation.status === 204 ? 1 : 0) + botCreation.successCount, 1);
  assert.equal(await countStock('0000000004'), 1);

  const booking = { resource: 'prebookings', id: 'booking', mode: 'set',
    data: { mobile: clean.data.mobile, originalNumberData: clean.data, createdBy: employee.uid } };
  assert.equal((await write([booking, { resource: 'numbers', id: clean.id, mode: 'delete' }], employeeCookie)).status, 204);
  assert.equal(await countStock(clean.data.mobile), 0);
  const bookedDuplicate = await write([createStock('csv-booked', clean.data.mobile)], admin);
  assert.equal(bookedDuplicate.status, 409);
  assert.deepEqual((await bookedDuplicate.json()).duplicateMobiles, [clean.data.mobile]);
  assert.equal((await write([clean, { resource: 'prebookings', id: booking.id, mode: 'delete' }], employeeCookie)).status, 204);
  assert.equal(await countStock(clean.data.mobile), 1);

  const location = db.collection('numbers').doc('one');
  const activity = { action: 'Legacy Telegram update', employeeName: 'Employee', createdBy: employee.uid,
    description: 'Activity shares the underlying SQL transaction', source: 'BOT', groupName: 'SIM_LOCATIONS' };
  await assert.rejects(withActivity(async () => {
    await location.update({ currentLocation: 'Rolled back' });
    await logActivity(activity, true);
    throw new Error('rollback test');
  }), /rollback test/);
  assert.equal((await location.get()).data().currentLocation, 'Web update');
  await withActivity(async () => {
    await location.update({ currentLocation: 'Committed with audit' });
    await logActivity(activity, true);
  });
  const logged = (await db.collection('activities').where('action', '==', activity.action).get()).docs;
  assert.equal(logged.length, 1);
  assert.equal(logged[0].data().notificationFormat, 'telegram-activity');
  assert.equal(logged[0].data().notificationStatus, 'Pending');


  assert.equal(await sellWebInventory(employee, 'numbers', ['one'], { soldTo: 'Buyer', salePrice: 100, saleDate: new Date() }), 1);
  const sales = await db.collection('sales').where('postpaidBilling.version','==',1).where('postpaidBilling.completedAt','==',null).get();
  assert.equal(sales.size, 1);
  const saleId = sales.docs[0].id;
  const payment = { actor: employee, saleId, action: 'pay', billNumber: 1, operationId: randomUUID(), expectedRevision: 0, source: 'BOT' };
  const results = await Promise.allSettled([changePostpaidPayment(payment), changePostpaidPayment({ ...payment, source: 'UI', operationId: randomUUID() })]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal((await sales.docs[0].ref.get()).data().postpaidBilling.revision, 1);
  assert.equal((await db.collection('numbers').doc('one').get()).exists, false);

  await bootstrap.execute("UPDATE hvn_sessions SET last_activity = UTC_TIMESTAMP(6) - INTERVAL 11 MINUTE WHERE user_id = ?", [employee.uid]);
  assert.equal((await call('/api/auth/session', undefined, employeeCookie)).status, 401);
  const secondSession = await login('employee@example.test', 'test-pass');
  assert.equal((await call('/api/admin/delete-user', { userId: employee.uid }, admin)).status, 204);
  assert.equal((await call('/api/auth/session', undefined, secondSession)).status, 401);
  assert.equal((await call('/api/auth/logout', {}, admin)).status, 204);
  assert.equal((await call('/api/auth/session', undefined, admin)).status, 401);
});
