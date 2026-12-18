DROP TABLE IF EXISTS facility.outbox_event;
DROP TABLE IF EXISTS facility.render_job;
DROP TABLE IF EXISTS facility.tile_set25d;
ALTER TABLE facility.dataset_version
  DROP COLUMN IF EXISTS change_set_id,
  DROP CONSTRAINT IF EXISTS dataset_version_version_unique,
  DROP COLUMN IF EXISTS version;
