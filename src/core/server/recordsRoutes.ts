import { createHash } from 'node:crypto';
import { Router } from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import { activeUser, getActiveSession, getSession, publicUser } from '../auth/session';
import { handle } from './authRoutes';
import { db, DocumentSnapshot, getRevisions, RecordRef, StorageConflict, subscribeRevisions } from '../../storage/records';
import type { RevisionMap } from '../../storage/records';
import { isResource, Resource } from '../../storage/resources';
import { decode, editRecord, encode } from '../../storage/values';
import { canRead, canWrite, readFilter } from '../../storage/web-policy';
import { existingStockMobiles, lockStockMobileWrites, stockMobileResources } from '../../storage/stock-mobiles';
import type { User } from '../../shared/types/data';
import { sellWebInventory } from '../../features/sales/webSales';

const resource = z.custom<Resource>(isResource);
const id = z.string().min(1).max(220).regex(/^[^/\x00-\x1f]+$/);
const refInput = z.object({ resource, id }).strict();
const operation = refInput.extend({
    mode: z.enum(['set','merge','update','delete']),
    data: z.record(z.unknown()).optional(),
}).strict().refine(value => value.mode === 'delete' ? value.data === undefined : value.data !== undefined);
const writeInput = z.object({
    operationId: z.string().uuid(),
    ops: z.array(operation).min(1).max(501),
    reads: z.array(refInput.extend({ revision: z.string().regex(/^\d{1,24}$/) })).max(500),
}).strict();
const saleInput = z.object({
    source: z.enum(['numbers', 'prebookings']), ids: z.array(id).min(1).max(3000),
    salePrice: z.number().finite().nonnegative(), soldTo: z.string().trim().min(1).max(300),
    saleDate: z.string().datetime(), remark: z.string().max(4000).optional(), saleReason: z.string().max(4000).optional()
}).strict();

class AccessDenied extends Error {}
class DuplicateMobileConflict extends StorageConflict {
    constructor(readonly mobiles: string[]) {
        super('Mobile number already exists in the system.');
    }
}

function visibleData(actor: User, snapshot: DocumentSnapshot) {
    if (!snapshot.exists || !canRead(actor, snapshot.ref.resource, snapshot.data())) return null;
    if (snapshot.ref.resource === 'users' && snapshot.data().orphaned) return null;
    const data = snapshot.ref.resource === 'users' ? publicUser(snapshot.data() as User) : snapshot.data();
    return { id: snapshot.id, revision: String(snapshot.revision), data: encode(data) };
}

function refKey(ref: { resource: Resource; id: string }) { return ref.resource + '/' + ref.id; }

type WriteInput = z.infer<typeof writeInput>;
export async function writeWebRecords(actor: User, body: WriteInput) {
    const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    return db.runTransaction(async tx => {
        const current = activeUser((await tx.get(db.collection('users').doc(actor.uid))).data(), actor.uid);
        if (!current) throw new AccessDenied('Sign in to continue.');
        if (body.ops.some(item => stockMobileResources.has(item.resource) && typeof item.data?.mobile === 'string')) {
            await lockStockMobileWrites(tx);
        }
        const [receipt] = await tx.connection.execute<RowDataPacket[]>(
            'SELECT fingerprint FROM hvn_operations WHERE actor_id = ? AND operation_id = ? FOR UPDATE', [actor.uid, body.operationId]);
        if (receipt.length) {
            if (receipt[0].fingerprint !== hash) throw new StorageConflict('This operation ID already belongs to a different change.');
            return;
        }
        const requested = new Map([...body.ops, ...body.reads].map(item => [refKey(item), item]));
        const locked = new Map<string, DocumentSnapshot>();
        for (const key of [...requested.keys()].sort()) {
            const item = requested.get(key)!;
            locked.set(key, await tx.get(new RecordRef(item.resource, item.id)));
        }
        for (const read of body.reads) {
            const record = locked.get(refKey(read))!;
            if (record.exists && !canRead(current, read.resource, record.data())) throw new AccessDenied('The record is unavailable.');
            if (String(record.revision) !== read.revision) throw new StorageConflict('The record changed. Review it and try again.');
        }
        if (new Set(body.ops.map(refKey)).size !== body.ops.length) throw new StorageConflict('Submit one change per record.');
        const changes = body.ops.map(item => {
            const before = locked.get(refKey(item))!;
            const after = item.mode === 'delete' ? undefined : editRecord(before.data(), decode(item.data), item.mode, tx.now);
            if (after && item.resource === 'activities') {
                after.timestamp = tx.now;
                after.employeeName = current.displayName;
            }
            if (!canWrite(current, item.resource, item.id, before.data(), after)) throw new AccessDenied('You do not have permission for this change.');
            return { before, after, mode: item.mode };
        });
        const mobileChanges = changes.filter(({ before, after }) =>
            stockMobileResources.has(before.ref.resource) && before.data()?.mobile !== after?.mobile);
        const replaced = new Set(mobileChanges.filter(({ before }) => before.exists).map(({ before }) => refKey(before.ref)));
        const mobiles = mobileChanges.flatMap(({ after }) => typeof after?.mobile === 'string' ? [after.mobile] : []);
        const uniqueMobiles = new Set(mobiles);
        const conflicts = await existingStockMobiles(tx, [...uniqueMobiles], replaced);
        for (const mobile of mobiles) {
            if (!uniqueMobiles.delete(mobile)) conflicts.add(mobile);
        }
        if (conflicts.size) throw new DuplicateMobileConflict([...conflicts]);
        for (const { before, after, mode } of changes) await tx.apply({ ref: before.ref, mode }, before, after);
        await tx.connection.execute('INSERT INTO hvn_operations (actor_id, operation_id, fingerprint) VALUES (?, ?, ?)',
            [actor.uid, body.operationId, hash]);
    });
}

export function recordsRouter() {
    const router = Router();
    router.get('/api/hvn/snapshot', handle(async (req, res) => {
        const session = await getSession(req);
        if (!session) return res.status(401).json({ error: 'Sign in to continue.' });
        const requested = z.array(resource).min(1).max(20).safeParse(typeof req.query.resources === 'string' ? req.query.resources.split(',') : null);
        if (!requested.success) return res.status(400).json({ error: 'Invalid dashboard request.' });
        const result = await db.runTransaction(async tx => {
            const current = activeUser((await db.collection('users').doc(session.profile.uid).get(tx.connection)).data(), session.profile.uid);
            if (!current) throw new AccessDenied('Your registered profile is unavailable.');
            const revisions = await getRevisions(tx.connection);
            const groups = [];
            for (const key of new Set(requested.data)) {
                const all = db.collection(key);
                const filter = readFilter(current, key);
                const query = filter ? all.where(...filter) : all;
                const result = await query.get(tx.connection);
                groups.push([key, result.docs.map(item => visibleData(current, item)).filter(Boolean)] as const);
            }
            return { revisions, records: Object.fromEntries(groups) };
        });
        return res.json(result);
    }));
    router.post('/api/hvn/read', handle(async (req, res) => {
        const session = await getSession(req);
        if (!session) return res.status(401).json({ error: 'Sign in to continue.' });
        const requested = z.array(refInput).min(1).max(80).safeParse(req.body);
        if (!requested.success) return res.status(400).json({ error: 'Invalid record request.' });
        const result = await db.runTransaction(async tx => {
            const current = activeUser((await db.collection('users').doc(session.profile.uid).get(tx.connection)).data(), session.profile.uid);
            if (!current) throw new AccessDenied('Your registered profile is unavailable.');
            return Promise.all(requested.data.map(async item => visibleData(current, await new RecordRef(item.resource, item.id).get(tx.connection))));
        });
        return res.json({ records: result });
    }));
    router.post('/api/hvn/write', handle(async (req, res) => {
        const session = await getSession(req);
        if (!session) return res.status(401).json({ error: 'Sign in to continue.' });
        const input = writeInput.safeParse(req.body);
        if (!input.success) return res.status(400).json({ error: 'Invalid dashboard change.' });
        try {
            await writeWebRecords(session.profile, input.data);
            return res.status(204).end();
        } catch (error) {
            if (error instanceof AccessDenied) return res.status(403).json({ error: error.message });
            if (error instanceof DuplicateMobileConflict) {
                return res.status(409).json({ error: error.message, duplicateMobiles: error.mobiles });
            }
            if (error instanceof StorageConflict || (error as NodeJS.ErrnoException).code === 'ER_DUP_ENTRY') {
                return res.status(409).json({ error: error instanceof StorageConflict ? error.message : 'A conflicting record already exists. Refresh and try again.' });
            }
            throw error;
        }
    }));
    router.post('/api/hvn/sell', handle(async (req, res) => {
        const session = await getSession(req);
        if (!session) return res.status(401).json({ error: 'Sign in to continue.' });
        const input = saleInput.safeParse(req.body);
        if (!input.success) return res.status(400).json({ error: 'Enter valid sale details.' });
        try {
            const { source, ids, saleDate, ...details } = input.data;
            return res.json({ saved: await sellWebInventory(session.profile, source, ids, { ...details, saleDate: new Date(saleDate) }) });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code) throw error;
            return res.status(409).json({ error: error instanceof Error ? error.message : 'Could not save the sale.' });
        }
    }));
    router.get('/api/hvn/events', handle(async (req, res) => {
        const session = await getSession(req);
        if (!session) return res.status(401).json({ error: 'Sign in to continue.' });
        res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'private, no-store', 'X-Accel-Buffering': 'no' });
        res.flushHeaders();
        let latest = '';
        let closed = false;
        let writing = false;
        const send = async (revisions?: RevisionMap) => {
            if (closed || writing) return;
            const value = revisions ? JSON.stringify(revisions) : '';
            if (revisions && value === latest) return;
            writing = true;
            try {
                if (!(await getActiveSession(session.sid, session.profile.uid))) {
                    res.write('event: expired\ndata: {}\n\n');
                    res.end();
                    return;
                }
                if (closed) return;
                if (revisions) {
                    latest = value;
                    if (!res.write(`event: change\ndata: ${value}\n\n`)) res.end();
                } else if (!res.write(': keep-alive\n\n')) res.end();
            } catch {
                res.end();
            } finally {
                writing = false;
            }
        };
        const unsubscribe = subscribeRevisions(revisions => { void send(revisions); });
        const heartbeat = setInterval(() => { void send(); }, 15000);
        res.on('close', () => {
            closed = true;
            clearInterval(heartbeat);
            unsubscribe();
        });
    }));
    return router;
}
