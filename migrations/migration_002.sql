CREATE TABLE IF NOT EXISTS hvn_numbers (
    record_key VARCHAR(220) COLLATE utf8mb4_0900_bin NOT NULL PRIMARY KEY,
    payload JSON NOT NULL,
    revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
    mobile VARCHAR(32) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.mobile')), 'null')) STORED,
    assigned_name VARCHAR(200) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.assignedTo')), 'null')) STORED,
    serial_no VARCHAR(32) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.srNo')), 'null')) STORED,
    record_status VARCHAR(24) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.status')), 'null')) STORED,
    KEY hvn_mobile (mobile),
    KEY hvn_assigned_name (assigned_name),
    KEY hvn_serial_no (serial_no),
    KEY hvn_record_status (record_status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS hvn_sales (
    record_key VARCHAR(220) COLLATE utf8mb4_0900_bin NOT NULL PRIMARY KEY,
    payload JSON NOT NULL,
    revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
    mobile VARCHAR(32) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.mobile')), 'null')) STORED,
    original_assigned_name VARCHAR(200) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.originalNumberData.assignedTo')), 'null')) STORED,
    serial_no VARCHAR(32) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.srNo')), 'null')) STORED,
    KEY hvn_mobile (mobile),
    KEY hvn_original_assigned_name (original_assigned_name),
    KEY hvn_serial_no (serial_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS hvn_prebookings (
    record_key VARCHAR(220) COLLATE utf8mb4_0900_bin NOT NULL PRIMARY KEY,
    payload JSON NOT NULL,
    revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
    mobile VARCHAR(32) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.mobile')), 'null')) STORED,
    original_assigned_name VARCHAR(200) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.originalNumberData.assignedTo')), 'null')) STORED,
    serial_no VARCHAR(32) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.srNo')), 'null')) STORED,
    KEY hvn_mobile (mobile),
    KEY hvn_original_assigned_name (original_assigned_name),
    KEY hvn_serial_no (serial_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS hvn_deleted_numbers (
    record_key VARCHAR(220) COLLATE utf8mb4_0900_bin NOT NULL PRIMARY KEY,
    payload JSON NOT NULL,
    revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
    mobile VARCHAR(32) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.mobile')), 'null')) STORED,
    original_assigned_name VARCHAR(200) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.originalNumberData.assignedTo')), 'null')) STORED,
    KEY hvn_mobile (mobile),
    KEY hvn_original_assigned_name (original_assigned_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS hvn_dealer_purchases (
    record_key VARCHAR(220) COLLATE utf8mb4_0900_bin NOT NULL PRIMARY KEY,
    payload JSON NOT NULL,
    revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
    mobile VARCHAR(32) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.mobile')), 'null')) STORED,
    creator_id VARCHAR(220) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.createdBy')), 'null')) STORED,
    serial_no VARCHAR(32) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.srNo')), 'null')) STORED,
    KEY hvn_mobile (mobile),
    KEY hvn_creator_id (creator_id),
    KEY hvn_serial_no (serial_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS hvn_dealer_sales (
    record_key VARCHAR(220) COLLATE utf8mb4_0900_bin NOT NULL PRIMARY KEY,
    payload JSON NOT NULL,
    revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
    creator_id VARCHAR(220) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.createdBy')), 'null')) STORED,
    KEY hvn_creator_id (creator_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS hvn_dealer_deletes (
    record_key VARCHAR(220) COLLATE utf8mb4_0900_bin NOT NULL PRIMARY KEY,
    payload JSON NOT NULL,
    revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
    deleted_by VARCHAR(200) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.deletedBy')), 'null')) STORED,
    KEY hvn_deleted_by (deleted_by)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS hvn_dealers (
    record_key VARCHAR(220) COLLATE utf8mb4_0900_bin NOT NULL PRIMARY KEY,
    payload JSON NOT NULL,
    revision BIGINT UNSIGNED NOT NULL DEFAULT 1
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS hvn_sales_vendors (
    record_key VARCHAR(220) COLLATE utf8mb4_0900_bin NOT NULL PRIMARY KEY,
    payload JSON NOT NULL,
    revision BIGINT UNSIGNED NOT NULL DEFAULT 1
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS hvn_sales_payments (
    record_key VARCHAR(220) COLLATE utf8mb4_0900_bin NOT NULL PRIMARY KEY,
    payload JSON NOT NULL,
    revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
    creator_id VARCHAR(220) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.createdBy')), 'null')) STORED,
    serial_no VARCHAR(32) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.srNo')), 'null')) STORED,
    KEY hvn_creator_id (creator_id),
    KEY hvn_serial_no (serial_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS hvn_dealer_payments (
    record_key VARCHAR(220) COLLATE utf8mb4_0900_bin NOT NULL PRIMARY KEY,
    payload JSON NOT NULL,
    revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
    creator_id VARCHAR(220) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.createdBy')), 'null')) STORED,
    serial_no VARCHAR(32) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.srNo')), 'null')) STORED,
    KEY hvn_creator_id (creator_id),
    KEY hvn_serial_no (serial_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS hvn_basic (
    record_key VARCHAR(220) COLLATE utf8mb4_0900_bin NOT NULL PRIMARY KEY,
    payload JSON NOT NULL,
    revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
    mobile VARCHAR(32) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.mobile')), 'null')) STORED,
    creator_id VARCHAR(220) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.createdBy')), 'null')) STORED,
    serial_no VARCHAR(32) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.srNo')), 'null')) STORED,
    KEY hvn_mobile (mobile),
    KEY hvn_creator_id (creator_id),
    KEY hvn_serial_no (serial_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS hvn_premium (
    record_key VARCHAR(220) COLLATE utf8mb4_0900_bin NOT NULL PRIMARY KEY,
    payload JSON NOT NULL,
    revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
    mobile VARCHAR(32) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.mobile')), 'null')) STORED,
    creator_id VARCHAR(220) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.createdBy')), 'null')) STORED,
    serial_no VARCHAR(32) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.srNo')), 'null')) STORED,
    KEY hvn_mobile (mobile),
    KEY hvn_creator_id (creator_id),
    KEY hvn_serial_no (serial_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS hvn_basic_premium_vendors (
    record_key VARCHAR(220) COLLATE utf8mb4_0900_bin NOT NULL PRIMARY KEY,
    payload JSON NOT NULL,
    revision BIGINT UNSIGNED NOT NULL DEFAULT 1
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS hvn_basic_premium_sales (
    record_key VARCHAR(220) COLLATE utf8mb4_0900_bin NOT NULL PRIMARY KEY,
    payload JSON NOT NULL,
    revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
    creator_id VARCHAR(220) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.createdBy')), 'null')) STORED,
    KEY hvn_creator_id (creator_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS hvn_basic_premium_deletes (
    record_key VARCHAR(220) COLLATE utf8mb4_0900_bin NOT NULL PRIMARY KEY,
    payload JSON NOT NULL,
    revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
    creator_id VARCHAR(220) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.createdBy')), 'null')) STORED,
    KEY hvn_creator_id (creator_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS hvn_basic_premium_payments (
    record_key VARCHAR(220) COLLATE utf8mb4_0900_bin NOT NULL PRIMARY KEY,
    payload JSON NOT NULL,
    revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
    creator_id VARCHAR(220) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.createdBy')), 'null')) STORED,
    serial_no VARCHAR(32) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.srNo')), 'null')) STORED,
    KEY hvn_creator_id (creator_id),
    KEY hvn_serial_no (serial_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
