import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { createPool, Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { logger } from '../core/logger/logger';

const STARTUP_ATTEMPTS = 3;
const transientConnectionErrors = new Set([
    'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'PROTOCOL_CONNECTION_LOST',
]);

let sharedPool: Pool | undefined;

export function mysqlPool() {
    if (sharedPool) return sharedPool;
    const { MYSQL_DB_HOST_IP: host, MYSQL_DB_NAME: database, MYSQL_DB_USER: user,
        MYSQL_DB_PASSWORD: password, MYSQL_DB_TLS_CA_FILE: caFile,
        MYSQL_DB_TLS_MODE: tlsMode = 'verify-identity' } = process.env;
    const port = Number(process.env.MYSQL_DB_PORT ?? 3306);
    const connectionLimit = Number(process.env.MYSQL_DB_CONN_COUNT ?? 5);
    const connectTimeout = Number(process.env.MYSQL_DB_CONNECT_TIMEOUT_MS ?? 30_000);
    if (!host || !database || !user || !password || !Number.isInteger(port) || port < 1 || port > 65535 ||
        !Number.isInteger(connectionLimit) || connectionLimit < 1 || connectionLimit > 5) {
        throw new Error('Invalid MySQL configuration.');
    }
    if (!Number.isInteger(connectTimeout) || connectTimeout < 1 || connectTimeout > 120_000) {
        throw new Error('MYSQL_DB_CONNECT_TIMEOUT_MS must be an integer from 1 to 120000.');
    }
    if (tlsMode !== 'verify-identity' && tlsMode !== 'disabled') {
        throw new Error('MYSQL_DB_TLS_MODE must be verify-identity or disabled.');
    }
    const localTest = process.env.NODE_ENV === 'test' && ['127.0.0.1', '::1', 'localhost'].includes(host) &&
        /^hvn_test_[a-z0-9_]+$/.test(database) && process.env.HVN_TEST_MYSQL_INSECURE === '1';
    sharedPool = createPool({
        host, port, database, user, password, connectionLimit,
        waitForConnections: true, queueLimit: 100, connectTimeout,
        enableKeepAlive: true, charset: 'utf8mb4', timezone: 'Z', dateStrings: true,
        supportBigNumbers: true, bigNumberStrings: true,
        ssl: tlsMode === 'disabled' || localTest ? undefined : { rejectUnauthorized: true, verifyIdentity: true, minVersion: 'TLSv1.2',
            ...(caFile ? { ca: readFileSync(caFile) } : {}) },
    });
    return sharedPool;
}

export async function withTransaction<T>(work: (connection: PoolConnection) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
        const connection = await mysqlPool().getConnection();
        try {
            await connection.beginTransaction();
            const result = await work(connection);
            await connection.commit();
            return result;
        } catch (error) {
            await connection.rollback().catch(() => undefined);
            if (attempt >= 2 || (error as NodeJS.ErrnoException)?.code !== 'ER_LOCK_DEADLOCK') throw error;
        } finally {
            connection.release();
        }
    }
}

export async function checkSchema() {
    try {
        const [rows] = await mysqlPool().execute<RowDataPacket[]>('SELECT MAX(version) AS version FROM hvn_schema_migrations');
        if (Number(rows[0]?.version) !== 4) throw new Error('Apply HVN migrations 001 through 004 before starting.');
    } catch (error) {
        const connectionError = error as NodeJS.ErrnoException;
        if (connectionError.code === 'HANDSHAKE_SSL_ERROR') {
            throw new Error(`MySQL TLS handshake failed (${connectionError.message}). Check the trusted CA file and certificate name.`);
        }
        throw error;
    }
}

export async function waitForMySql() {
    for (let attempt = 1; ; attempt++) {
        try {
            await checkSchema();
            return;
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code ?? '';
            if (!transientConnectionErrors.has(code)) throw error;
            if (attempt === STARTUP_ATTEMPTS) {
                throw new Error(`MySQL startup connection failed after ${attempt} attempts (${code}). Check the configured MySQL host, port, and network connection.`);
            }
            logger.warn(`MySQL startup connection failed (${code}). Retrying (${attempt + 1}/${STARTUP_ATTEMPTS}).`);
            await delay(attempt * 1000);
        }
    }
}
