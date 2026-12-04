import { db } from '../../storage/records';
import { Timestamp } from '../../storage/values';
import { Activity } from '../../shared/types/data';
import { activitySchema } from '../../shared/utils/validation';
import { logger } from '../../core/logger/logger';

export const withActivity = db.withActivity;

export const logActivity = async (
    data: Omit<Activity, 'id' | 'srNo' | 'timestamp'>,
    shouldBroadcast: boolean = false
) => {
    try {
        const activitiesRef = db.collection('activities');

        // Get last srNo
        const lastActivity = await activitiesRef.orderBy('srNo', 'desc').limit(1).get();
        const lastSrNo = lastActivity.empty ? 0 : lastActivity.docs[0].data().srNo;
        const nextSrNo = lastSrNo + 1;
        const newDocRef = activitiesRef.doc();

        const newActivity: Activity = {
            ...data,
            id: newDocRef.id,
            srNo: nextSrNo,
            timestamp: Timestamp.now(),
            source: data.source || 'BOT',
            groupName: data.groupName || 'ACTIVITY'
        };

        // Validate
        const validation = activitySchema.safeParse(newActivity);
        if (!validation.success) {
            throw new Error(`Activity validation failed: ${validation.error.errors.map(e => e.message).join(', ')}`);
        }

        await newDocRef.set({ ...newActivity, notificationStatus: 'Pending',
            notificationFormat: 'telegram-activity', notificationMaster: shouldBroadcast });

        return newActivity;
    } catch (error: any) {
        logger.error('Error logging activity: ' + error.message);
        throw error;
    }
};

export const getRecentActivities = async (limit: number = 10): Promise<Activity[]> => {
    const snapshot = await db.collection('activities')
        .orderBy('timestamp', 'desc')
        .limit(limit)
        .get();

    return snapshot.docs.map(doc => doc.data() as Activity);
};

export const getAllActivities = async (): Promise<Activity[]> => {
    const snapshot = await db.collection('activities')
        .orderBy('timestamp', 'desc')
        .get();

    return snapshot.docs.map(doc => doc.data() as Activity);
};

export const deleteActivity = async (id: string) => {
    if (/^postpaid-(operation|daily|due)-/.test(id)) throw new Error('Billing audit and delivery receipts are retained.');
    await db.collection('activities').doc(id).delete();
};

export const clearAllActivities = async () => {
    const snapshot = await db.collection('activities').get();
    const batch = db.batch();
    snapshot.docs.filter(doc => !/^postpaid-(operation|daily|due)-/.test(doc.id)).forEach((doc) => batch.delete(doc.ref));
    await batch.commit();
};
