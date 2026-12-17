DROP VIEW IF EXISTS facility.tile_campus_current;
DROP VIEW IF EXISTS facility.tile_buildings_current;
DROP VIEW IF EXISTS facility.tile_floors_current;
DROP VIEW IF EXISTS facility.tile_rooms;
DROP VIEW IF EXISTS facility.tile_parking_lots_current;
DROP VIEW IF EXISTS facility.tile_gates_current;

DROP FUNCTION IF EXISTS facility.tile_buildings(integer, integer, integer, json);
DROP FUNCTION IF EXISTS facility.tile_floors(integer, integer, integer, json);
DROP FUNCTION IF EXISTS facility.tile_spaces(integer, integer, integer, json);
DROP FUNCTION IF EXISTS facility.tile_rooms(integer, integer, integer, json);
DROP FUNCTION IF EXISTS facility.tile_parking_lots(integer, integer, integer, json);
DROP FUNCTION IF EXISTS facility.tile_gates(integer, integer, integer, json);
DROP FUNCTION IF EXISTS facility.versioned_mvt(text, integer, integer, integer, json);
DROP INDEX IF EXISTS facility.tile_buildings_current_geom_gix;
DROP INDEX IF EXISTS facility.building_version_current_idx;
DROP INDEX IF EXISTS facility.floor_version_current_idx;
DROP INDEX IF EXISTS facility.space_version_current_idx;
DROP INDEX IF EXISTS facility.parking_lot_version_current_idx;
DROP INDEX IF EXISTS facility.gate_version_current_idx;
DROP INDEX IF EXISTS facility.building_code_uidx;

DROP TABLE IF EXISTS report.room_asset_reference;
DROP TABLE IF EXISTS facility.inbox_event;
DROP TABLE IF EXISTS facility.audit_log;
DROP TABLE IF EXISTS facility.room_import_row;
DROP TABLE IF EXISTS facility.room_import_batch;
DROP TABLE IF EXISTS facility.template_asset;
DROP TABLE IF EXISTS facility.asset_placement;
DROP TABLE IF EXISTS facility.asset;
DROP TABLE IF EXISTS facility.asset_type;
DROP TABLE IF EXISTS facility.room_adjacency;
DROP TABLE IF EXISTS facility.room_group_member;
DROP TABLE IF EXISTS facility.room_group;
DROP TABLE IF EXISTS facility.room_geometry;
DROP TABLE IF EXISTS facility.layout_version;
ALTER TABLE facility.room_type DROP CONSTRAINT IF EXISTS room_type_default_template_fk;
ALTER TABLE facility.room_type DROP COLUMN IF EXISTS default_template_id;
DROP TABLE IF EXISTS facility.room_template;
DROP TABLE IF EXISTS facility.room;
DROP TABLE IF EXISTS facility.room_type;
DROP TABLE IF EXISTS facility.app_parameter;
DROP TABLE IF EXISTS facility.floor_geometry;
DROP TABLE IF EXISTS facility.floor_layout_override;
DROP TABLE IF EXISTS facility.building_layout_config;

ALTER TABLE facility.change_set
  DROP CONSTRAINT IF EXISTS change_set_status_check,
  DROP COLUMN IF EXISTS draft_payload,
  DROP COLUMN IF EXISTS based_dataset_version_id,
  DROP COLUMN IF EXISTS published_at,
  DROP COLUMN IF EXISTS created_by,
  DROP COLUMN IF EXISTS scope_floor_id,
  DROP COLUMN IF EXISTS status;

ALTER TABLE facility.gate_version
  DROP CONSTRAINT IF EXISTS gate_version_validity_excl,
  DROP COLUMN IF EXISTS valid_to,
  DROP COLUMN IF EXISTS valid_from;
ALTER TABLE facility.parking_lot_version
  DROP CONSTRAINT IF EXISTS parking_lot_version_validity_excl,
  DROP COLUMN IF EXISTS valid_to,
  DROP COLUMN IF EXISTS valid_from;
ALTER TABLE facility.space_version
  DROP CONSTRAINT IF EXISTS space_version_validity_excl,
  DROP COLUMN IF EXISTS valid_to,
  DROP COLUMN IF EXISTS valid_from;
ALTER TABLE facility.floor_version
  DROP CONSTRAINT IF EXISTS floor_version_validity_excl,
  DROP COLUMN IF EXISTS valid_to,
  DROP COLUMN IF EXISTS valid_from;
ALTER TABLE facility.campus_version
  DROP CONSTRAINT IF EXISTS campus_version_validity_excl,
  DROP COLUMN IF EXISTS valid_to,
  DROP COLUMN IF EXISTS valid_from,
  DROP COLUMN IF EXISTS is_synthetic,
  DROP COLUMN IF EXISTS source_attributes;
ALTER TABLE facility.building_version
  DROP CONSTRAINT IF EXISTS building_version_validity_excl,
  DROP CONSTRAINT IF EXISTS building_version_floor_count_check,
  DROP COLUMN IF EXISTS valid_to,
  DROP COLUMN IF EXISTS valid_from,
  DROP COLUMN IF EXISTS floor_count;

ALTER TABLE facility.floor
  DROP CONSTRAINT IF EXISTS floor_status_check,
  DROP CONSTRAINT IF EXISTS floor_id_building_unique,
  DROP CONSTRAINT IF EXISTS floor_building_id_floor_number_key;
DROP INDEX IF EXISTS facility.floor_active_building_number_uidx;
DROP INDEX IF EXISTS facility.floor_active_building_level_uidx;
ALTER TABLE facility.floor
  DROP COLUMN IF EXISTS status,
  DROP COLUMN IF EXISTS elevation_m,
  DROP COLUMN IF EXISTS sort_order,
  DROP COLUMN IF EXISTS name,
  DROP COLUMN IF EXISTS level;
ALTER TABLE facility.floor ADD CONSTRAINT floor_building_id_floor_number_key UNIQUE (building_id, floor_number);
ALTER TABLE facility.building
  DROP CONSTRAINT IF EXISTS building_status_check,
  DROP COLUMN IF EXISTS created_at,
  DROP COLUMN IF EXISTS status,
  DROP COLUMN IF EXISTS rotation_deg,
  DROP COLUMN IF EXISTS anchor_lat,
  DROP COLUMN IF EXISTS anchor_lng,
  DROP COLUMN IF EXISTS name,
  DROP COLUMN IF EXISTS code;
