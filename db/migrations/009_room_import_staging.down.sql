DROP INDEX IF EXISTS facility.room_group_source_key_uq;
ALTER TABLE facility.room_group DROP COLUMN IF EXISTS source_key;
DROP INDEX IF EXISTS facility.room_import_row_source_uq;
ALTER TABLE facility.room_import_row
  DROP CONSTRAINT IF EXISTS room_import_row_source_row_check,
  DROP CONSTRAINT IF EXISTS room_import_row_capacity_check,
  DROP CONSTRAINT IF EXISTS room_import_row_kind_check,
  DROP COLUMN IF EXISTS is_inferred,
  DROP COLUMN IF EXISTS capacity,
  DROP COLUMN IF EXISTS room_name,
  DROP COLUMN IF EXISTS source_row,
  DROP COLUMN IF EXISTS source_sheet,
  DROP COLUMN IF EXISTS row_kind;
DROP INDEX IF EXISTS facility.room_import_batch_source_sha256_uq;
ALTER TABLE facility.room_import_batch
  DROP CONSTRAINT IF EXISTS room_import_batch_source_sha256_check,
  DROP COLUMN IF EXISTS source_sha256;
