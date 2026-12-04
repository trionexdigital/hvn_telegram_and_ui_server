import { db } from '../../storage/records';
import { FieldValue, Timestamp } from '../../storage/values';
import { mysqlPool } from '../../storage/mysql';
import { logger } from '../logger/logger';

const week = 7 * 24 * 60 * 60 * 1000;

export async function removeOldReminders(now = Timestamp.now()) {
    const cutoff = now.toMillis() - week;
    const rows = (await db.collection('reminders').where('status', '==', 'Done').get()).docs
        .filter(record => (record.data().completionDate?.toMillis?.() ?? Infinity) < cutoff);
    for (let offset = 0; offset < rows.length; offset += 100) {
        const batch = rows.slice(offset, offset + 100);
        await db.runTransaction(async tx => {
            let count = 0;
            for (const row of batch) {
                const current = await tx.get(row.ref);
                const data = current.data();
                if (data?.status === 'Done' && (data.completionDate?.toMillis?.() ?? Infinity) < cutoff) {
                    tx.delete(row.ref);
                    count++;
                }
            }
            if (count) tx.set(db.collection('activities').doc(), {
                action: 'Auto-deleted reminders', description: `Automatically deleted ${count} completed reminder(s) older than 7 days.`,
                srNo: tx.now.toMillis(), employeeName: 'System', createdBy: 'system', source: 'BOT',
                groupName: 'WORK_REMINDERS', timestamp: FieldValue.serverTimestamp(),
            });
        });
    }
}

export function startMaintenance() {
    const expireSessions = () => {
        void mysqlPool().execute(`UPDATE hvn_sessions
            SET logout_at = last_activity + INTERVAL 10 MINUTE, end_reason = 'idle'
            WHERE logout_at IS NULL AND last_activity <= UTC_TIMESTAMP(6) - INTERVAL 10 MINUTE`)
            .catch(() => logger.warn('Could not expire inactive sessions. The next cycle will retry.'));
    };
    const cleanup = () => {
        void removeOldReminders().catch(() => logger.warn('Could not clean up completed reminders. The next cycle will retry.'));
    };
    expireSessions();
    cleanup();
    setInterval(expireSessions, 60000).unref();
    setInterval(cleanup, 24 * 60 * 60 * 1000).unref();
}
