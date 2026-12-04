// Keep identical to the bot's shared/utils/postpaidBilling.ts (covered by parity tests).
export type BillingDate = Date | { toDate(): Date } | string | number | null | undefined;
export type PostpaidBill<T> = {
  number: 1 | 2; dueDate: T; paidAt: T | null; paidByUid: string | null; paidByName: string | null;
};
export type PostpaidBilling<T> = {
  version: 1; revision: number; startedAt: T; completedAt: T | null;
  bills: [PostpaidBill<T>, PostpaidBill<T>];
};

export function billingDay(value: BillingDate): string {
  if (value === null || value === undefined) throw new Error('A valid postpaid bill date is required before selling.');
  const date = value instanceof Date ? value : typeof value === 'object' ? value.toDate() : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error('A valid postpaid bill date is required before selling.');
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(date);
  return ['year', 'month', 'day'].map(key => parts.find(part => part.type === key)!.value).join('-');
}

export function billingDates(value: BillingDate): [Date, Date] {
  const day = billingDay(value);
  const [year, month, date] = day.split('-').map(Number);
  const next = new Date(Date.UTC(year, month, 1));
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const second = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(Math.min(date, lastDay)).padStart(2, '0')}`;
  return [new Date(`${day}T00:00:00+05:30`), new Date(`${second}T00:00:00+05:30`)];
}

export function initializePostpaidBilling<T>(value: BillingDate, timestamp: (date: Date) => T, now = new Date()): PostpaidBilling<T> {
  const dates = billingDates(value);
  const bill = (number: 1 | 2): PostpaidBill<T> => ({ number, dueDate: timestamp(dates[number - 1]), paidAt: null, paidByUid: null, paidByName: null });
  return { version: 1, revision: 0, startedAt: timestamp(now), completedAt: null, bills: [bill(1), bill(2)] };
}

export function validatePostpaidBilling<T>(billing: PostpaidBilling<T>): void {
  if (billing?.version !== 1 || !Number.isInteger(billing.revision) || billing.revision < 0 ||
    !Array.isArray(billing.bills) || billing.bills.length !== 2) throw new Error('Invalid postpaid tracking record.');
  billingDay(billing.startedAt as BillingDate);
  const [first, second] = billing.bills;
  for (const [index, bill] of billing.bills.entries()) {
    if (bill.number !== index + 1) throw new Error('Invalid bill sequence.');
    billingDay(bill.dueDate as BillingDate);
    if (bill.paidAt !== null) {
      billingDay(bill.paidAt as BillingDate);
      if (!bill.paidByUid || !bill.paidByName) throw new Error('Invalid payment actor.');
    } else if (bill.paidByUid !== null || bill.paidByName !== null) throw new Error('Invalid unpaid bill.');
  }
  if (billingDay(second.dueDate as BillingDate) !== billingDay(billingDates(first.dueDate as BillingDate)[1]) ||
    (second.paidAt !== null && first.paidAt === null) ||
    ((billing.completedAt !== null) !== (second.paidAt !== null))) throw new Error('Inconsistent postpaid tracking record.');
}

export function billingProgress<T>(billing: PostpaidBilling<T>) {
  const paidCount = billing.bills.filter(bill => bill.paidAt !== null).length;
  return { paidCount, nextBill: billing.bills.find(bill => bill.paidAt === null) || null, completed: paidCount === 2 };
}

export function changeBillPayment<T>(billing: PostpaidBilling<T>, action: 'pay' | 'undo', billNumber: number | undefined,
  actor: { uid: string; displayName: string; role: string }, timestamp: (date: Date) => T, now = new Date()): PostpaidBilling<T> {
  validatePostpaidBilling(billing);
  const next = { ...billing, revision: billing.revision + 1, bills: billing.bills.map(bill => ({ ...bill })) as PostpaidBilling<T>['bills'] };
  const { nextBill, paidCount } = billingProgress(billing);
  if (action === 'pay') {
    if (!nextBill || nextBill.number !== billNumber) throw new Error('Confirm the earliest unpaid bill only. Refresh this record.');
    if (billingDay(nextBill.dueDate as BillingDate) > billingDay(now)) throw new Error('A bill can only be confirmed on or after its billing date (IST).');
    Object.assign(next.bills[nextBill.number - 1], { paidAt: timestamp(now), paidByUid: actor.uid, paidByName: actor.displayName });
    next.completedAt = paidCount === 1 ? timestamp(now) : null;
  } else {
    if (actor.role !== 'admin') throw new Error('Only administrators can reverse a payment.');
    if (!paidCount) throw new Error('There is no payment to reverse.');
    Object.assign(next.bills[paidCount - 1], { paidAt: null, paidByUid: null, paidByName: null });
    next.completedAt = null;
  }
  return next;
}

export const billReminderId = (saleId: string, bill: number) => `postpaid-bill-${saleId}-${bill}`;
