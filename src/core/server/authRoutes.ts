import { createHash, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import type { Request, Response, NextFunction } from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import { normalizeEmail, addUser, deleteUser, updateUserProfile } from '../../features/users/userService';
import { mysqlPool, withTransaction } from '../../storage/mysql';
import { decode } from '../../storage/values';
import { hashPassword, verifyPassword } from '../auth/passwords';
import { activeUser, clearSessionCookie, getSession, logout, newSessionId,
    publicUser, renewSession, setSessionCookie } from '../auth/session';

const loginInput = z.object({ email: z.string().trim().email().max(320), password: z.string().min(1).max(1024) }).strict();
const createInput = loginInput.extend({ password: z.string().min(6).max(1024),
    displayName: z.string().trim().min(2).max(200), role: z.enum(['admin','employee']),
    telegramUsername: z.string().trim().regex(/^@?[a-zA-Z0-9_]{1,32}$|^$/).optional() }).strict();
const deleteInput = z.object({ userId: z.string().min(1).max(220).regex(/^[^/\x00-\x1F]+$/) }).strict();

type LoginRecord = RowDataPacket & {
    record_key: string;
    payload: unknown;
    algorithm: 'scrypt' | 'legacy_scrypt' | null;
    password_hash: Buffer;
    password_salt: Buffer;
};

function loginError(res: Response) {
    return res.status(401).json({ error: 'Invalid email or password. Please try again.' });
}

export const handle = (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) =>
    (req: Request, res: Response, next: NextFunction) => { void fn(req, res, next).catch(next); };

export function authRouter() {
    const router = Router();
    router.post('/api/auth/login', handle(async (req, res) => {
        const input = loginInput.safeParse(req.body);
        if (!input.success) return loginError(res);
        const email = normalizeEmail(input.data.email);
        const digest = createHash('sha256').update(email).digest();
        const [failures] = await mysqlPool().execute<RowDataPacket[]>(
            `SELECT COUNT(*) AS attempts FROM hvn_auth_failures
             WHERE principal_digest = ? AND occurred_at > UTC_TIMESTAMP(6) - INTERVAL 10 MINUTE`, [digest]);
        if (Number(failures[0]?.attempts) >= 12) return res.status(429).json({ error: 'Too many login attempts. Try again shortly.' });
        const [rows] = await mysqlPool().execute<LoginRecord[]>(
            `SELECT u.record_key, u.payload, c.algorithm, c.password_hash, c.password_salt
             FROM hvn_users u LEFT JOIN hvn_credentials c ON u.record_key = c.user_id
             WHERE u.login_email = ?`, [email]);
        const row = rows[0];
        const profile = row && activeUser(decode(typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload), row.record_key);
        const verified = await verifyPassword(input.data.password, row?.algorithm && profile ? { ...row, algorithm: row.algorithm } : undefined);
        if (!verified || !profile) {
            await mysqlPool().execute('INSERT INTO hvn_auth_failures (principal_digest, occurred_at) VALUES (?, UTC_TIMESTAMP(6))', [digest]);
            return loginError(res);
        }
        const upgrade = row.algorithm === 'legacy_scrypt' ? await hashPassword(input.data.password) : undefined;
        const sid = newSessionId();
        const current = await withTransaction(async connection => {
            const [records] = await connection.execute<LoginRecord[]>(
                `SELECT u.record_key, u.payload, c.algorithm, c.password_hash, c.password_salt
                 FROM hvn_users u INNER JOIN hvn_credentials c ON u.record_key = c.user_id
                 WHERE u.record_key = ? FOR UPDATE`, [profile.uid]);
            const locked = records[0];
            if (!locked || locked.password_hash.length !== row.password_hash.length ||
                !timingSafeEqual(locked.password_hash, row.password_hash) || locked.algorithm !== row.algorithm) return;
            const user = activeUser(decode(typeof locked.payload === 'string' ? JSON.parse(locked.payload) : locked.payload), profile.uid);
            if (!user) return;
            if (upgrade) await connection.execute(
                'UPDATE hvn_credentials SET algorithm = ?, password_hash = ?, password_salt = ? WHERE user_id = ?',
                [upgrade.algorithm, upgrade.password_hash, upgrade.password_salt, user.uid]);
            await connection.execute(
                'INSERT INTO hvn_sessions (session_id,user_id,login_at,last_activity) VALUES (?,?,UTC_TIMESTAMP(6),UTC_TIMESTAMP(6))', [sid, user.uid]);
            await connection.execute('DELETE FROM hvn_auth_failures WHERE principal_digest = ?', [digest]);
            return user;
        });
        if (!current) return loginError(res);
        setSessionCookie(res, current.uid, sid);
        return res.json({ user: publicUser(current) });
    }));
    router.get('/api/auth/session', handle(async (req, res) => {
        const session = await getSession(req);
        return session ? res.json({ user: publicUser(session.profile) }) : res.status(401).json({ error: 'Sign in to continue.' });
    }));
    router.post('/api/auth/activity', handle(async (req, res) => {
        const session = await getSession(req);
        if (!session || !(await renewSession(res, session))) return res.status(401).json({ error: 'Your session expired.' });
        return res.status(204).end();
    }));
    router.post('/api/auth/logout', handle(async (req, res) => {
        await logout(req);
        clearSessionCookie(res);
        return res.status(204).end();
    }));
    router.post('/api/admin/users', handle(async (req, res) => {
        const session = await getSession(req);
        if (!session) return res.status(401).json({ error: 'Sign in to continue.' });
        if (session.profile.role !== 'admin') return res.status(403).json({ error: 'Administrator access is required.' });
        const input = createInput.safeParse(req.body);
        if (!input.success) return res.status(400).json({ error: 'Enter a valid name, email, password and role.' });
        const { password, ...profile } = input.data;
        const user = await addUser({ ...profile, id: '', uid: '' }, password, session.profile.uid);
        return res.status(201).json({ user: publicUser({ ...user, telegramUsername: user.telegramUsername ?? undefined }) });
    }));
    router.post('/api/admin/delete-user', handle(async (req, res) => {
        const session = await getSession(req);
        if (!session) return res.status(401).json({ error: 'Sign in to continue.' });
        const input = deleteInput.safeParse(req.body);
        if (!input.success) return res.status(400).json({ error: 'Select a valid user.' });
        await deleteUser(input.data.userId, session.profile.uid);
        return res.status(204).end();
    }));
    router.post('/api/admin/update-user', handle(async (req, res) => {
        const session = await getSession(req);
        if (!session) return res.status(401).json({ error: 'Sign in to continue.' });
        const input = deleteInput.extend({
            displayName: z.string().trim().min(2).max(200),
            telegramUsername: z.string().trim().regex(/^@?[a-zA-Z0-9_]{1,32}$|^$/).optional(),
        }).strict().safeParse(req.body);
        if (!input.success) return res.status(400).json({ error: 'Enter a valid name and Telegram username.' });
        await updateUserProfile(session.profile.uid, input.data.userId, input.data.displayName, input.data.telegramUsername);
        return res.status(204).end();
    }));
    return router;
}
