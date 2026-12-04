import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import { mysqlPool } from '../../storage/mysql';
import type { User } from '../../shared/types/data';
import { decode } from '../../storage/values';

const cookieName = '__Host-hvn_session';
const tokenAge = 15 * 60;
const idleAge = 10 * 60;
const cookieOptions = { httpOnly: true, secure: true, sameSite: 'lax' as const, path: '/' };

type Claims = { sub: string; sid: string; exp: number; iss: 'hvn'; aud: 'hvn-web' };
type SessionRow = RowDataPacket & { payload: string | User; idle: number };

function signingKey() {
    const secret = process.env.HVN_SESSION_SECRET;
    if (!secret || secret.length < 43) throw new Error('HVN_SESSION_SECRET must be a randomly generated secret of at least 32 bytes.');
    return secret;
}

const encoded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const header = encoded({ alg: 'HS256', typ: 'JWT' });
const signature = (value: string) => createHmac('sha256', signingKey()).update(value).digest();

export function setSessionCookie(res: Response, uid: string, sid: string) {
    const body = encoded({ sub: uid, sid, exp: Math.floor(Date.now() / 1000) + tokenAge, iss: 'hvn', aud: 'hvn-web' });
    const value = header + '.' + body;
    res.cookie(cookieName, value + '.' + signature(value).toString('base64url'), { ...cookieOptions, maxAge: tokenAge * 1000 });
}

export function clearSessionCookie(res: Response) {
    res.clearCookie(cookieName, cookieOptions);
}

function readClaims(req: Request): Claims | undefined {
    const token = req.headers.cookie?.split(';').map(value => value.trim())
        .find(value => value.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
    if (!token || token.length > 2048) return;
    const [type, body, sig, ...rest] = token.split('.');
    if (type !== header || !body || !sig || rest.length) return;
    const received = Buffer.from(sig, 'base64url');
    const expected = signature(type + '.' + body);
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) return;
    try {
        const claims = JSON.parse(Buffer.from(body, 'base64url').toString()) as Claims;
        if (claims.iss === 'hvn' && claims.aud === 'hvn-web' && typeof claims.sub === 'string' &&
            /^[a-f0-9-]{36}$/.test(claims.sid) && Number.isInteger(claims.exp) && claims.exp > Date.now() / 1000) return claims;
    } catch {
        return;
    }
}

export function activeUser(value: unknown, uid: string): User | undefined {
    if (!value || typeof value !== 'object') return;
    const user = value as User & { disabled?: boolean };
    if (user.uid === uid && !user.disabled && user.displayName && ['admin', 'employee'].includes(user.role)) return user;
}

export function publicUser(user: User): User {
    return { id: user.uid, uid: user.uid, email: user.email, displayName: user.displayName,
        role: user.role, telegramUsername: user.telegramUsername, photoURL: user.photoURL };
}

export async function getSession(req: Request) {
    const claims = readClaims(req);
    if (!claims) return;
    return getActiveSession(claims.sid, claims.sub);
}

export async function getActiveSession(sid: string, uid: string) {
    const [rows] = await mysqlPool().execute<SessionRow[]>(
        `SELECT u.payload, TIMESTAMPDIFF(MICROSECOND,s.last_activity,UTC_TIMESTAMP(6)) DIV 1000000 AS idle
         FROM hvn_sessions s INNER JOIN hvn_users u ON s.user_id = u.record_key
         WHERE s.session_id = ? AND s.user_id = ? AND s.logout_at IS NULL`, [sid, uid]);
    const row = rows[0];
    if (!row) return;
    if (Number(row.idle) >= idleAge) {
        await mysqlPool().execute(
            `UPDATE hvn_sessions SET logout_at = UTC_TIMESTAMP(6), end_reason = 'idle'
             WHERE session_id = ? AND logout_at IS NULL AND last_activity <= UTC_TIMESTAMP(6) - INTERVAL 10 MINUTE`, [sid]);
        return;
    }
    const profile = activeUser(decode(typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload), uid);
    if (profile) return { profile, sid };
}

export function newSessionId() { return randomUUID(); }

export async function renewSession(res: Response, session: NonNullable<Awaited<ReturnType<typeof getSession>>>) {
    const result = await mysqlPool().execute(
        `UPDATE hvn_sessions SET last_activity = UTC_TIMESTAMP(6) WHERE session_id = ? AND user_id = ?
         AND logout_at IS NULL AND last_activity > UTC_TIMESTAMP(6) - INTERVAL 10 MINUTE`, [session.sid, session.profile.uid]);
    if (!(result[0] as { affectedRows?: number }).affectedRows) return false;
    setSessionCookie(res, session.profile.uid, session.sid);
    return true;
}

export async function logout(req: Request) {
    const claims = readClaims(req);
    if (!claims) return;
    await mysqlPool().execute(
        `UPDATE hvn_sessions SET logout_at = UTC_TIMESTAMP(6), end_reason = 'logout'
         WHERE session_id = ? AND user_id = ? AND logout_at IS NULL`, [claims.sid, claims.sub]);
}

export function checkAuthConfiguration() { signingKey(); }
