const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { Timestamp } = require('../dist/storage/values');
const { mockRecords } = require('./helpers/records.cjs');
const db = mockRecords();
const sessions = require('../dist/core/bot/sessionManager');
const helper = require('../dist/shared/utils/postpaidBilling');
const senders = [{ id: 101, username: 'first' }, { id: 102, username: 'second' }];
let denied, pendingSave, saves, messages, answers, callbacks, listener;
const actor = username => ({ uid: username, id: username, displayName: username, role: username === 'first' ? 'admin' : 'employee', telegramUsername: username });
require.cache[require.resolve('../dist/storage/records')] = { exports: { db } };
require.cache[require.resolve('../dist/config/env')] = { exports: { env: { TG_GROUP_POSTPAID_NUMBERS: '-10', TG_GROUP_SALES: '-20', TG_GROUP_WORK_REMINDERS: '-30' } } };
require.cache[require.resolve('../dist/core/logger/logger')] = { exports: { logger: { error() {}, info() {} } } };
require.cache[require.resolve('../dist/features/postpaid/billingService')] = { exports: {
  async telegramBillingActor(username) { if (denied) throw new Error('Unregistered'); return actor(username); },
  canAccessSale(profile) { return profile.role === 'admin' || profile.displayName === 'second'; },
  async changePostpaidPayment(input) { saves.push(input); if (pendingSave) await pendingSave; return { paidCount: 1, completed: false }; }
} };
const { registerBillingFlow } = require('../dist/features/postpaid/flows/billingFlow');
function reset() {
  db.records.clear(); saves = []; messages = []; answers = []; callbacks = []; denied = false; pendingSave = null;
  const billing = helper.initializePostpaidBilling(new Date('2020-01-03'), Timestamp.fromDate);
  db.seed('sales', 'sale', { mobile: '9559159555', soldTo: 'Buyer', saleDate: Timestamp.now(), originalNumberData: { assignedTo: 'second', history: [] }, postpaidBilling: billing });
  const bot = {
    on(event, callback) { if (event === 'message') listener = callback; },
    async sendMessage(chatId, text, options) { messages.push({ chatId, text, options }); },
    async answerCallbackQuery(id, options) { answers.push(options); }
  };
  registerBillingFlow({ bot, registerCallback(data, handle, groups) { callbacks.push({ data, handle, groups }); } });
}
const tick = () => new Promise(resolve => setImmediate(resolve));
async function text(value, sender = senders[0], chatId = -10) { listener({ chat: { id: chatId }, from: sender, text: value }); await tick(); await tick(); }
async function click(data, sender = senders[0], chatId = -10) {
  const callback = callbacks.find(item => typeof item.data === 'string' ? item.data === data : item.data.test(data));
  if (!callback.groups.includes(String(chatId))) return;
  await callback.handle({ id: 'callback', data, from: sender, message: { chat: { id: chatId } } });
}
const button = action => messages.at(-1).options.reply_markup.inline_keyboard.flat().find(item => item.callback_data.endsWith('_' + action)).callback_data;
afterEach(() => { for (const chat of [-10, -20]) for (const sender of senders) sessions.clearSession(chat, `billing:${sender.id}`); sessions.clearSession(-10, 'legacy'); });

test('billing preview uses registered identity, sequential confirmation and a stable operation ID', async () => {
  reset(); await click('postpaid_bill_start'); await text('9559159555'); await click(button('pay'));
  const confirmation = button('confirm'); await click(confirmation);
  assert.equal(saves.length, 1); assert.equal(saves[0].actor.uid, 'first'); assert.equal(saves[0].billNumber, 1);
  assert.ok(saves[0].operationId); await click(confirmation); assert.equal(saves.length, 1);
  assert.match(answers.at(-1).text, /expired/);
});
test('billing sessions isolate users and chats, expire stale buttons and support cancellation', async () => {
  reset(); await click('postpaid_bill_start'); await text('9559159555');
  const pay = button('pay'); await click(pay, senders[1]); assert.match(answers.at(-1).text, /another user/);
  await click(pay, senders[0], -20); assert.match(answers.at(-1).text, /expired/);
  await text('/cancel'); await click(pay); assert.equal(saves.length, 0); assert.match(answers.at(-1).text, /expired/);
});
test('billing save lock rejects double clicks and permissions are rechecked before confirmation', async () => {
  reset(); await click('postpaid_bill_start'); await text('9559159555'); await click(button('pay'));
  const confirm = button('confirm'); denied = true; await click(confirm); assert.equal(saves.length, 0);
  denied = false; let release; pendingSave = new Promise(resolve => { release = resolve; });
  const saving = click(confirm); await tick(); await click(confirm); assert.equal(saves.length, 1);
  assert.match(answers.at(-1).text, /processing/); release(); await saving;
});
test('billing workflows refuse overlapping legacy sessions and callbacks are restricted to feature groups', async () => {
  reset(); sessions.setSession(-10, 'legacy', { stage: 'ACTIVE' }); await click('postpaid_bill_start');
  assert.equal(sessions.getSession(-10, 'billing:101'), undefined);
  sessions.clearSession(-10, 'legacy'); await click('postpaid_bill_start', senders[0], -99);
  assert.equal(sessions.getSession(-99, 'billing:101'), undefined);
  assert.deepEqual(callbacks[0].groups, ['-10', '-20', '-30']);
});
