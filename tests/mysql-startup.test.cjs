const assert = require('node:assert/strict');
const { test } = require('node:test');
const mysql = require('mysql2/promise');
const timers = require('node:timers/promises');

function setup(t, execute, timeout) {
    Object.assign(process.env, {
        MYSQL_DB_HOST_IP: '127.0.0.1',
        MYSQL_DB_PORT: '3306',
        MYSQL_DB_NAME: 'hvn_test_startup',
        MYSQL_DB_USER: 'test-user',
        MYSQL_DB_PASSWORD: 'test-password',
        MYSQL_DB_CONN_COUNT: '5',
        MYSQL_DB_TLS_MODE: 'verify-identity',
        MYSQL_DB_TLS_CA_FILE: '',
        MYSQL_DB_CONNECT_TIMEOUT_MS: timeout,
        HVN_TEST_MYSQL_INSECURE: '0',
        FILE_LOG: 'DISABLED',
    });
    const createPool = t.mock.method(mysql, 'createPool', () => ({ execute }));
    const delay = t.mock.method(timers, 'setTimeout', async () => {});
    const modulePath = require.resolve('../dist/storage/mysql');
    delete require.cache[modulePath];
    return { ...require(modulePath), createPool, delay };
}

test('startup retries a transient timeout and verifies the schema with the same pool', async t => {
    const execute = t.mock.fn(async () => [[{ version: 4 }]]);
    execute.mock.mockImplementationOnce(async () => {
        throw Object.assign(new Error('Connection timed out.'), { code: 'ETIMEDOUT' });
    });
    const { waitForMySql, createPool, delay } = setup(t, execute, '35000');
    await waitForMySql();
    assert.equal(createPool.mock.callCount(), 1);
    const [options] = createPool.mock.calls[0].arguments;
    assert.equal(options.connectTimeout, 35000);
    assert.equal(options.ssl.verifyIdentity, true);
    assert.equal(execute.mock.callCount(), 2);
    assert.deepEqual(delay.mock.calls.map(call => call.arguments), [[1000]]);
});

test('startup stops after three connection attempts', async t => {
    const execute = t.mock.fn(async () => {
        throw Object.assign(new Error('Connection timed out.'), { code: 'ETIMEDOUT' });
    });
    const { waitForMySql, delay } = setup(t, execute, '30000');
    await assert.rejects(waitForMySql(), /after 3 attempts \(ETIMEDOUT\)/);
    assert.equal(execute.mock.callCount(), 3);
    assert.deepEqual(delay.mock.calls.map(call => call.arguments), [[1000], [2000]]);
});

test('startup reports schema mismatches without retrying', async t => {
    const execute = t.mock.fn(async () => [[{ version: 3 }]]);
    const { waitForMySql, delay } = setup(t, execute, '30000');
    await assert.rejects(waitForMySql(), /Apply HVN migrations 001 through 004/);
    assert.equal(execute.mock.callCount(), 1);
    assert.equal(delay.mock.callCount(), 0);
});
