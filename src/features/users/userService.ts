import { randomUUID } from 'node:crypto';
import { db } from '../../storage/records';
import type { Transaction } from '../../storage/records';
import { User } from '../../shared/types/data';
import { userSchema } from '../../shared/utils/validation';
import { hashPassword } from '../../core/auth/passwords';
import { activeUser } from '../../core/auth/session';
import { FieldValue } from '../../storage/values';

export class UserError extends Error {
    constructor(message: string, readonly status = 400) { super(message); }
}

export const normalizeEmail = (email: string) => email.trim().toLowerCase();
export const normalizeTelegram = (username?: string | null) => username?.trim().replace(/^@/, '').toLowerCase() || null;

export async function requireAdmin(tx: Transaction, actorId: string) {
    const actor = (await tx.get(db.collection('users').doc(actorId))).data();
    if (activeUser(actor, actorId)?.role !== 'admin') throw new UserError('Administrator access is required.', 403);
}

async function writeUserActivity(tx: Transaction, actorId: string, action: string, description: string) {
    const actor = (await tx.get(db.collection('users').doc(actorId))).data();
    tx.set(db.collection('activities').doc(), {
        employeeName: actor.displayName, action, description, source: 'UI', groupName: 'USERS',
        srNo: tx.now.toMillis(), createdBy: actorId, timestamp: FieldValue.serverTimestamp(), notificationStatus: 'Pending',
    });
}

export async function updateUserProfile(actorId: string, userId: string, name: string, telegramUsername?: string) {
    try {
        await db.runTransaction(async tx => {
            await requireAdmin(tx, actorId);
            const ref = db.collection('users').doc(userId);
            if (!(await tx.get(ref)).exists) throw new UserError('User not found.', 404);
            tx.update(ref, { displayName: name, telegramUsername: normalizeTelegram(telegramUsername) });
            await writeUserActivity(tx, actorId, 'Updated User', `Updated details for user ${name}.`);
        });
    } catch (error) {
        rethrowDuplicate(error);
    }
}

function rethrowDuplicate(error: unknown): never {
    if ((error as NodeJS.ErrnoException).code === 'ER_DUP_ENTRY') throw new UserError('This email address or Telegram username is already in use.', 409);
    throw error;
}

export const addUser = async (userData: User, password?: string, actorId?: string) => {
    const parsed = userSchema.partial().safeParse(userData);
    if (!parsed.success) throw new UserError('Invalid user profile.');
    const uid = randomUUID();
    const profile = { ...userData, uid, id: uid, email: normalizeEmail(userData.email), telegramUsername: normalizeTelegram(userData.telegramUsername) };
    const credential = password === undefined ? undefined : await hashPassword(password);
    try {
        return await db.runTransaction(async tx => {
            if (actorId) await requireAdmin(tx, actorId);
            const ref = db.collection('users').doc(uid);
            await tx.apply({ ref, mode: 'set' }, await tx.get(ref), profile);
            if (credential) await tx.connection.execute(
                'INSERT INTO hvn_credentials (user_id, algorithm, password_hash, password_salt) VALUES (?, ?, ?, ?)',
                [uid, credential.algorithm, credential.password_hash, credential.password_salt]);
            return profile;
        });
    } catch (error) {
        rethrowDuplicate(error);
    }
};

export const deleteUser = async (userId: string, actorId?: string) => {
    await db.runTransaction(async tx => {
        if (actorId) {
            await requireAdmin(tx, actorId);
            if (actorId === userId) throw new UserError('You cannot delete your own account.', 403);
        }
        const ref = db.collection('users').doc(userId);
        const prior = await tx.get(ref);
        if (!prior.exists) throw new UserError('User not found.', 404);
        if (actorId) await writeUserActivity(tx, actorId, 'Deleted User', `Deleted account for user ${prior.data().displayName || 'Unknown'}.`);
        await tx.connection.execute(
            `UPDATE hvn_sessions SET logout_at = UTC_TIMESTAMP(6), end_reason = 'revoked' WHERE user_id = ? AND logout_at IS NULL`,
            [userId]);
        tx.delete(ref);
    });
};

export const getAllUsers = async (): Promise<User[]> =>
    (await db.collection('users').get()).docs.map(record => ({ id: record.id, ...record.data() } as User));

export const updateUserTelegramUsername = async (userId: string, username: string) => {
    try { await db.collection('users').doc(userId).update({ telegramUsername: normalizeTelegram(username) }); }
    catch (error) { rethrowDuplicate(error); }
};

export const updateUserDisplayName = async (userId: string, displayName: string) =>
    db.collection('users').doc(userId).update({ displayName });

export const getUserByTelegramUsername = async (username: string): Promise<User | null> => {
    const normalized = normalizeTelegram(username);
    if (!normalized) return null;
    const found = await db.collection('users').where('telegramUsername', '==', normalized).limit(2).get();
    if (found.size !== 1) return null;
    return activeUser(found.docs[0].data(), found.docs[0].id) ?? null;
};
