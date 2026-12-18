DROP FUNCTION IF EXISTS facility.tile_rooms(integer,integer,integer,json);
DROP TABLE IF EXISTS facility.room_geometry_snapshot;
ALTER TABLE facility.room_geometry DROP COLUMN IF EXISTS is_synthetic;
ALTER TABLE facility.change_set DROP COLUMN IF EXISTS based_layout_version;
