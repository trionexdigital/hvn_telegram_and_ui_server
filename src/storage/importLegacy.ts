import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { RowDataPacket } from 'mysql2/promise';
import { legacyParameters } from '../core/auth/passwords';
import { normalizeEmail, normalizeTelegram } from '../features/users/userService';
import { checkSchema, mysqlPool, withTransaction } from '../storage/mysql';
import { isResource, Resource, resources } from '../storage/resources';
import { DocumentData, encode, Timestamp } from '../storage/values';

type SourceAccount = {
    localId?: string; uid?: string; email?: string; disabled?: boolean; photoUrl?: string;
    passwordHash?: string; salt?: string;
    providerUserInfo?: { providerId?: string }[];
};
type SourceDocument = { name?: string; id?: string; fields?: Record<string, unknown> };
type Credential = { hash: Buffer; salt: Buffer };
type Dataset = { collections: Map<Resource, Map<string, DocumentData>>; credentials: Map<string, Credential> };

function fail(message: string): never { throw new Error(message); }

function date(value: unknown) {
    if (typeof value !== 'string') return fail('Invalid source timestamp.');
    const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
    if (!match) return fail('Invalid source timestamp.');
    return new Timestamp(Date.parse(match[1] + match[3]) / 1000, Number((match[2] ?? '').padEnd(9, '0')));
}

function mapFields(fields: Record<string, unknown>) {
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return fail('Invalid document fields.');
    return Object.fromEntries(Object.entries(fields).map(([key, value]) => {
        if (['__proto__','prototype','constructor','$date','$op'].includes(key)) return fail('Reserved field in source document.');
        return [key, valueOf(value)];
    }));
}

function valueOf(wrapped: unknown): unknown {
    if (!wrapped || typeof wrapped !== 'object' || Array.isArray(wrapped) || Object.keys(wrapped).length !== 1) {
        return fail('Invalid typed source value.');
    }
    const [type, value] = Object.entries(wrapped)[0];
    switch (type) {
        case 'nullValue': return null;
        case 'booleanValue': if (typeof value === 'boolean') return value; break;
        case 'stringValue': if (typeof value === 'string') return value; break;
        case 'integerValue': {
            const parsed = Number(value);
            if (/^-?\d+$/.test(String(value)) && Number.isSafeInteger(parsed)) return parsed;
            break;
        }
        case 'doubleValue': if (typeof value === 'number' && Number.isFinite(value)) return value; break;
        case 'timestampValue': return date(value);
        case 'arrayValue': {
            const data = value?.values ?? [];
            if (Array.isArray(data)) return data.map(valueOf);
            break;
        }
        case 'mapValue': return mapFields(value?.fields ?? {});
        case 'bytesValue':
        case 'geoPointValue':
        case 'referenceValue': return { $sourceType: type, value };
    }
    return fail('Unsupported typed source value: ' + type);
}

const keyPattern = /^[^/\x00-\x1f]{1,220}$/;
function documentId(document: SourceDocument, resource: Resource) {
    if (document.name !== undefined && (typeof document.name !== 'string' ||
        document.name.split('/').slice(-2, -1)[0] !== resource ||
        !/^projects\/[^/]+\/databases\/[^/]+\/documents\/[^/]+\/[^/]+$/.test(document.name))) {
        return fail('Unexpected document path in ' + resource + '.');
    }
    const id = document.name?.split('/').pop() ?? document.id;
    if (!id || !keyPattern.test(id) || (document.id !== undefined && document.id !== id)) return fail('Invalid record ID in ' + resource + '.');
    return id;
}

function bytes(value: unknown, field: string) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(value) || value.replace(/=+$/, '').length % 4 === 1) {
        return fail('Missing or invalid account ' + field + '.');
    }
    const parsed = Buffer.from(value, 'base64');
    if (!parsed.length || parsed.length > 1024) return fail('Invalid account ' + field + ' size.');
    return parsed;
}

export function prepareImport(raw: unknown, auth: unknown): Dataset {
    const source = (raw as { collections?: Record<string, unknown> })?.collections;
    const accounts = (auth as { users?: SourceAccount[] })?.users;
    if (!source || !Array.isArray(accounts)) return fail('Supply typed document collections and an Auth users export.');
    const collections = new Map<Resource, Map<string, DocumentData>>();
    for (const resource of Object.keys(source)) if (!isResource(resource)) return fail('Unexpected source collection: ' + resource);
    for (const name of Object.keys(resources) as Resource[]) {
        const rows = source[name];
        if (!Array.isArray(rows)) return fail('Missing collection in source manifest: ' + name);
        const mapped = new Map<string, DocumentData>();
        for (const [index, document] of (rows as SourceDocument[]).entries()) {
            try {
                const id = documentId(document, name);
                if (mapped.has(id)) return fail('Duplicate record ID.');
                const data = mapFields(document.fields ?? {});
                if (typeof data.id === 'string' && data.id !== id) return fail('Conflicting embedded record ID.');
                mapped.set(id, data);
            } catch (error) {
                return fail(`${name} record #${index + 1}: ${(error as Error).message}`);
            }
        }
        collections.set(name, mapped);
    }

    const users = collections.get('users')!;
    const emails = new Set<string>();
    const telegramNames = new Set<string>();
    for (const [id, profile] of users) {
        if (profile.uid !== id || typeof profile.displayName !== 'string' || !profile.displayName.trim() ||
            profile.displayName.length > 200 || !['admin', 'employee'].includes(profile.role) ||
            typeof profile.email !== 'string' || !profile.email.trim() || profile.email.length > 320) {
            return fail('Invalid or incomplete user profile. Resolve source records before importing.');
        }
        profile.id = id;
        profile.email = normalizeEmail(profile.email);
        profile.telegramUsername = normalizeTelegram(profile.telegramUsername);
        if (emails.has(profile.email) || (profile.telegramUsername && telegramNames.has(profile.telegramUsername))) {
            return fail('Duplicate normalized email or Telegram username.');
        }
        emails.add(profile.email);
        if (profile.telegramUsername) telegramNames.add(profile.telegramUsername);
    }

    const credentials = new Map<string, Credential>();
    const seen = new Set<string>();
    for (const [index, account] of accounts.entries()) {
        const uid = account.localId ?? account.uid;
        if (!uid || !keyPattern.test(uid) || seen.has(uid)) return fail('Invalid or duplicate Auth UID at account #' + (index + 1) + '.');
        seen.add(uid);
        const profile = users.get(uid);
        if (!profile) {
            // Existing access requires a profile. Preserve orphaned accounts as disabled identities.
            const email = account.email ? normalizeEmail(account.email) : null;
            if (email && emails.has(email)) return fail('An orphaned Auth email overlaps another profile.');
            if (email) emails.add(email);
            users.set(uid, { id: uid, uid, email, displayName: '', role: 'employee', disabled: true, orphaned: true });
            continue;
        }
        if (account.email && normalizeEmail(account.email) !== profile.email) return fail('Profile and Auth account emails disagree.');
        if (typeof account.photoUrl === 'string' && account.photoUrl.startsWith('https://')) profile.photoURL = account.photoUrl;
        if (account.disabled === true || profile.disabled === true) profile.disabled = true;
        if (profile.disabled) continue;
        try {
            if (!account.email) fail('Missing web account email.');
            const hash = bytes(account.passwordHash, 'password hash');
            const salt = bytes(account.salt, 'password salt');
            if (hash.length !== legacyParameters().signer.length) fail('The password hash does not match the project hash parameters.');
            credentials.set(uid, { hash, salt });
        } catch (error) {
            return fail(`Auth account #${index + 1}: ${(error as Error).message}`);
        }
    }
    for (const [uid, user] of users) {
        if (!seen.has(uid) && !user.telegramUsername && !user.disabled) return fail('An enabled user is missing both an Auth record and a Telegram identity.');
    }
    if (users.size && ![...users].some(([uid, user]) => user.role === 'admin' && credentials.has(uid))) {
        return fail('At least one enabled web administrator is required.');
    }
    return { collections, credentials };
}

function sorted(value: any): any {
    if (Array.isArray(value)) return value.map(sorted);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])]));
}

function canonical(value: unknown) { return JSON.stringify(sorted(encode(value))); }
function report(dataset: Dataset) {
    const output = Object.fromEntries([...dataset.collections].map(([resource, records]) => {
        const hash = createHash('sha256');
        for (const id of [...records.keys()].sort()) hash.update(canonical([id, records.get(id)]) + '\n');
        return [resource, { count: records.size, sha256: hash.digest('hex') }];
    }));
    return { resources: output, webCredentials: dataset.credentials.size };
}

async function transfer(dataset: Dataset, apply: boolean) {
    const match = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);
    await checkSchema();
    await withTransaction(async connection => {
        for (const [resource, records] of dataset.collections) {
            const [result] = await connection.execute<RowDataPacket[]>(
                `SELECT record_key, payload FROM ${resources[resource]} ORDER BY record_key` + (apply ? ' FOR UPDATE' : ''));
            const existing = new Map(result.map(row => [row.record_key as string,
                canonical(typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload)]));
            for (const key of existing.keys()) if (!records.has(key)) fail('Target has additional records in ' + resource + '.');
            let changes = false;
            for (const [key, value] of records) {
                const json = canonical(value);
                const old = existing.get(key);
                if (old !== undefined && old !== json) fail('Target data does not match the export in ' + resource + '.');
                if (old === undefined) {
                    if (!apply) fail('Target records are missing in ' + resource + '.');
                    await connection.execute(`INSERT INTO ${resources[resource]} (record_key,payload) VALUES (?,CAST(? AS JSON))`, [key, json]);
                    changes = true;
                }
            }
            if (changes) await connection.execute('UPDATE hvn_resource_revisions SET revision = revision + 1 WHERE resource = ?', [resource]);
        }
        const [rows] = await connection.execute<RowDataPacket[]>(
            'SELECT user_id, algorithm, password_hash, password_salt FROM hvn_credentials' + (apply ? ' FOR UPDATE' : ''));
        const existing = new Map(rows.map(row => [row.user_id, row]));
        for (const key of existing.keys()) if (!dataset.credentials.has(key)) fail('Target has additional credentials.');
        for (const [uid, credential] of dataset.credentials) {
            const row = existing.get(uid);
            if (row && (row.algorithm !== 'legacy_scrypt' || !match(row.password_hash, credential.hash) ||
                !match(row.password_salt, credential.salt))) fail('Target credentials do not match the export.');
            if (!row) {
                if (!apply) fail('Target credentials are missing.');
                await connection.execute(
                    "INSERT INTO hvn_credentials (user_id,algorithm,password_hash,password_salt) VALUES (?, 'legacy_scrypt', ?, ?)",
                    [uid, credential.hash, credential.salt]);
            }
        }
    });
}

async function main(args: string[]) {
    const [mode, documents, accounts, ...extra] = args;
    if (!['--dry-run','--apply','--verify'].includes(mode) || !documents || !accounts || extra.length) {
        fail('Usage: npm run import:legacy -- --dry-run|--apply|--verify DOCUMENTS.json AUTH.json');
    }
    const dataset = prepareImport(JSON.parse(await readFile(documents, 'utf8')), JSON.parse(await readFile(accounts, 'utf8')));
    if (mode !== '--dry-run') {
        try { await transfer(dataset, mode === '--apply'); }
        finally { await mysqlPool().end(); }
    }
    console.log(JSON.stringify(report(dataset), null, 2));
}

if (require.main === module) {
    void main(process.argv.slice(2)).catch(error => {
        const known = error as Error & { code?: string };
        console.error(known.code ?? (known instanceof SyntaxError ? 'Invalid export JSON.' : known.message));
        process.exitCode = 1;
    });
}
