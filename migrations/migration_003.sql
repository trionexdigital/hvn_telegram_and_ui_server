CREATE TABLE IF NOT EXISTS hvn_reminders (
    record_key VARCHAR(220) COLLATE utf8mb4_0900_bin NOT NULL PRIMARY KEY,
    payload JSON NOT NULL,
    revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
    record_status VARCHAR(24) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.status')), 'null')) STORED,
    serial_no VARCHAR(32) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.srNo')), 'null')) STORED,
    KEY hvn_record_status (record_status),
    KEY hvn_serial_no (serial_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS hvn_activities (
    record_key VARCHAR(220) COLLATE utf8mb4_0900_bin NOT NULL PRIMARY KEY,
    payload JSON NOT NULL,
    revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
    queue_status VARCHAR(24) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.notificationStatus')), 'null')) STORED,
    serial_no VARCHAR(32) GENERATED ALWAYS AS (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.srNo')), 'null')) STORED,
    KEY hvn_queue_status (queue_status),
    KEY hvn_serial_no (serial_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
