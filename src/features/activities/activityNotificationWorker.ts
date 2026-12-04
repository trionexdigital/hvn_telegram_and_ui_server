import { FieldValue, Timestamp } from '../../storage/values';
import { db } from '../../storage/records';
import { logger } from '../../core/logger/logger';
import { broadcast, broadcastActivityLog } from '../broadcast/broadcastService';
import type { Activity } from '../../shared/types/data';
import { currentBillingNotification } from '../postpaid/billingService';

let running = false;

/** Deliver only explicitly queued activities; legacy activity delivery remains unchanged. */
export async function processActivityNotifications() {
    if (running) return;
    running = true;
    try {
        const snapshot = await db.collection('activities')
            .where('notificationStatus', 'in', ['Pending', 'Retry', 'Sending']).get();
        for (const candidate of snapshot.docs) {
            const data = await db.runTransaction(async transaction => {
                const current = await transaction.get(candidate.ref);
                const data = current.data();
                const now = Date.now();
                if (!data || !['Pending', 'Retry', 'Sending'].includes(data.notificationStatus) ||
                    (data.notificationNextAttemptAt?.toMillis() || 0) > now ||
                    (data.notificationStatus === 'Sending' && (data.notificationLeaseUntil?.toMillis() || 0) > now)) return null;
                transaction.update(candidate.ref, {
                    notificationStatus: 'Sending',
                    notificationLeaseUntil: Timestamp.fromMillis(now + 10 * 60 * 1000)
                });
                return data;
            });
            if (!data) continue;
            const billingDescription = await currentBillingNotification(data);
            if (billingDescription === null) {
                await candidate.ref.update({ notificationStatus: 'Sent', notificationSkipped: true,
                    notificationSentAt: FieldValue.serverTimestamp(), notificationLeaseUntil: FieldValue.delete() });
                continue;
            }
            if (billingDescription !== undefined) data.description = billingDescription;
            const progress = { ...(data.notificationProgress || {}) } as Record<string, number>;
            const delivery = {
                progress,
                onPartSent: async () => {
                    await candidate.ref.update({
                        notificationProgress: { ...progress },
                        notificationLeaseUntil: Timestamp.fromMillis(Date.now() + 10 * 60 * 1000)
                    });
                }
            };
            const result = data.notificationFormat === 'telegram-activity'
                ? await broadcastActivityLog(data as Activity, data.notificationMaster === true, delivery)
                : await broadcast(data.groupName || 'ACTIVITY',
                    `**Action:** ${data.action}\n**Performed By:** ${data.employeeName}\n**Details:** ${data.description}`,
                    data.source === 'BOT' ? 'BOT' : 'UI', delivery);
            const attempts = (data.notificationAttempts || 0) + 1;
            await candidate.ref.update({
                notificationStatus: result.success ? 'Sent' : 'Retry',
                notificationAttempts: attempts,
                notificationError: result.error || FieldValue.delete(),
                notificationLeaseUntil: FieldValue.delete(),
                notificationNextAttemptAt: result.success ? FieldValue.delete()
                    : Timestamp.fromMillis(Date.now() + Math.min(30 * 60 * 1000, 30000 * 2 ** Math.min(attempts - 1, 6))),
                ...(result.success ? { notificationSentAt: FieldValue.serverTimestamp() } : {})
            });
            if (!result.success) logger.warn(`Activity ${candidate.id} delivery will be retried: ${result.error}`);
        }
    } catch (error: any) {
        logger.error(`Activity notification worker failed: ${error.message}`);
    } finally {
        running = false;
    }
}

export function startActivityNotificationWorker() {
    logger.info('Activity notification queue initialized (checks every 30 seconds).');
    void processActivityNotifications();
    setInterval(() => { void processActivityNotifications(); }, 30000);
}
