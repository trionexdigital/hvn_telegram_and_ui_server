import type { DocumentData, DocumentSnapshot, Transaction } from '../../storage/records';
import { FieldValue, Timestamp } from '../../storage/values';
import { db } from '../../storage/records';
import type { SaleRecord, User } from '../../shared/types/data';
import { billReminderId, billingDay, billingProgress, changeBillPayment, validatePostpaidBilling } from '../../shared/utils/postpaidBilling';
import { logger } from '../../core/logger/logger';

export class BillingError extends Error {
  constructor(message: string, public status = 422) { super(message); }
}

export function canAccessSale(actor: User, sale: SaleRecord) {
  return actor.role === 'admin' || actor.role === 'employee' && sale.originalNumberData.assignedTo === actor.displayName;
}

export async function billingActor(uid: string): Promise<User> {
  const profile = await db.collection('users').doc(uid).get();
  const actor = { ...profile.data(), id: profile.id } as User;
  if (!profile.exists || actor.disabled || actor.uid !== uid || !actor.displayName || !['admin', 'employee'].includes(actor.role)) {
    throw new BillingError('A complete registered profile is required.', 403);
  }
  return actor;
}

export async function telegramBillingActor(username?: string): Promise<User> {
  if (!username) throw new BillingError('Set and link your Telegram username first.', 403);
  const profiles = await db.collection('users').where('telegramUsername', '==', username.replace(/^@/, '')).get();
  if (profiles.docs.length !== 1) throw new BillingError('Your Telegram username must identify exactly one registered profile.', 403);
  return billingActor(profiles.docs[0].id);
}

export async function billingAdmins() {
  const users = await db.collection('users').where('role', '==', 'admin').get();
  return [...new Set(users.docs.map(doc => doc.data().displayName).filter(Boolean))] as string[];
}

export function billReminderData(sale: SaleRecord, admins: string[], now = new Date()) {
  const billing = sale.postpaidBilling;
  if (!billing) return null;
  validatePostpaidBilling(billing);
  const { nextBill, paidCount } = billingProgress(billing);
  if (!nextBill || billingDay(nextBill.dueDate) > billingDay(now)) return null;
  const employee = sale.originalNumberData.assignedTo;
  const assignedTo = [...new Set([...admins, ...(employee && employee !== 'Unassigned' ? [employee] : [])])];
  if (!assignedTo.length) return null;
  return {
    kind: 'postpaid-bill', saleId: sale.id, billNumber: nextBill.number,
    taskId: billReminderId(sale.id, nextBill.number),
    taskName: `Postpaid bill ${nextBill.number}/2 pending: ${sale.mobile} (${paidCount}/2 paid)`,
    mobile: sale.mobile, accountName: sale.originalNumberData.accountName?.trim() || 'N/A',
    assignedTo, dueDate: nextBill.dueDate, status: 'Pending'
  };
}

// Call only after all transaction reads. Never dismiss an unpaid bill through a generic task action.
export function writeBillReminders(transaction: Transaction, sale: SaleRecord,
  existing: DocumentSnapshot[], admins: string[], now = new Date()) {
  const desired = billReminderData(sale, admins, now);
  for (let index = 0; index < 2; index++) {
    const snapshot = existing[index];
    const current = snapshot.data();
    if (desired?.billNumber === index + 1) {
      const changed = !current || current.status !== 'Pending' || current.taskName !== desired.taskName ||
        current.accountName !== desired.accountName || JSON.stringify(current.assignedTo) !== JSON.stringify(desired.assignedTo);
      if (changed) transaction.set(snapshot.ref, {
        ...desired, srNo: current?.srNo || Date.now(), createdBy: 'system',
        completionDate: FieldValue.delete(), notes: FieldValue.delete()
      }, { merge: true });
    } else if (current?.status === 'Pending') {
      transaction.update(snapshot.ref, { status: 'Done', completionDate: Timestamp.fromDate(now) });
    }
  }
}

export async function changePostpaidPayment(input: {
  actor: User; saleId: string; action: 'pay' | 'undo'; billNumber?: number;
  operationId: string; expectedRevision: number; reason?: string; source: 'UI' | 'BOT';
}) {
  if (!/^[a-zA-Z0-9-]{1,80}$/.test(input.operationId) || !Number.isInteger(input.expectedRevision) || input.expectedRevision < 0 ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(input.saleId)) throw new BillingError('Invalid billing request.');
  const reason = input.reason?.trim();
  if (input.action === 'undo' && (!reason || reason.length > 500)) throw new BillingError('Enter a reversal reason of 1–500 characters.');
  const admins = await billingAdmins();
  const saleRef = db.collection('sales').doc(input.saleId);
  const receiptRef = db.collection('activities').doc(`postpaid-operation-${input.saleId}-${input.operationId}`);
  return db.runTransaction(async transaction => {
    const [profile, snapshot, receipt, firstReminder, secondReminder] = await Promise.all([
      transaction.get(db.collection('users').doc(input.actor.id)), transaction.get(saleRef), transaction.get(receiptRef),
      transaction.get(db.collection('reminders').doc(billReminderId(input.saleId, 1))),
      transaction.get(db.collection('reminders').doc(billReminderId(input.saleId, 2)))
    ]);
    const actor = { ...profile.data(), id: profile.id } as User;
    if (!profile.exists || actor.disabled || actor.uid !== input.actor.uid || !actor.displayName || !['admin', 'employee'].includes(actor.role) ||
      (input.source === 'BOT' && actor.telegramUsername !== input.actor.telegramUsername)) throw new BillingError('Your permissions changed. Start again.', 403);
    if (!snapshot.exists) throw new BillingError('This sale was cancelled or no longer exists.', 404);
    const sale = { ...snapshot.data(), id: snapshot.id } as SaleRecord;
    if (!canAccessSale(actor, sale) || input.action === 'undo' && actor.role !== 'admin') throw new BillingError('You cannot change this bill.', 403);
    if (receipt.exists) {
      const saved = receipt.data()!;
      if (saved.createdBy !== actor.uid || saved.billingAction !== input.action || saved.billNumber !== (input.billNumber || null) ||
        saved.billingReason !== (reason || null) || saved.expectedRevision !== input.expectedRevision) throw new BillingError('Operation ID already used for a different request.', 409);
      return saved.billingResult as { revision: number; paidCount: number; completed: boolean };
    }
    if (sale.originalNumberData.numberType !== 'Postpaid' || !sale.postpaidBilling) throw new BillingError('This sale has no postpaid billing tracking.');
    if (sale.postpaidBilling.revision !== input.expectedRevision) throw new BillingError('Billing changed. Refresh and review the latest record.', 409);
    const now = new Date();
    const previousCount = billingProgress(sale.postpaidBilling).paidCount;
    let billing: NonNullable<SaleRecord['postpaidBilling']>;
    try { billing = changeBillPayment(sale.postpaidBilling, input.action, input.billNumber, actor, date => Timestamp.fromDate(date), now); }
    catch (error) { throw new BillingError(error instanceof Error ? error.message : 'Invalid billing transition.'); }
    const { paidCount, completed } = billingProgress(billing);
    const result = { revision: billing.revision, paidCount, completed };
    const description = `${sale.mobile}: ${input.action === 'pay' ? `Bill ${input.billNumber}/2 confirmed paid` : `Bill ${previousCount}/2 payment reversed: ${reason}`}; ${paidCount}/2 paid.${completed ? ' Tracking completed.' : ''}`;
    const action = input.action === 'undo' ? 'Postpaid Payment Reversed' : completed ? 'Postpaid Tracking Completed' : 'Postpaid Bill Paid';
    transaction.update(saleRef, { postpaidBilling: billing, 'originalNumberData.history': FieldValue.arrayUnion({
      id: `postpaid-${input.operationId}`, action, description, timestamp: Timestamp.fromDate(now), performedBy: actor.displayName
    }) });
    writeBillReminders(transaction, { ...sale, postpaidBilling: billing }, [firstReminder, secondReminder], admins, now);
    transaction.set(receiptRef, {
      srNo: Date.now(), employeeName: actor.displayName, createdBy: actor.uid, source: input.source,
      action, description, timestamp: Timestamp.fromDate(now), groupName: 'POSTPAID_NUMBERS', notificationStatus: 'Pending',
      billingAction: input.action, billNumber: input.billNumber || null, billingReason: reason || null,
      expectedRevision: input.expectedRevision, billingResult: result
    });
    return result;
  });
}

export async function synchronizePostpaidSale(saleId: string, admins: string[]) {
  await db.runTransaction(async transaction => {
    const [snapshot, first, second] = await Promise.all([
      transaction.get(db.collection('sales').doc(saleId)),
      transaction.get(db.collection('reminders').doc(billReminderId(saleId, 1))),
      transaction.get(db.collection('reminders').doc(billReminderId(saleId, 2)))
    ]);
    if (!snapshot.exists) {
      for (const reminder of [first, second]) if (reminder.data()?.status === 'Pending') transaction.update(reminder.ref, { status: 'Done', completionDate: Timestamp.now() });
      return;
    }
    const sale = { ...snapshot.data(), id: snapshot.id } as SaleRecord;
    if (!sale.postpaidBilling) return;
    const desired = billReminderData(sale, admins);
    const dueRef = desired ? db.collection('activities').doc(`postpaid-due-${saleId}-${desired.billNumber}-${sale.postpaidBilling.revision}`) : null;
    const event = dueRef ? await transaction.get(dueRef) : null;
    writeBillReminders(transaction, sale, [first, second], admins);
    if (desired && dueRef && !event?.exists) transaction.set(dueRef, {
      srNo: Date.now(), employeeName: 'System', createdBy: 'system', source: 'BOT', action: 'Postpaid Bill Due',
      description: `${desired.taskName}; Account: ${desired.accountName}; Due: ${billingDay(desired.dueDate)} (IST); Assigned to: ${desired.assignedTo.join(', ')}.`,
      timestamp: Timestamp.now(), groupName: 'WORK_REMINDERS', notificationStatus: 'Pending',
      billingNotificationKind: 'due', billingSaleIds: [saleId], billNumber: desired.billNumber,
      billingRevision: sale.postpaidBilling.revision
    });
  });
}

export async function cancelSaleWithBilling(actor: User, saleId: string, source: 'UI' | 'BOT') {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(saleId)) throw new BillingError('Invalid sale ID.');
  const saleRef = db.collection('sales').doc(saleId);
  const restoredRef = db.collection('numbers').doc();
  await db.runTransaction(async transaction => {
    const [profile, snapshot, first, second] = await Promise.all([
      transaction.get(db.collection('users').doc(actor.id)), transaction.get(saleRef),
      transaction.get(db.collection('reminders').doc(billReminderId(saleId, 1))),
      transaction.get(db.collection('reminders').doc(billReminderId(saleId, 2)))
    ]);
    const currentActor = { ...profile.data(), id: profile.id } as User;
    if (!profile.exists || currentActor.disabled || currentActor.uid !== actor.uid || !currentActor.displayName || !['admin', 'employee'].includes(currentActor.role) ||
      source === 'BOT' && currentActor.telegramUsername !== actor.telegramUsername) throw new BillingError('Your permissions changed.', 403);
    if (!snapshot.exists) throw new BillingError('This sale was already cancelled or removed.', 404);
    const sale = { ...snapshot.data(), id: snapshot.id } as SaleRecord;
    if (!canAccessSale(currentActor, sale)) throw new BillingError('You cannot cancel this sale.', 403);
    const now = Timestamp.now();
    const description = `Sale cancelled for ${sale.mobile}; number returned to inventory and postpaid follow-up stopped.`;
    const history = [...(sale.originalNumberData.history || []), {
      id: `cancel-${saleId}`, action: 'Sale Cancelled', description, timestamp: now, performedBy: currentActor.displayName
    }];
    transaction.set(restoredRef, { ...sale.originalNumberData, assignedTo: 'Unassigned', name: 'Unassigned', history });
    transaction.delete(saleRef);
    for (const reminder of [first, second]) if (reminder.data()?.status === 'Pending') transaction.update(reminder.ref, { status: 'Done', completionDate: now });
    transaction.set(db.collection('activities').doc(`sale-cancelled-${saleId}`), {
      srNo: Date.now(), employeeName: currentActor.displayName, createdBy: currentActor.uid, source,
      action: 'Cancelled Sale', description, timestamp: now, groupName: 'SALES', notificationStatus: 'Pending'
    });
  });
  return true;
}

let monitorStarted = false;
let syncRunning = false;
let syncRequested = false;
let trackedIds = new Set<string>();
export async function syncPostpaidReminders() {
  if (syncRunning) { syncRequested = true; return; }
  syncRunning = true;
  try {
    do {
      syncRequested = false;
      const [sales, admins] = await Promise.all([db.collection('sales').where('postpaidBilling.version', '==', 1).where('postpaidBilling.completedAt', '==', null).get(), billingAdmins()]);
      const ids = new Set([...trackedIds, ...sales.docs.map(doc => doc.id)]);
      trackedIds = new Set(sales.docs.map(doc => doc.id));
      for (const id of ids) {
        try { await synchronizePostpaidSale(id, admins); }
        catch (error) { logger.error(`Postpaid reminder synchronization failed for ${id}: ${error}`); }
      }
    } while (syncRequested);
  } finally { syncRunning = false; }
}

export function startPostpaidBillingMonitor() {
  if (monitorStarted) return;
  monitorStarted = true;
  const synchronize = () => { void syncPostpaidReminders().catch(error => logger.error(`Postpaid monitor failed: ${error}`)); };
  db.collection('sales').where('postpaidBilling.version', '==', 1).where('postpaidBilling.completedAt', '==', null).onSnapshot(synchronize, error => logger.error(`Postpaid monitor listener failed: ${error}`));
  db.collection('users').where('role', '==', 'admin').onSnapshot(synchronize, error => logger.error(`Postpaid admin listener failed: ${error}`));
  setInterval(synchronize, 60000);
}

export async function queueDailyPostpaidSummary(reminders: { kind?: string; saleId?: string }[], now = new Date()) {
  const day = billingDay(now);
  if (now < new Date(`${day}T07:00:00+05:30`)) return;
  const saleIds = [...new Set(reminders.filter(reminder => reminder.kind === 'postpaid-bill' && reminder.saleId).map(reminder => reminder.saleId!))].sort();
  if (!saleIds.length) return;
  const admins = await billingAdmins();
  const lines: string[] = [];
  const eligibleIds: string[] = [];
  for (const id of saleIds) {
    const snapshot = await db.collection('sales').doc(id).get();
    if (!snapshot.exists) continue;
    const desired = billReminderData({ ...snapshot.data(), id } as SaleRecord, admins, now);
    if (desired) {
      eligibleIds.push(id);
      lines.push(`${desired.taskName}; Account: ${desired.accountName}; Due: ${billingDay(desired.dueDate)} (IST); Assigned to: ${desired.assignedTo.join(', ')}`);
    }
  }
  if (!lines.length) return;
  // Bound each durable queue document for predictable delivery and retry.
  await db.runTransaction(async transaction => {
    const firstRef = db.collection('activities').doc('postpaid-daily-' + day);
    if ((await transaction.get(firstRef)).exists) return;
    for (let offset = 0; offset < lines.length; offset += 200) {
      const ref = offset ? db.collection('activities').doc('postpaid-daily-' + day + '-' + offset) : firstRef;
      transaction.set(ref, { srNo: Date.now(), employeeName: 'System', createdBy: 'system', source: 'BOT',
        action: 'Daily Postpaid Bills Pending', description: lines.slice(offset, offset + 200).join('\n'), timestamp: Timestamp.fromDate(now),
        groupName: 'WORK_REMINDERS', notificationStatus: 'Pending', billingNotificationKind: 'daily',
        billingSaleIds: eligibleIds.slice(offset, offset + 200) });
    }
  });
}

export async function currentBillingNotification(data: DocumentData): Promise<string | null | undefined> {
  if (!data.billingNotificationKind) return undefined;
  const admins = await billingAdmins();
  const lines: string[] = [];
  for (const id of data.billingSaleIds || []) {
    const snapshot = await db.collection('sales').doc(id).get();
    if (!snapshot.exists) continue;
    const sale = { ...snapshot.data(), id } as SaleRecord;
    const desired = billReminderData(sale, admins);
    if (!desired || data.billingNotificationKind === 'due' &&
      (desired.billNumber !== data.billNumber || sale.postpaidBilling?.revision !== data.billingRevision)) continue;
    lines.push(`${desired.taskName}; Account: ${desired.accountName}; Due: ${billingDay(desired.dueDate)} (IST); Assigned to: ${desired.assignedTo.join(', ')}`);
  }
  return lines.length ? lines.join('\n') : null;
}
