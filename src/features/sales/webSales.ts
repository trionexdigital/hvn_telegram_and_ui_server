import type { DocumentSnapshot } from '../../storage/records';
import { db } from '../../storage/records';
import { Timestamp } from '../../storage/values';
import { activeUser } from '../../core/auth/session';
import type { NumberRecord, SaleRecord, User } from '../../shared/types/data';
import { initializePostpaidBilling } from '../../shared/utils/postpaidBilling';

type SaleDetails = { salePrice: number; soldTo: string; saleDate: Date; remark?: string; saleReason?: string };
type Source = 'numbers' | 'prebookings';

function available(snapshot: DocumentSnapshot, source: Source, actor: User) {
    if (!snapshot.exists) throw new Error('A selected number is no longer available. Refresh the list.');
    const number = (source === 'numbers' ? snapshot.data() : snapshot.data().originalNumberData) as NumberRecord;
    if (!number || actor.role !== 'admin' && number.assignedTo !== actor.displayName) {
        throw new Error('A selected number is no longer assigned to you.');
    }
    return number;
}

export async function sellWebInventory(actor: User, source: Source, ids: string[], details: SaleDetails) {
    if (!ids.length || new Set(ids).size !== ids.length) throw new Error('Select unique numbers to sell.');
    if (!details.soldTo.trim() || !Number.isFinite(details.salePrice) || details.salePrice < 0 ||
        !Number.isFinite(details.saleDate.getTime())) throw new Error('Enter a valid buyer, price and sale date.');
    const references = ids.map(id => db.collection(source).doc(id));
    for (const ref of references) {
        const number = available(await ref.get(), source, actor);
        if (number.numberType === 'Postpaid') initializePostpaidBilling(number.billDate, Timestamp.fromDate);
    }
    let saved = 0;
    try {
        for (let offset = 0; offset < references.length; offset += 40) {
            const chunk = references.slice(offset, offset + 40);
            const activity = db.collection('activities').doc();
            await db.runTransaction(async tx => {
                const user = activeUser((await tx.get(db.collection('users').doc(actor.uid))).data(), actor.uid);
                if (!user) throw new Error('Your registered profile is unavailable.');
                const [last] = await tx.connection.execute('SELECT revision FROM hvn_resource_revisions WHERE resource = ? FOR UPDATE', ['sales']);
                if (!Array.isArray(last) || !last.length) throw new Error('Sales storage is unavailable.');
                const existingSales = await tx.get(db.collection('sales').orderBy('srNo', 'desc').limit(1));
                const firstSrNo = Number(existingSales.docs[0]?.data().srNo || 0) + 1;
                const snapshots = await Promise.all(chunk.map(ref => tx.get(ref)));
                const changes = snapshots.map((snapshot, index) => {
                    const number = available(snapshot, source, user);
                    const { id: ignored, ...original } = number;
                    const event = { id: activity.id + '-' + index, action: 'Sold',
                        description: `Sold${source === 'prebookings' ? ' from pre-booking' : ''} to ${details.soldTo} for ₹${details.salePrice}.`,
                        timestamp: tx.now, performedBy: user.displayName };
                    const sale: Omit<SaleRecord, 'id'> = {
                        srNo: firstSrNo + index, mobile: number.mobile, sum: number.sum,
                        salePrice: details.salePrice, soldTo: details.soldTo.trim(), saleDate: Timestamp.fromDate(details.saleDate),
                        uploadStatus: (source === 'prebookings' ? snapshot.data().uploadStatus : number.uploadStatus) || 'Pending',
                        createdBy: user.uid, originalNumberData: { ...original, history: [...(number.history || []), event] },
                        remark: details.remark || '', saleReason: details.saleReason || '',
                        ...(number.numberType === 'Postpaid'
                            ? { postpaidBilling: initializePostpaidBilling(number.billDate, Timestamp.fromDate, tx.now.toDate()) } : {})
                    };
                    return { ref: snapshot.ref, sale };
                });
                for (const { ref, sale } of changes) {
                    tx.set(db.collection('sales').doc(), sale);
                    tx.delete(ref);
                }
                tx.set(activity, {
                    srNo: tx.now.toMillis(), employeeName: user.displayName, createdBy: user.uid, source: 'UI', groupName: 'SALES',
                    action: changes.length > 1 ? 'Bulk Sold Numbers' : 'Sold Number',
                    description: changes.map(({ sale }) => `${sale.mobile}: sold to ${details.soldTo} for ₹${details.salePrice}${sale.postpaidBilling ? '; postpaid bills pending 0/2' : ''}`).join('\n'),
                    timestamp: tx.now, notificationStatus: 'Pending'
                });
            });
            saved += chunk.length;
        }
        return saved;
    } catch (error) {
        if (!saved && (error as NodeJS.ErrnoException).code) throw error;
        if ((error as NodeJS.ErrnoException).code) {
            throw new Error(`${saved}/${ids.length} numbers saved. Refresh before retrying the remaining selection.`);
        }
        throw new Error(`${saved ? `${saved}/${ids.length} numbers saved. Refresh before retrying the remaining selection. ` : ''}${error instanceof Error ? error.message : 'Could not save the sale.'}`);
    }
}
