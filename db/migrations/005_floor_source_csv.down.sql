DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM facility.floor_version WHERE NOT is_synthetic)
     OR EXISTS (SELECT 1 FROM facility.building_version WHERE is_footprint_only) THEN
    RAISE EXCEPTION 'Cannot roll back 005_floor_source_csv after importing real floor or footprint-only data.';
  END IF;
END
$migration$;

CREATE OR REPLACE VIEW facility.tile_buildings AS
SELECT e.id, b.code, b.name, b.building_type AS type, b.status, b.num_floors,
       b.height_m, b.extrusion_eligible, b.quality_flags, b.is_synthetic, b.footprint AS geom
FROM facility.building_version b
JOIN facility.building e ON e.id = b.building_id
JOIN facility.dataset_version d ON d.id = b.dataset_version_id AND d.status = 'published';

DROP VIEW facility.tile_floors;

CREATE VIEW facility.tile_floors AS
SELECT f.id, e.id AS building_id, f.floor_number, v.elevation_m, v.is_synthetic, v.geom
FROM facility.floor f
JOIN facility.building e ON e.id = f.building_id
JOIN facility.floor_version v ON v.floor_id = f.id
JOIN facility.building_version bv ON bv.id = v.building_version_id
JOIN facility.dataset_version d ON d.id = v.dataset_version_id AND d.status = 'published'
  AND bv.dataset_version_id = d.id
WHERE v.geom IS NOT NULL;

DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'martin_ro') THEN
    GRANT SELECT ON facility.tile_floors TO martin_ro;
  END IF;
END
$migration$;

ALTER TABLE facility.building_version
  DROP CONSTRAINT building_version_num_floors_check,
  ADD CONSTRAINT building_version_num_floors_check CHECK (num_floors > 0),
  DROP COLUMN is_footprint_only;

ALTER TABLE facility.floor_version
  DROP CONSTRAINT floor_version_real_floor_data_check,
  DROP CONSTRAINT floor_version_footprint_building_dataset_fk,
  DROP COLUMN base_height_m,
  DROP COLUMN top_height_m,
  DROP COLUMN footprint_building_id;
