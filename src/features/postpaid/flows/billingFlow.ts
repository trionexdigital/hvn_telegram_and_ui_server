import type { Query } from '../../../storage/records';
import type TelegramBot from 'node-telegram-bot-api';
import { randomBytes, randomUUID } from 'crypto';
import { db } from '../../../storage/records';
import { env } from '../../../config/env';
import { CommandRouter } from '../../../core/router/commandRouter';
import { getSession, setSession, clearSession, hasLegacySession } from '../../../core/bot/sessionManager';
import type { SaleRecord, User } from '../../../shared/types/data';
import { billingDay, billingProgress } from '../../../shared/utils/postpaidBilling';
import { splitPlainTelegramText } from '../../../shared/utils/telegramMessages';
import { canAccessSale, changePostpaidPayment, telegramBillingActor } from '../billingService';
import { logger } from '../../../core/logger/logger';

type BillingSession = {
  stage: string; token: string; busy: boolean; actor: User; saleId?: string; saleIds?: string[];
  action?: 'pay' | 'undo'; billNumber?: number; expectedRevision?: number; operationId?: string; reason?: string;
};
const key = (userId: number) => `billing:${userId}`;
function release(chatId: number, userId: number, session: BillingSession) {
  const current = getSession(chatId, key(userId));
  if (current?.token === session.token) current.busy = false;
}
const groups = () => [...new Set([env.TG_GROUP_POSTPAID_NUMBERS, env.TG_GROUP_SALES, env.TG_GROUP_WORK_REMINDERS].filter(Boolean))] as string[];

async function prompt(bot: TelegramBot, chatId: number, userId: number, session: BillingSession, text: string, choices: [string, string][] = []) {
  session.token = randomBytes(6).toString('hex');
  setSession(chatId, key(userId), session);
  const parts = splitPlainTelegramText(`${session.actor.displayName}\n\n${text}`);
  for (let i = 0; i < parts.length; i++) await bot.sendMessage(chatId, parts[i], i === parts.length - 1 ? {
    reply_markup: { inline_keyboard: [...choices, ['Cancel / Close', 'cancel']].map(([label, action]) => [{ text: label, callback_data: `postpaid_bill_${session.token}_${action}` }]) }
  } : {});
}

async function showRecord(bot: TelegramBot, chatId: number, userId: number, session: BillingSession) {
  const actor = await telegramBillingActor(session.actor.telegramUsername);
  const snapshot = await db.collection('sales').doc(session.saleId!).get();
  const sale = { ...snapshot.data(), id: snapshot.id } as SaleRecord;
  if (!snapshot.exists || !sale.postpaidBilling || !canAccessSale(actor, sale)) throw new Error('This tracked sale is no longer available to you.');
  session.actor = actor; session.stage = 'VIEW';
  const billing = sale.postpaidBilling;
  const { paidCount, nextBill, completed } = billingProgress(billing);
  const choices: [string, string][] = [];
  if (nextBill && billingDay(nextBill.dueDate) <= billingDay(new Date())) choices.push([`Mark bill ${nextBill.number}/2 paid`, 'pay']);
  if (actor.role === 'admin' && paidCount) choices.push(['Reverse latest payment', 'undo']);
  const history = (sale.originalNumberData.history || []).filter(event => event.action.startsWith('Postpaid '));
  const text = `${sale.mobile} — ${completed ? 'Tracking completed' : 'Sold – Bill Pending'} (${paidCount}/2)\nAccount: ${sale.originalNumberData.accountName || 'N/A'}\nAssigned to: ${sale.originalNumberData.assignedTo}\n` +
    billing.bills.map(bill => `Bill ${bill.number}/2: ${billingDay(bill.dueDate)} (IST) — ${bill.paidAt ? `Paid ${billingDay(bill.paidAt)} by ${bill.paidByName}` : billingDay(bill.dueDate) < billingDay(new Date()) ? 'Overdue – unpaid' : 'Pending'}`).join('\n') +
    (history.length ? '\n\nBilling history:\n' + history.map(event => `${billingDay(event.timestamp)} · ${event.performedBy} · ${event.description}`).join('\n') : '');
  session.expectedRevision = billing.revision;
  session.billNumber = nextBill?.number;
  await prompt(bot, chatId, userId, session, text, choices);
}

export async function startBillingFlow(bot: TelegramBot, chatId: number, sender: TelegramBot.User) {
  if (hasLegacySession(chatId) || getSession(chatId, `parity:${sender.id}`) || getSession(chatId, key(sender.id))) {
    await bot.sendMessage(chatId, 'Finish or cancel your active workflow first.'); return;
  }
  setSession(chatId, key(sender.id), { stage: 'STARTING', busy: true });
  try {
    const actor = await telegramBillingActor(sender.username);
    const session: BillingSession = { stage: 'MOBILE', token: '', busy: true, actor };
    await prompt(bot, chatId, sender.id, session, 'Manage Sold Postpaid Bills\n\nEnter the 10-digit mobile number. Completed tracked sales are also available for admin corrections.');
    release(chatId, sender.id, session);
  } catch (error) { clearSession(chatId, key(sender.id)); throw error; }
}

export function registerBillingFlow(router: CommandRouter) {
  const bot = router.bot;
  router.registerCallback('postpaid_bill_start', async query => {
    if (query.message) await startBillingFlow(bot, query.message.chat.id, query.from);
  }, groups());
  bot.on('message', (message: TelegramBot.Message) => {
    if (!message.from || !message.text || /^(?:\/start|start)$/i.test(message.text.trim())) return;
    const session = getSession(message.chat.id, key(message.from.id)) as BillingSession | undefined;
    if (!session || session.busy) return;
    if (/^\/cancel(?:@\w+)?$/i.test(message.text.trim())) {
      clearSession(message.chat.id, key(message.from.id)); void bot.sendMessage(message.chat.id, 'Billing workflow cancelled.'); return;
    }
    session.busy = true;
    void (async () => {
      const actor = await telegramBillingActor(message.from!.username);
      if (actor.uid !== session.actor.uid) throw new Error('Your registered account changed. Start again.');
      session.actor = actor;
      if (session.stage === 'MOBILE') {
        if (!/^\d{10}$/.test(message.text!.trim())) throw new Error('Enter a 10-digit mobile number.');
        let query: Query = db.collection('sales').where('mobile', '==', message.text!.trim()).where('postpaidBilling.version', '==', 1);
        if (actor.role !== 'admin') query = query.where('originalNumberData.assignedTo', '==', actor.displayName);
        const sales = await query.get();
        if (!sales.docs.length) throw new Error('No tracked sale is available to you for that number.');
        if (sales.docs.length === 1) { session.saleId = sales.docs[0].id; await showRecord(bot, message.chat.id, message.from!.id, session); }
        else {
          session.saleIds = sales.docs.map(doc => doc.id); session.stage = 'SELECT';
          await prompt(bot, message.chat.id, message.from!.id, session, 'Choose the sale:', sales.docs.map((doc, index) => [`${billingDay(doc.data().saleDate)} · ${doc.data().soldTo} · ${doc.id}`, `pick_${index}`]));
        }
      } else if (session.stage === 'REASON') {
        const reason = message.text!.trim();
        if (!reason || reason.length > 500) throw new Error('Enter a reversal reason of 1–500 characters.');
        session.reason = reason; session.stage = 'CONFIRM';
        await prompt(bot, message.chat.id, message.from!.id, session, `Reverse the latest payment?\nReason: ${reason}`, [['Confirm reversal', 'confirm']]);
      } else throw new Error('Use the buttons in your latest billing message.');
    })().catch(error => bot.sendMessage(message.chat.id, `❌ ${error.message}`)).catch(error => logger.error(`Billing flow failed: ${error}`)).finally(() => { release(message.chat.id, message.from!.id, session); });
  });
  router.registerCallback(/^postpaid_bill_[a-f0-9]{12}_/, async query => {
    if (!query.message) return;
    const chatId = query.message.chat.id;
    const session = getSession(chatId, key(query.from.id)) as BillingSession | undefined;
    const match = /^postpaid_bill_([a-f0-9]{12})_(.+)$/.exec(query.data || '');
    if (!session || !match || session.token !== match[1]) { await bot.answerCallbackQuery(query.id, { text: 'This billing prompt expired, was replaced, or belongs to another user.', show_alert: true }); return; }
    if (session.busy) { await bot.answerCallbackQuery(query.id, { text: 'Your previous action is processing.' }); return; }
    if (match[2] === 'cancel') { clearSession(chatId, key(query.from.id)); await bot.sendMessage(chatId, 'Billing workflow closed.'); return; }
    session.busy = true;
    try {
      const actor = await telegramBillingActor(query.from.username);
      if (actor.uid !== session.actor.uid) throw new Error('Your registered account changed. Start again.');
      session.actor = actor;
      const action = match[2];
      if (session.stage === 'SELECT' && action.startsWith('pick_')) {
        session.saleId = session.saleIds?.[Number(action.slice(5))];
        if (!session.saleId) throw new Error('Invalid sale selection.');
        await showRecord(bot, chatId, query.from.id, session);
      } else if (session.stage === 'VIEW' && (action === 'pay' || action === 'undo')) {
        if (action === 'undo' && actor.role !== 'admin') throw new Error('Only administrators can reverse payments.');
        session.action = action; session.operationId = randomUUID(); session.reason = undefined;
        session.stage = action === 'undo' ? 'REASON' : 'CONFIRM';
        await prompt(bot, chatId, query.from.id, session, action === 'undo' ? 'Enter the required reason for reversing the latest payment:' : `Confirm bill ${session.billNumber}/2 is paid?`, action === 'pay' ? [['Confirm payment', 'confirm']] : []);
      } else if (session.stage === 'CONFIRM' && action === 'confirm') {
        const result = await changePostpaidPayment({ actor, saleId: session.saleId!, action: session.action!,
          billNumber: session.action === 'pay' ? session.billNumber : undefined, operationId: session.operationId!,
          expectedRevision: session.expectedRevision!, reason: session.reason, source: 'BOT' });
        await bot.sendMessage(chatId, `Saved: ${result.paidCount}/2 paid${result.completed ? '. Tracking completed.' : '.'}`);
        await showRecord(bot, chatId, query.from.id, session);
      } else throw new Error('This button does not match the current step.');
    } catch (error) { await bot.sendMessage(chatId, `❌ ${error instanceof Error ? error.message : 'Could not update billing.'}`); }
    finally { release(chatId, query.from.id, session); }
  }, groups());
}
