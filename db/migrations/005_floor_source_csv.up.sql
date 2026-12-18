ALTER TABLE facility.floor_version
  ADD COLUMN base_height_m numeric(8,2),
  ADD COLUMN top_height_m numeric(8,2),
  ADD COLUMN footprint_building_id uuid;

ALTER TABLE facility.floor_version
  ADD CONSTRAINT floor_version_footprint_building_dataset_fk
    FOREIGN KEY (footprint_building_id, dataset_version_id)
    REFERENCES facility.building_version (building_id, dataset_version_id),
  ADD CONSTRAINT floor_version_real_floor_data_check
    CHECK (
      is_synthetic OR (
        base_height_m IS NOT NULL
        AND top_height_m IS NOT NULL
        AND top_height_m > base_height_m
        AND footprint_building_id IS NOT NULL
        AND geom IS NOT NULL
      )
    );

ALTER TABLE facility.building_version
  ADD COLUMN is_footprint_only boolean NOT NULL DEFAULT false;

ALTER TABLE facility.building_version
  DROP CONSTRAINT building_version_num_floors_check,
  ADD CONSTRAINT building_version_num_floors_check CHECK (num_floors >= 0);

CREATE OR REPLACE VIEW facility.tile_buildings AS
SELECT e.id,
       b.code,
       b.name,
       b.building_type AS type,
       b.status,
       COALESCE(floors.floor_count, 0)::integer AS num_floors,
       floors.max_top_height_m::numeric(7,2) AS height_m,
       COALESCE(floors.floor_count, 0) > 0 AS extrusion_eligible,
       CASE WHEN COALESCE(floors.floor_count, 0) > 0
         THEN array_remove(b.quality_flags, 'height_review_required')
         ELSE b.quality_flags
       END AS quality_flags,
       b.is_synthetic,
       b.footprint AS geom
FROM facility.building_version b
JOIN facility.building e ON e.id = b.building_id
JOIN facility.dataset_version d ON d.id = b.dataset_version_id AND d.status = 'published'
LEFT JOIN LATERAL (
  SELECT count(*)::integer AS floor_count, max(fv.top_height_m) AS max_top_height_m
  FROM facility.floor f
  JOIN facility.floor_version fv ON fv.floor_id = f.id
    AND fv.dataset_version_id = b.dataset_version_id
  WHERE f.building_id = b.building_id
    AND NOT fv.is_synthetic
) floors ON true
WHERE NOT b.is_footprint_only;

CREATE OR REPLACE VIEW facility.tile_floors AS
SELECT f.id,
       e.id AS building_id,
       f.floor_number,
       v.elevation_m,
       v.is_synthetic,
       v.geom,
       v.base_height_m,
       v.top_height_m,
       v.footprint_building_id
FROM facility.floor f
JOIN facility.building e ON e.id = f.building_id
JOIN facility.floor_version v ON v.floor_id = f.id
JOIN facility.building_version bv ON bv.id = v.building_version_id
JOIN facility.dataset_version d ON d.id = v.dataset_version_id AND d.status = 'published'
  AND bv.dataset_version_id = d.id
WHERE NOT v.is_synthetic
  AND v.geom IS NOT NULL
  AND v.base_height_m IS NOT NULL
  AND v.top_height_m IS NOT NULL;
