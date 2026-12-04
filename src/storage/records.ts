import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID } from 'node:crypto';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { mysqlPool, withTransaction } from './mysql';
import { indexedFields, isResource, Resource, resources } from './resources';
import { decode, DocumentData, editRecord, encode, Timestamp } from './values';

export type { DocumentData, UpdateData } from './values';
export type RevisionMap = Partial<Record<Resource, string>>;
type Executor = Pick<PoolConnection, 'execute'>;
const transactionScope = new AsyncLocalStorage<Transaction>();
const executorForRead = () => transactionScope.getStore()?.connection ?? mysqlPool();
type Operator = '==' | '<' | '<=' | '>' | '>=' | 'in' | 'array-contains';
type Filter = { field: string; operator: Operator; value: unknown };
export type Mutation = { ref: RecordRef; mode: 'set' | 'update' | 'merge' | 'delete'; data?: DocumentData };

type RecordRow = RowDataPacket & { record_key: string; payload: DocumentData | string; revision: string };
export class StorageConflict extends Error {}
export class MissingRecord extends StorageConflict {}

export class DocumentSnapshot {
    constructor(readonly ref: RecordRef, private readonly payload?: DocumentData, readonly revision = '0') {}
    get id() { return this.ref.id; }
    get exists() { return this.payload !== undefined; }
    data() { return this.payload as DocumentData; }
}

export class QuerySnapshot {
    constructor(readonly docs: DocumentSnapshot[]) {}
    get size() { return this.docs.length; }
    get empty() { return this.docs.length === 0; }
    forEach(callback: (record: DocumentSnapshot) => void) { this.docs.forEach(callback); }
}

const jsonPath = (field: string) => {
    if (!/^[a-zA-Z][a-zA-Z0-9]*(\.[a-zA-Z][a-zA-Z0-9]*)*$/.test(field)) throw new Error('Invalid field.');
    return '$.' + field;
};
const extract = (field: string) => `JSON_EXTRACT(payload, '${jsonPath(field)}')`;
const scalar = (resource: Resource, field: string) => {
    const indexed = indexedFields[resource]?.[field];
    return indexed || `JSON_UNQUOTE(${extract(field)}) COLLATE utf8mb4_0900_bin`;
};
function sortColumns(resource: Resource, field: string) {
    if (field === 'srNo') return ['CAST(serial_no AS SIGNED)'];
    if (field === 'timestamp') return [0, 1].map(index =>
        `CAST(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.timestamp."$date"[${index}]')) AS SIGNED)`);
    return [scalar(resource, field)];
}
const operators = { '==': '=', '<': '<', '<=': '<=', '>': '>', '>=': '>=' } as const;

function compileFilter(resource: Resource, filter: Filter, parameters: (string | number)[]): string {
    const { field, operator, value } = filter;
    const raw = extract(field);
    if (operator === 'array-contains') {
        parameters.push(JSON.stringify(encode(value)));
        return `JSON_CONTAINS(${raw}, CAST(? AS JSON))`;
    }
    if (value === null && operator === '==') return `JSON_TYPE(${raw}) = 'NULL'`;
    if (operator === 'in') {
        if (!Array.isArray(value)) throw new Error('Invalid list.');
        if (!value.length) return 'FALSE';
        return '(' + value.map(item => compileFilter(resource, { ...filter, operator: '==', value: item }, parameters)).join(' OR ') + ')';
    }
    if (!Object.prototype.hasOwnProperty.call(operators, operator)) throw new Error('Invalid filter.');
    if (field === 'telegramUsername' && typeof value === 'string') {
        parameters.push(value.replace(/^@/, '').toLowerCase());
        return "telegram_name = ? AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.disabled')), 'false') <> 'true'";
    }
    if (typeof value === 'string') {
        parameters.push(value);
        return `${scalar(resource, field)} ${operators[operator]} ?`;
    }
    parameters.push(JSON.stringify(encode(value)));
    return `${raw} ${operators[operator]} CAST(? AS JSON)`;
}

function snapshot(resource: Resource, row: RecordRow) {
    return new DocumentSnapshot(new RecordRef(resource, row.record_key),
        decode(typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload), row.revision);
}

export class Query {
    constructor(readonly resource: Resource, private readonly filters: Filter[] = [],
        private readonly orders: { field: string; direction: 'asc' | 'desc' }[] = [],
        private readonly maximum?: number) {}

    where(field: string, operator: Operator, value: unknown) {
        return new Query(this.resource, [...this.filters, { field, operator, value }], this.orders, this.maximum);
    }
    orderBy(field: string, direction: 'asc' | 'desc' = 'asc') {
        return new Query(this.resource, this.filters, [...this.orders, { field, direction }], this.maximum);
    }
    limit(maximum: number) { return new Query(this.resource, this.filters, this.orders, maximum); }

    async get(executor: Executor = executorForRead(), locked = transactionScope.getStore() !== undefined) {
        const parameters: (string | number)[] = [];
        const where = this.filters.map(filter => compileFilter(this.resource, filter, parameters));
        for (const order of this.orders) where.push(`${extract(order.field)} IS NOT NULL`);
        const ordering = this.orders.flatMap(({ field, direction }) => sortColumns(this.resource, field)
            .map(expression => `${expression} ${direction === 'desc' ? 'DESC' : 'ASC'}`));
        ordering.push('record_key');
        if (this.maximum !== undefined && (!Number.isSafeInteger(this.maximum) || this.maximum < 0)) {
            throw new Error('Invalid limit.');
        }
        const limit = this.maximum === undefined ? '' : ` LIMIT ${this.maximum}`;
        const [rows] = await executor.execute<RecordRow[]>(
            `SELECT record_key, payload, revision FROM ${resources[this.resource]}` +
            (where.length ? ' WHERE ' + where.join(' AND ') : '') +
            ' ORDER BY ' + ordering.join(', ') + limit + (locked ? ' FOR UPDATE' : ''), parameters);
        return new QuerySnapshot(rows.map(row => snapshot(this.resource, row)));
    }

    onSnapshot(next: (result: QuerySnapshot) => void, onError: (error: Error) => void) {
        return listenToChanges([this.resource], () => this.get().then(next), onError);
    }
}

export class RecordRef {
    constructor(readonly resource: Resource, readonly id = randomUUID() as string) {
        if (!id || id.length > 220 || /[\u0000-\u001f/]/.test(id)) throw new Error('Invalid record ID.');
    }
    async get(executor: Executor = executorForRead(), locked = transactionScope.getStore() !== undefined) {
        const [rows] = await executor.execute<RecordRow[]>(
            `SELECT record_key, payload, revision FROM ${resources[this.resource]} WHERE record_key = ?` +
            (locked ? ' FOR UPDATE' : ''), [this.id]);
        return rows.length ? snapshot(this.resource, rows[0]) : new DocumentSnapshot(this);
    }
    set(data: DocumentData, options?: { merge: boolean }) { return db.runTransaction(tx => { tx.set(this, data, options); }); }
    update(data: DocumentData) { return db.runTransaction(tx => { tx.update(this, data); }); }
    delete() { return db.runTransaction(tx => { tx.delete(this); }); }
}

class Collection extends Query {
    doc(id?: string) { return new RecordRef(this.resource, id); }
    async add(data: DocumentData) {
        const record = this.doc();
        await record.set(data);
        return record;
    }
}

class Batch {
    protected readonly mutations: Mutation[] = [];
    set(ref: RecordRef, data: DocumentData, options?: { merge: boolean }) {
        this.mutations.push({ ref, data, mode: options?.merge ? 'merge' : 'set' });
        return this;
    }
    update(ref: RecordRef, data: DocumentData) {
        this.mutations.push({ ref, data, mode: 'update' });
        return this;
    }
    delete(ref: RecordRef) {
        this.mutations.push({ ref, mode: 'delete' });
        return this;
    }
    commit() {
        return db.runTransaction(tx => {
            for (const mutation of this.mutations) tx.enqueue(mutation);
        });
    }
}

export class Transaction extends Batch {
    readonly changed = new Set<Resource>();
    readonly now = Timestamp.now();
    constructor(readonly connection: PoolConnection) { super(); }

    get(ref: RecordRef): Promise<DocumentSnapshot>;
    get(ref: Query): Promise<QuerySnapshot>;
    get(ref: RecordRef | Query) { return ref.get(this.connection, true); }

    enqueue(mutation: Mutation) { this.mutations.push(mutation); }

    async apply(mutation: Mutation, before: DocumentSnapshot, replacement?: DocumentData) {
        const { ref, mode, data } = mutation;
        const table = resources[ref.resource];
        if (mode === 'delete') {
            if (!before.exists) return;
            await this.connection.execute(`DELETE FROM ${table} WHERE record_key = ?`, [ref.id]);
        } else {
            if (mode === 'update' && !before.exists) throw new MissingRecord('The record is no longer available.');
            const next = replacement ?? editRecord(before.data(), data!, mode, this.now);
            const json = JSON.stringify(encode(next));
            const revision = (randomBytes(8).readBigUInt64BE() || BigInt(2)).toString();
            if (before.exists) {
                await this.connection.execute(`UPDATE ${table} SET payload = CAST(? AS JSON), revision = ? WHERE record_key = ?`,
                    [json, revision, ref.id]);
            } else {
                await this.connection.execute(`INSERT INTO ${table} (record_key, payload, revision) VALUES (?, CAST(? AS JSON), ?)`, [ref.id, json, revision]);
            }
        }
        this.changed.add(ref.resource);
    }

    async flushWrites() {
        const pending = this.mutations.splice(0);
        for (const mutation of pending) await this.apply(mutation, await this.get(mutation.ref));
    }

    private savepoint = 0;
    private aborted: unknown;
    async nested<T>(work: (transaction: Transaction) => Promise<T> | T) {
        const name = 'hvn_write_' + ++this.savepoint;
        const changed = new Set(this.changed);
        const firstMutation = this.mutations.length;
        await this.connection.query(`SAVEPOINT ${name}`);
        try {
            const result = await work(this);
            await this.flushWrites();
            await this.connection.query(`RELEASE SAVEPOINT ${name}`);
            return result;
        } catch (error) {
            this.mutations.splice(firstMutation);
            this.changed.clear();
            changed.forEach(resource => this.changed.add(resource));
            try { await this.connection.query(`ROLLBACK TO SAVEPOINT ${name}`); }
            catch { this.aborted = error; }
            throw error;
        }
    }

    async flush() {
        if (this.aborted) throw this.aborted;
        await this.flushWrites();
        for (const resource of [...this.changed].sort()) {
            await this.connection.execute('UPDATE hvn_resource_revisions SET revision = revision + 1 WHERE resource = ?', [resource]);
        }
    }
}

export const db = {
    collection(name: string) {
        if (!isResource(name)) throw new Error('Unknown record collection.');
        return new Collection(name);
    },
    batch: () => new Batch(),
    withActivity<T>(work: () => Promise<T>) {
        return db.runTransaction(tx => transactionScope.run(tx, work));
    },
    async runTransaction<T>(work: (transaction: Transaction) => Promise<T> | T): Promise<T> {
        const current = transactionScope.getStore();
        if (current) return current.nested(work);
        const committed = await withTransaction(async connection => {
            const tx = new Transaction(connection);
            const result = await work(tx);
            await tx.flush();
            return { result, changed: tx.changed.size > 0 };
        });
        if (committed.changed) void pollRevisions();
        return committed.result;
    },
};

export async function getRevisions(executor: Executor = executorForRead()): Promise<RevisionMap> {
    const [rows] = await executor.execute<RowDataPacket[]>('SELECT resource, revision FROM hvn_resource_revisions');
    return Object.fromEntries(rows.map(row => [row.resource, String(row.revision)]));
}

const listeners = new Set<(revisions: RevisionMap) => void>();
let timer: ReturnType<typeof setInterval> | undefined;
let polling = false;

async function pollRevisions() {
    if (polling || !listeners.size) return;
    polling = true;
    try {
        const revisions = await getRevisions();
        for (const listener of listeners) listener(revisions);
    } catch {
        // Retain the last successful view. The next poll retries.
    } finally {
        polling = false;
    }
}

export function subscribeRevisions(listener: (revisions: RevisionMap) => void) {
    listeners.add(listener);
    if (!timer) {
        timer = setInterval(() => { void pollRevisions(); }, 2000);
        timer.unref();
    }
    void pollRevisions();
    return () => {
        listeners.delete(listener);
        if (!listeners.size && timer) {
            clearInterval(timer);
            timer = undefined;
        }
    };
}

function listenToChanges(keys: Resource[], reload: () => Promise<void>, onError: (error: Error) => void) {
    let seen: string | undefined;
    let running = false;
    return subscribeRevisions(revisions => {
        const revision = keys.map(key => revisions[key]).join(':');
        if (running || seen === revision) return;
        running = true;
        void reload().then(() => { seen = revision; }, onError).finally(() => { running = false; });
    });
}
