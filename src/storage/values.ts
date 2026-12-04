import { isDeepStrictEqual } from 'node:util';

export class Timestamp {
    constructor(readonly seconds: number, readonly nanoseconds: number) {
        if (!Number.isSafeInteger(seconds) || seconds < -62135596800 || seconds > 253402300799 ||
            !Number.isInteger(nanoseconds) || nanoseconds < 0 || nanoseconds >= 1e9) {
            throw new Error('Invalid date.');
        }
    }

    static fromMillis(ms: number) {
        const seconds = Math.floor(ms / 1000);
        return new Timestamp(seconds, Math.floor((ms - seconds * 1000) * 1e6));
    }
    static fromDate(date: Date) { return Timestamp.fromMillis(date.getTime()); }
    static now() { return Timestamp.fromMillis(Date.now()); }
    toMillis() { return this.seconds * 1000 + this.nanoseconds / 1e6; }
    toDate() { return new Date(this.toMillis()); }
    toJSON() { return { $date: [this.seconds, this.nanoseconds] }; }
}

export const FieldValue = {
    serverTimestamp: () => ({ $op: 'now' as const }),
    delete: () => ({ $op: 'delete' as const }),
    arrayUnion: (...values: unknown[]) => ({ $op: 'union' as const, values }),
};

export type DocumentData = Record<string, any>;
export type UpdateData<T> = Partial<T> & DocumentData;

const forbidden = new Set(['__proto__', 'prototype', 'constructor']);
const isMap = (value: unknown): value is DocumentData =>
    value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date) && !(value instanceof Timestamp);

export function decode(value: unknown): any {
    if (Array.isArray(value)) return value.map(decode);
    if (!isMap(value)) return value;
    if (Object.keys(value).length === 1 && Array.isArray(value.$date) && value.$date.length === 2) {
        return new Timestamp(value.$date[0], value.$date[1]);
    }
    return Object.fromEntries(Object.entries(value).map(([key, field]) => {
        if (forbidden.has(key)) throw new Error('Invalid record field.');
        return [key, decode(field)];
    }));
}

export function encode(value: unknown): any {
    if (value instanceof Date) return Timestamp.fromDate(value).toJSON();
    if (value instanceof Timestamp) return value.toJSON();
    if (Array.isArray(value)) return value.map(item => encode(item ?? null));
    if (isMap(value)) return Object.fromEntries(Object.entries(value)
        .filter(([, field]) => field !== undefined)
        .map(([key, field]) => [key, encode(field)]));
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Invalid number.');
    return value;
}

export function fieldAt(data: DocumentData | undefined, path: string) {
    return path.split('.').reduce<any>((value, key) => value != null && Object.prototype.hasOwnProperty.call(value, key)
        ? value[key] : undefined, data);
}

const remove = Symbol('delete field');

function applyValue(old: unknown, value: any, now: Timestamp, merge: boolean): any {
    if (!isMap(value)) {
        if (Array.isArray(value)) return value.map(item => applyValue(undefined, item, now, false));
        return value instanceof Date ? Timestamp.fromDate(value) : value;
    }
    if (value.$op === 'now') return now;
    if (value.$op === 'delete') return remove;
    if (value.$op === 'union' && Array.isArray(value.values)) {
        const result = Array.isArray(old) ? [...old] : [];
        for (const item of value.values) {
            const decoded = applyValue(undefined, item, now, false);
            if (!result.some(existing => isDeepStrictEqual(existing, decoded))) result.push(decoded);
        }
        return result;
    }
    if (Object.prototype.hasOwnProperty.call(value, '$op')) throw new Error('Invalid record operation.');
    const result: DocumentData = merge && isMap(old) ? { ...old } : {};
    for (const [key, field] of Object.entries(value)) {
        if (forbidden.has(key)) throw new Error('Invalid record field.');
        const next = applyValue(result[key], field, now, merge);
        if (next === remove) delete result[key];
        else if (next !== undefined) result[key] = next;
    }
    return result;
}

export function editRecord(before: DocumentData | undefined, fields: DocumentData, kind: 'set' | 'update' | 'merge', now: Timestamp) {
    if (kind !== 'update') return applyValue(before, fields, now, kind === 'merge') as DocumentData;
    const result = { ...before };
    for (const [path, value] of Object.entries(fields)) {
        const keys = path.split('.');
        if (keys.some(key => !key || forbidden.has(key))) throw new Error('Invalid record field.');
        let map = result;
        for (const key of keys.slice(0, -1)) {
            map[key] = isMap(map[key]) ? { ...map[key] } : {};
            map = map[key];
        }
        const key = keys[keys.length - 1];
        const next = applyValue(map[key], value, now, false);
        if (next === remove) delete map[key];
        else if (next !== undefined) map[key] = next;
    }
    return result;
}
