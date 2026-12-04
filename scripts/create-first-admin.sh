#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "$0")/.."
read -rsp 'Password for trionex_digital@app.vipnumberworld.com: ' admin_password
printf '\n' >&2

HVN_BOOTSTRAP_PASSWORD="$admin_password" node -r ts-node/register - <<'NODE'
const { randomUUID } = require('node:crypto');
const { mkdirSync, writeFileSync } = require('node:fs');
const { hashPassword } = require('./src/core/auth/passwords');

async function writeBootstrapSql() {
    const password = process.env.HVN_BOOTSTRAP_PASSWORD;
    if (!password || password.length < 12) throw new Error('Enter a password of at least 12 characters.');

    const email = 'trionex_digital@app.vipnumberworld.com';
    const id = randomUUID();
    const profile = Buffer.from(JSON.stringify({
        id, uid: id, email, displayName: 'trionex_digital', role: 'admin',
    })).toString('hex');
    const { password_hash: hash, password_salt: salt } = await hashPassword(password);
    const sql = `-- Run this in SQLyog. Commit in the same tab only if the final query returns the admin.
USE app_vipnumberworld;
START TRANSACTION;

SET @hvn_users_revision = NULL, @hvn_existing_admins = NULL, @hvn_created_admin = 0;
SELECT revision INTO @hvn_users_revision
FROM hvn_resource_revisions WHERE resource = 'users' FOR UPDATE;

SELECT COUNT(*) INTO @hvn_existing_admins
FROM hvn_users
WHERE JSON_UNQUOTE(JSON_EXTRACT(payload, '$.role')) = 'admin'
   OR login_email = '${email}';

INSERT INTO hvn_users (record_key, payload)
SELECT '${id}', CONVERT(X'${profile}' USING utf8mb4)
WHERE @hvn_users_revision IS NOT NULL AND @hvn_existing_admins = 0;
SET @hvn_created_admin = ROW_COUNT();

INSERT INTO hvn_credentials (user_id, algorithm, password_hash, password_salt)
SELECT '${id}', 'scrypt', X'${hash.toString('hex')}', X'${salt.toString('hex')}'
WHERE @hvn_created_admin = 1;

UPDATE hvn_resource_revisions SET revision = revision + 1
WHERE resource = 'users' AND @hvn_created_admin = 1;

SELECT u.login_email, JSON_UNQUOTE(JSON_EXTRACT(u.payload, '$.role')) AS role
FROM hvn_users u JOIN hvn_credentials c ON c.user_id = u.record_key
WHERE u.record_key = '${id}' AND @hvn_created_admin = 1;
`;

    mkdirSync('.local-tools', { recursive: true });
    writeFileSync('.local-tools/create-first-admin.sql', sql, { flag: 'wx', mode: 0o600 });
    console.log('Generated .local-tools/create-first-admin.sql');
}

writeBootstrapSql().catch(error => {
    console.error(error.code === 'EEXIST'
        ? 'The SQL file already exists. Use that file or move it before generating another.'
        : error.message);
    process.exitCode = 1;
});
NODE
