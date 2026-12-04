-- Select the target database in your SQL client before running this file.
CREATE TABLE IF NOT EXISTS hvn_users (
    record_key VARCHAR(220) COLLATE utf8mb4_0900_bin NOT NULL PRIMARY KEY,
    payload JSON NOT NULL,
    revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
    login_email VARCHAR(320) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.email')), 'null')) STORED,
    telegram_name VARCHAR(64) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.telegramUsername')), 'null')) STORED,
    UNIQUE KEY hvn_user_email (login_email),
    UNIQUE KEY hvn_user_telegram (telegram_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS hvn_credentials (
    user_id VARCHAR(220) COLLATE utf8mb4_0900_bin NOT NULL PRIMARY KEY,
    algorithm ENUM('scrypt', 'legacy_scrypt') NOT NULL,
    password_hash VARBINARY(1024) NOT NULL,
    password_salt VARBINARY(1024) NOT NULL,
    CONSTRAINT hvn_credential_user FOREIGN KEY (user_id) REFERENCES hvn_users(record_key) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS hvn_sessions (
    session_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
    user_id VARCHAR(220) COLLATE utf8mb4_0900_bin NOT NULL,
    login_at DATETIME(6) NOT NULL,
    last_activity DATETIME(6) NOT NULL,
    logout_at DATETIME(6) NULL,
    end_reason ENUM('logout', 'idle', 'revoked') NULL,
    KEY hvn_session_user (user_id, logout_at),
    KEY hvn_session_idle (logout_at, last_activity)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS hvn_auth_failures (
    attempt_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    principal_digest BINARY(32) NOT NULL,
    occurred_at DATETIME(6) NOT NULL,
    KEY hvn_auth_failure_recent (principal_digest, occurred_at)
) ENGINE=InnoDB;
