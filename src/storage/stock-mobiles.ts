import type { RowDataPacket } from 'mysql2/promise';
import type { Transaction } from './records';
import { resources, type Resource } from './resources';

export const stockMobileResources = new Set<Resource>(['numbers', 'prebookings', 'sales', 'dealerPurchases', 'basic', 'premium']);

export async function lockStockMobileWrites(tx: Transaction) {
    // Hold the shared inventory revision row until the duplicate check and all writes commit.
    const [rows] = await tx.connection.execute<RowDataPacket[]>(
        'SELECT revision FROM hvn_resource_revisions WHERE resource = ? FOR UPDATE', ['numbers']);
    if (!rows.length) throw new Error('Inventory revision tracking is unavailable.');
}

export async function existingStockMobiles(
    tx: Transaction,
    mobiles: string[],
    replaced: ReadonlySet<string> = new Set(),
    includeDeleted = false,
) {
    const existing = new Set<string>();
    if (!mobiles.length) return existing;
    const placeholders = mobiles.map(() => '?').join(', ');
    const collections = [...stockMobileResources];
    if (includeDeleted) collections.push('deletedNumbers');
    for (const resource of collections) {
        const [rows] = await tx.connection.execute<(RowDataPacket & { record_key: string; mobile: string })[]>(
            `SELECT record_key, mobile FROM ${resources[resource]} WHERE mobile IN (${placeholders}) FOR UPDATE`, mobiles);
        for (const row of rows) {
            if (!replaced.has(resource + '/' + row.record_key)) existing.add(row.mobile);
        }
    }
    return existing;
}
