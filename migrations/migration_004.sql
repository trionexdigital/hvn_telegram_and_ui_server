CREATE TABLE IF NOT EXISTS hvn_resource_revisions (
    resource VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
    revision BIGINT UNSIGNED NOT NULL DEFAULT 0
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS hvn_operations (
    actor_id VARCHAR(220) COLLATE utf8mb4_0900_bin NOT NULL,
    operation_id VARCHAR(80) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    fingerprint CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    created_at DATETIME(6) NOT NULL DEFAULT (UTC_TIMESTAMP(6)),
    PRIMARY KEY (actor_id, operation_id),
    KEY hvn_operations_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS hvn_schema_migrations (
    version INT UNSIGNED NOT NULL PRIMARY KEY,
    completed_at DATETIME(6) NOT NULL DEFAULT (UTC_TIMESTAMP(6))
) ENGINE=InnoDB;

INSERT IGNORE INTO hvn_resource_revisions (resource) VALUES
('numbers'), ('sales'), ('prebookings'), ('deletedNumbers'), ('dealerPurchases'), ('dealerSales'), ('dealerDeletes'), ('dealers'), ('salesVendors'), ('salesPayments'), ('dealerPayments'), ('basic'), ('premium'), ('basicPremiumVendors'), ('basicPremiumSales'), ('basicPremiumDeletes'), ('basicPremiumPayments'), ('reminders'), ('activities'), ('users');

INSERT IGNORE INTO hvn_schema_migrations (version) VALUES (4);
