# HVN MySQL deployment and data transfer

The web app connects to the local Express backend through its own Next.js origin. The backend uses a single MySQL pool for the web API, Telegram bot, and background jobs. Run one production bot polling process.

## Configuration

- Use MySQL 8 with InnoDB and a runtime account restricted to the HVN tables. The default `MYSQL_DB_TLS_MODE=verify-identity` verifies the certificate and hostname. Set `MYSQL_DB_HOST_IP` to the certificate's DNS name or an IP listed on the certificate. For a private CA, set `MYSQL_DB_TLS_CA_FILE` to its trusted PEM. Set `MYSQL_DB_TLS_MODE=disabled` for a direct unencrypted connection when the server permits it.
- Configure the backend using [.env.example](../.env.example). Rotate the password previously shared for this migration, store the replacement in the deployment secret store, and keep the connection limit at five. Use an independent, randomly generated session secret.
- Set the web server's `HVN_BACKEND_URL` to the private Express address. Set `HVN_WEB_ORIGIN` on Express to the exact public HTTPS origin. Keep the backend private. The web host must support streaming HTTP responses and pass `Set-Cookie` through.
- For local development, use an isolated database, run `npm run dev` in both projects, and open `http://localhost:9002`. The backend's development command accepts this loopback origin alongside the configured HTTPS origin. It starts the web API by default. To test Telegram polling and scheduled jobs locally, set `HVN_DEV_ENABLE_BACKGROUND_JOBS=1` and use a separate development bot token and group mappings.
- The MySQL connection timeout defaults to 30 seconds per attempt. Set `MYSQL_DB_CONNECT_TIMEOUT_MS` to override it. Startup retries transient connection failures up to three total attempts. If all attempts fail, verify the database host and port are reachable from the machine running the backend.
- Build each app independently with `npm ci` and `npm run build`. Keep existing Telegram token and group mappings. The web app needs only the backend URL. Configure active deployments without the previous provider keys.

## Apply the schema manually

Use a separate migration account and select the intended database in your SQL client. For example, use a TLS-verified MySQL client and run these commands from the backend repository.

```sql
SOURCE migrations/migration_001.sql;
SOURCE migrations/migration_002.sql;
SOURCE migrations/migration_003.sql;
SOURCE migrations/migration_004.sql;
```

Review every result before applying the next file. The scripts create only `hvn_` tables. The backend verifies schema version 4 before starting. Confirm the SQL account can create the tables and the runtime account can read and write the new tables. Keep SQL client settings and passwords outside the repository.

## Prepare the export

Get an Auth JSON export with password hashes and salts, the source project's scrypt parameters, and a complete typed document export. Preserve UID, disabled state, and the raw password metadata. Pass the four `HVN_LEGACY_SCRYPT_*` values privately to the backend and importer. The signer key and exported hashes are sensitive.

For the document input, assemble `{"collections": {"numbers": [...], "users": [...]}}` with every resource in `src/storage/resources.ts`, including empty arrays. Each array contains the original typed REST `Document` objects from all pages of its collection. Preserve `name` and `fields`. The REST collection list supports page tokens and a common read timestamp. Capture the authoritative data after freezing legacy writers. Managed Cloud Storage backup files use a different representation and need conversion to typed documents before loading. [Firestore typed document format](https://firebase.google.com/docs/firestore/reference/rest/v1/projects.databases.documents#Document) · [Firebase Auth export](https://firebase.google.com/docs/cli/auth)

```powershell
npm run build
npm run import:legacy -- --dry-run D:\secure\documents.json D:\secure\auth.json
npm run import:legacy -- --apply D:\secure\documents.json D:\secure\auth.json
npm run import:legacy -- --verify D:\secure\documents.json D:\secure\auth.json
```

Dry-run validates the source without contacting MySQL. Apply uses one MySQL transaction and accepts an identical replay before opening production traffic. Verify reconciles the target rows and credentials against the same export. Compare resource counts and checksums printed by each pass. Resolve missing hashes, unexpected collections, duplicate normalized identities, orphaned access mappings, or divergent data before opening traffic. After the first successful sign-in, that account's credential will intentionally differ from the export.

## Cutover and checks

1. Rehearse the full import in a fresh database. Run `npm test` in each repo. Run `npm run test:mysql` in the backend with `NODE_ENV=test`, `HVN_TEST_MYSQL_INSECURE=1`, loopback MySQL, and a fresh database named `hvn_test_*`. The integration test uses synthetic accounts and never starts Telegram polling.
2. Back up the live MySQL target. Take the web app and bot into maintenance. Shut down old workers and block writes from legacy browser clients and service accounts. Keep source access available to the authorized export operator until the final export and reconciliation finish.
3. Run the numbered SQL files, dry-run, apply, and verify on the final exports. Compare counts, IDs, lifecycle history, billing status, and sent and pending queue state. Keep an encrypted, access-controlled recovery copy. Start the new backend and Next.js app after the import succeeds.
4. Verify an administrator and an employee can sign in with their existing passwords, see the correct records, sign out, and perform the same actions in both surfaces. Verify billing, reminder and RTP jobs, and pending Telegram delivery. Old browser sessions will sign in again on the new version.
5. If verification fails before opening writes, stop the new services and restore the legacy deployment and access together. If MySQL has accepted new writes, preserve the MySQL data and repair forward before replacing the deployment. Retire the old services and credentials after acceptance.
