ALTER TABLE facility.room_import_batch
  ADD COLUMN source_sha256 text,
  ADD CONSTRAINT room_import_batch_source_sha256_check
    CHECK (source_sha256 IS NULL OR source_sha256 ~ '^[0-9a-f]{64}$');

CREATE UNIQUE INDEX room_import_batch_source_sha256_uq
  ON facility.room_import_batch (source_sha256)
  WHERE source_sha256 IS NOT NULL;

ALTER TABLE facility.room_import_row
  ADD COLUMN row_kind text NOT NULL DEFAULT 'room',
  ADD COLUMN source_sheet text,
  ADD COLUMN source_row integer,
  ADD COLUMN room_name text,
  ADD COLUMN capacity integer,
  ADD COLUMN is_inferred boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT room_import_row_kind_check
    CHECK (row_kind IN ('room', 'group', 'review')),
  ADD CONSTRAINT room_import_row_capacity_check
    CHECK (capacity IS NULL OR capacity >= 0),
  ADD CONSTRAINT room_import_row_source_row_check
    CHECK (source_row IS NULL OR source_row > 0);

CREATE UNIQUE INDEX room_import_row_source_uq
  ON facility.room_import_row (batch_id, source_sheet, source_row)
  WHERE source_sheet IS NOT NULL AND source_row IS NOT NULL;

ALTER TABLE facility.room_group ADD COLUMN source_key text;
CREATE UNIQUE INDEX room_group_source_key_uq
  ON facility.room_group (floor_id, source_key)
  WHERE source_key IS NOT NULL;
