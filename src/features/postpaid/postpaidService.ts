import type { DocumentData, Query, UpdateData } from '../../storage/records';
import { billingDay, billingProgress } from '../../shared/utils/postpaidBilling';
import { db } from '../../storage/records';
import { Timestamp } from '../../storage/values';
import { NumberRecord, SaleRecord, User } from '../../shared/types/data';
import { logger } from '../../core/logger/logger';
import { matchesExactPlacement } from '../../shared/utils/utils';

/**
 * Gets numbers where numberType is 'Postpaid' with optional employee filtering.
 */
export type PostpaidNumber = NumberRecord & { source: 'numbers' | 'prebookings' | 'sales'; sourceId: string; rowKey: string; sale?: SaleRecord };

export const getPostpaidNumbers = async (employeeName?: string): Promise<PostpaidNumber[]> => {
    let inventory: Query = db.collection('numbers').where('numberType', '==', 'Postpaid');
    let bookings: Query = db.collection('prebookings').where('originalNumberData.numberType', '==', 'Postpaid');
    let sales: Query = db.collection('sales').where('postpaidBilling.version', '==', 1);
    if (employeeName) {
        inventory = inventory.where('assignedTo', '==', employeeName);
        bookings = bookings.where('originalNumberData.assignedTo', '==', employeeName);
        sales = sales.where('originalNumberData.assignedTo', '==', employeeName);
    }
    const [inv, pb, sold] = await Promise.all([inventory.get(), bookings.get(), sales.get()]);
    const result: PostpaidNumber[] = [
        ...inv.docs.map(doc => ({ ...doc.data(), id: doc.id, source: 'numbers', sourceId: doc.id, rowKey: 'numbers:' + doc.id } as PostpaidNumber)),
        ...pb.docs.map(doc => ({ ...doc.data().originalNumberData, id: doc.id, source: 'prebookings', sourceId: doc.id, rowKey: 'prebookings:' + doc.id } as PostpaidNumber)),
        ...sold.docs.flatMap(doc => {
            const sale = { ...doc.data(), id: doc.id } as SaleRecord;
            return sale.postpaidBilling && !billingProgress(sale.postpaidBilling).completed ? [{ ...sale.originalNumberData, id: doc.id, source: 'sales' as const, sourceId: doc.id, rowKey: 'sales:' + doc.id, sale }] : [];
        })
    ];
    return result.sort((a, b) => (b.srNo || 0) - (a.srNo || 0));
};

export function describePostpaidBilling(number: PostpaidNumber): string {
    if (!number.sale?.postpaidBilling) return 'Stage: ' + (number.source === 'prebookings' ? 'Pre-Booked' : 'Inventory');
    const billing = number.sale.postpaidBilling;
    const progress = billingProgress(billing);
    return 'Stage: Sold – Bill Pending (' + progress.paidCount + '/2)\n' + billing.bills.map(bill =>
        'Bill ' + bill.number + '/2: ' + billingDay(bill.dueDate) + ' (IST) — ' + (bill.paidAt ? 'Paid by ' + bill.paidByName : billingDay(bill.dueDate) < billingDay(new Date()) ? 'Overdue' : 'Pending')).join('\n');
}

/**
 * Advanced search for postpaid numbers.
 */
export const searchPostpaidNumbers = async (criteria: any, employeeName?: string): Promise<PostpaidNumber[]> => {
    try {
        const numbers = await getPostpaidNumbers(employeeName);

        const { startWith, endWith, anywhere, mustContain, notContain, onlyContain, total, sum, minPrice, maxPrice, exactPlacement } = criteria;

        return numbers.filter((num: NumberRecord) => {
            const mobile = num.mobile;
            if (startWith && !mobile.startsWith(startWith)) return false;
            if (endWith && !mobile.endsWith(endWith)) return false;
            if (anywhere && !mobile.includes(anywhere)) return false;
            if (exactPlacement && !matchesExactPlacement(mobile, exactPlacement)) return false;

            if (mustContain) {
                const digits = mustContain.split(',').map((d: string) => d.trim()).filter(Boolean);
                if (!digits.every((d: string) => mobile.includes(d))) return false;
            }

            if (notContain) {
                const digits = notContain.split(',').map((d: string) => d.trim()).filter(Boolean);
                if (digits.some((d: string) => mobile.includes(d))) return false;
            }

            if (onlyContain) {
                const allowed = new Set(onlyContain.split(''));
                if (!mobile.split('').every(d => allowed.has(d))) return false;
            }

            if (total) {
                const simpleSum = mobile.split('').map(Number).reduce((a, b) => a + b, 0);
                if (simpleSum.toString() !== total) return false;
            }

            if (sum && num.sum.toString() !== sum) return false;

            if (minPrice && Number(num.salePrice) < Number(minPrice)) return false;
            if (maxPrice && Number(num.salePrice) > Number(maxPrice)) return false;

            return true;
        });
    } catch (error: any) {
        logger.error(`Error in searchPostpaidNumbers: ${error.message}`);
        throw error;
    }
};

/**
 * Gets details for a specific postpaid number.
 */
export const getPostpaidDetails = async (mobile: string, employeeName?: string): Promise<PostpaidNumber | null> => {
    const numbers = await getPostpaidNumbers(employeeName);
    return numbers.find(number => number.mobile === mobile) || null;
};

/**
 * Updates postpaid details (Bill Date and PD Bill status).
 */
export const updatePostpaidDetails = async (mobile: string, updates: { billDate?: Date; pdBill?: 'Yes' | 'No' }, actor: User): Promise<boolean> => {
    const number = await getPostpaidDetails(mobile, actor.role === 'admin' ? undefined : actor.displayName);
    if (!number) return false;
    if (number.source === 'sales') throw new Error('Sold billing dates are fixed. Use Manage Sold Bills to confirm payment.');
    const ref = db.collection(number.source).doc(number.sourceId);
    await db.runTransaction(async transaction => {
        const [profile, snapshot] = await Promise.all([transaction.get(db.collection('users').doc(actor.id)), transaction.get(ref)]);
        const currentActor = profile.data() as User | undefined;
        if (!currentActor || currentActor.disabled || currentActor.uid !== actor.uid || currentActor.telegramUsername !== actor.telegramUsername) throw new Error('Your permissions changed.');
        if (!snapshot.exists) throw new Error('This record is no longer available.');
        const current = number.source === 'prebookings' ? snapshot.data()!.originalNumberData : snapshot.data()!;
        if (current.numberType !== 'Postpaid' || currentActor.role !== 'admin' && (currentActor.role !== 'employee' || current.assignedTo !== currentActor.displayName)) throw new Error('You cannot edit this record.');
        const prefix = number.source === 'prebookings' ? 'originalNumberData.' : '';
        const changes: UpdateData<DocumentData> = {};
        if (updates.billDate) changes[prefix + 'billDate'] = Timestamp.fromDate(updates.billDate);
        if (updates.pdBill) changes[prefix + 'pdBill'] = updates.pdBill;
        changes[prefix + 'history'] = [...(current.history || []), { id: Math.random().toString(36).slice(2), action: 'Postpaid Details Updated', description: 'Updated ' + Object.keys(updates).join(', ') + ' via BOT.', timestamp: Timestamp.now(), performedBy: currentActor.displayName }];
        transaction.update(ref, changes);
    });
    return true;
};
