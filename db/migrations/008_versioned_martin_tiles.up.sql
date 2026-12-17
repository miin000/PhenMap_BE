ALTER TABLE facility.floor_version
  ADD COLUMN floor_number integer,
  ADD COLUMN status text NOT NULL DEFAULT 'active';
UPDATE facility.floor_version fv
SET floor_number=f.level,status=f.status
FROM facility.floor f
WHERE f.id=fv.floor_id;
ALTER TABLE facility.floor_version
  ALTER COLUMN floor_number SET NOT NULL,
  ADD CONSTRAINT floor_version_status_check CHECK (status IN ('active','archived'));

CREATE OR REPLACE VIEW facility.tile_floors_current AS
SELECT f.id, e.id AS building_id, v.floor_number, v.elevation_m,
       v.is_synthetic, v.geom, v.base_height_m, v.top_height_m,
       v.footprint_building_id
FROM facility.floor f
JOIN facility.building e ON e.id = f.building_id AND e.status = 'active'
JOIN facility.floor_version v ON v.floor_id = f.id AND v.valid_to IS NULL
WHERE v.status = 'active' AND v.geom IS NOT NULL;

CREATE OR REPLACE VIEW facility.tile_spaces AS
SELECT s.id, 'space'::text AS kind, v.name, v.space_type,
       f.building_id, fv.floor_number, v.is_synthetic, v.geom
FROM facility.space s
JOIN facility.space_version v ON v.space_id = s.id
JOIN facility.floor f ON f.id = v.floor_id
JOIN facility.floor_version fv ON fv.floor_id = f.id
  AND fv.dataset_version_id = v.dataset_version_id AND fv.status = 'active'
JOIN facility.dataset_version d ON d.id = v.dataset_version_id AND d.status = 'published';

CREATE OR REPLACE FUNCTION facility.versioned_mvt(
  layer_name text, tile_z integer, tile_x integer, tile_y integer, tile_query json
) RETURNS bytea
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, facility, public
AS $function$
DECLARE
  tile bytea;
  is_available boolean;
  tile_bounds geometry;
  tile_dataset_version uuid;
BEGIN
  tile_dataset_version := NULLIF(tile_query->>'dataset_version','')::uuid;
  SELECT EXISTS (
    SELECT 1 FROM facility.dataset_version
    WHERE id = tile_dataset_version AND status IN ('published','retired')
  ) INTO is_available;
  IF NOT is_available THEN RETURN decode('', 'hex'); END IF;
  tile_bounds := ST_TileEnvelope(tile_z, tile_x, tile_y);

  CASE layer_name
    WHEN 'buildings' THEN
      SELECT COALESCE(ST_AsMVT(rows, 'buildings', 4096, 'geom'), decode('', 'hex')) INTO tile
      FROM (
        SELECT v.building_id::text AS id, v.code, v.name, v.building_type AS type, v.status,
               v.floor_count AS num_floors, v.height_m,
               v.floor_count > 0 AND NOT v.is_footprint_only AS extrusion_eligible,
               v.quality_flags, v.is_synthetic,
               ST_AsMVTGeom(ST_Transform(v.footprint, 3857), tile_bounds, 4096, 64, true) AS geom
        FROM facility.building_version v
        WHERE v.dataset_version_id=tile_dataset_version
          AND COALESCE(v.status,'active')<>'archived' AND NOT v.is_footprint_only
          AND ST_Intersects(ST_Transform(v.footprint, 3857), tile_bounds)
      ) AS rows WHERE geom IS NOT NULL;
    WHEN 'floors' THEN
      SELECT COALESCE(ST_AsMVT(rows, 'floors', 4096, 'geom'), decode('', 'hex')) INTO tile
      FROM (
        SELECT fv.floor_id::text AS id, f.building_id::text AS building_id, fv.floor_number, fv.elevation_m,
               fv.is_synthetic, fv.base_height_m, fv.top_height_m, fv.footprint_building_id::text AS footprint_building_id,
               ST_AsMVTGeom(ST_Transform(fv.geom, 3857), tile_bounds, 4096, 64, true) AS geom
        FROM facility.floor_version fv
        JOIN facility.floor f ON f.id=fv.floor_id
        WHERE fv.dataset_version_id=tile_dataset_version AND fv.status='active' AND fv.geom IS NOT NULL
          AND ST_Intersects(ST_Transform(fv.geom, 3857), tile_bounds)
      ) AS rows WHERE geom IS NOT NULL;
    WHEN 'spaces' THEN
      SELECT COALESCE(ST_AsMVT(rows, 'spaces', 4096, 'geom'), decode('', 'hex')) INTO tile
      FROM (
        SELECT sv.space_id::text AS id, 'space'::text AS kind, sv.name, sv.space_type,
               f.building_id::text AS building_id, fv.floor_number, sv.is_synthetic,
               ST_AsMVTGeom(ST_Transform(sv.geom, 3857), tile_bounds, 4096, 64, true) AS geom
        FROM facility.space_version sv
        JOIN facility.floor f ON f.id=sv.floor_id
        JOIN facility.floor_version fv ON fv.floor_id=sv.floor_id
          AND fv.dataset_version_id=sv.dataset_version_id AND fv.status='active'
        WHERE sv.dataset_version_id=tile_dataset_version
          AND ST_Intersects(ST_Transform(sv.geom, 3857), tile_bounds)
      ) AS rows WHERE geom IS NOT NULL;
    WHEN 'parking_lots' THEN
      SELECT COALESCE(ST_AsMVT(rows, 'parking_lots', 4096, 'geom'), decode('', 'hex')) INTO tile
      FROM (
        SELECT pv.parking_lot_id::text AS id, pv.name, pv.capacity, pv.vehicle_type, pv.is_synthetic,
               ST_AsMVTGeom(ST_Transform(pv.geom, 3857), tile_bounds, 4096, 64, true) AS geom
        FROM facility.parking_lot_version pv
        WHERE pv.dataset_version_id=tile_dataset_version
          AND ST_Intersects(ST_Transform(pv.geom, 3857), tile_bounds)
      ) AS rows WHERE geom IS NOT NULL;
    WHEN 'gates' THEN
      SELECT COALESCE(ST_AsMVT(rows, 'gates', 4096, 'geom'), decode('', 'hex')) INTO tile
      FROM (
        SELECT gv.gate_id::text AS id, gv.name, gv.card_required, gv.is_synthetic,
               ST_AsMVTGeom(ST_Transform(gv.geom, 3857), tile_bounds, 4096, 64, true) AS geom
        FROM facility.gate_version gv
        WHERE gv.dataset_version_id=tile_dataset_version
          AND ST_Intersects(ST_Transform(gv.geom, 3857), tile_bounds)
      ) AS rows WHERE geom IS NOT NULL;
    ELSE
      RETURN decode('', 'hex');
  END CASE;
  RETURN COALESCE(tile, decode('', 'hex'));
END;
$function$;
