const { test } = require('node:test');
const assert = require('node:assert/strict');
const calls = [];
let verified = true, failure;
const actor = { uid: 'hvn-user', id: 'hvn-user', role: 'employee', displayName: 'Employee' };
class BillingError extends Error { constructor(message, status) { super(message); this.status = status; } }
require.cache[require.resolve('../dist/core/auth/session')] = { exports: { async getSession(req) {
  const cookie = req.headers.cookie;
  calls.push({ cookie });
  if (verified && cookie === '__Host-hvn_session=valid') return { profile: actor };
} } };
require.cache[require.resolve('../dist/core/logger/logger')] = { exports: { logger: { error() {} } } };
require.cache[require.resolve('../dist/features/postpaid/billingService')] = { exports: {
  BillingError, async billingActor(uid) { assert.equal(uid, actor.uid); return actor; },
  async changePostpaidPayment(input) { calls.push(input); if (failure) throw failure; return { revision: 1, paidCount: 1, completed: false }; },
  async cancelSaleWithBilling(...args) { calls.push(args); if (failure) throw failure; }
} };
const router = require('../dist/features/postpaid/billingRoutes').postpaidBillingRouter();
async function request(path, body, token = 'valid') {
  const route = router.stack.find(layer => path.includes('/cancel') ? layer.route.path === '/api/sales/:saleId/cancel' : Array.isArray(layer.route.path)).route;
  let status = 200, output;
  const response = { status(code) { status = code; return this; }, json(data) { output = data; return this; } };
  await route.stack[0].handle({ path, params: { saleId: 'sale', billNumber: '1' }, headers: token ? { cookie: `__Host-hvn_session=${token}` } : { 'x-api-key': 'old-key' }, body }, response);
  return { status, output };
}
test('UI bill endpoints require a valid session cookie and reject API-key-only requests', async () => {
  calls.length = 0; verified = true; failure = undefined;
  assert.equal((await request('/api/postpaid/sale/bills/1/pay', {}, null)).status, 401);
  verified = false;
  assert.equal((await request('/api/postpaid/sale/bills/1/pay', {}, 'expired')).status, 401);
  verified = true;
  const result = await request('/api/postpaid/sale/bills/1/pay', { operationId: 'operation', expectedRevision: 0 });
  assert.equal(result.status, 200); assert.equal(result.output.paidCount, 1);
  assert.ok(calls.some(call => call.cookie === '__Host-hvn_session=valid'));
  assert.ok(calls.some(call => call.actor === actor && call.source === 'UI' && call.billNumber === 1));
});
test('billing routes validate input and preserve authorization, conflict and business-rule error statuses', async () => {
  verified = true; failure = undefined;
  assert.equal((await request('/api/postpaid/sale/bills/1/pay', { operationId: 'x', expectedRevision: -1 })).status, 400);
  for (const status of [403, 404, 409, 422]) {
    failure = new BillingError('Expected failure', status);
    assert.equal((await request('/api/postpaid/sale/bills/1/pay', { operationId: 'x', expectedRevision: 0 })).status, status);
  }
  failure = undefined;
  assert.equal((await request('/api/postpaid/sale/undo-payment', { operationId: 'undo', expectedRevision: 2, reason: 'Mistake' })).status, 200);
  assert.ok(calls.some(call => call.action === 'undo' && call.reason === 'Mistake'));
  assert.equal((await request('/api/sales/sale/cancel', {})).status, 200);
});
